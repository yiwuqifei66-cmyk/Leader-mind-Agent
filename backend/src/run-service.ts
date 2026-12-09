import { randomUUID } from 'node:crypto'
import { prepareContext } from './agent/context.js'
import { createAcademicAgent } from './agent/index.js'
import type { EvidenceRanker, SearchMatch } from './agent/retrieval.js'
import { RequestError } from './contracts.js'
import type { AgentAdapter, AgentResult, Answer, Citation, Run, RunTraceStep, SearchConditions, TracePhase } from './contracts.js'
import type { KnowledgePassage, KnowledgeStore } from './knowledge.js'
import type { ModelCatalog } from './model-catalog.js'
import type { PersonalMemory } from './personal-memory.js'
import type { WorkbenchStore } from './workbench-store.js'

type RunEvent =
  | { type: 'delta'; payload: { sequence: number; text: string } }
  | { type: 'trace'; payload: RunTraceStep & { runId: string } }
  | { type: 'final' | 'failed'; payload: Run }
  | { type: 'closed'; payload?: never }

type Listener = (event: RunEvent) => void
type PendingText = { text: string; count: number; sequence: number }
const flushInterval = 250
const conversationDeleted = new RequestError(404, 'NOT_FOUND', '对话已删除。')

const answerKinds = new Set(['answered', 'needs_more_info', 'insufficient', 'needs_verification', 'attachment_read', 'conversation'])
const conversationModes = new Set(['social', 'general', 'draft'])
const deliverableKinds = new Set(['checklist', 'parent_message', 'steps'])

function validateResult(result: AgentResult): void {
  if (!result || !answerKinds.has(result.kind) || typeof result.title !== 'string' || !result.title.trim()
    || !Array.isArray(result.steps) || !result.steps.every((step) => typeof step === 'string')
    || (result.followUp !== undefined && typeof result.followUp !== 'string')
    || !Array.isArray(result.referenceIds) || !result.referenceIds.every((id) => typeof id === 'string')) {
    throw new Error('Invalid agent result')
  }
  const { kind, conversationMode, steps, conclusion, deliverable, notices, referenceIds,
    attachmentEvidence, usedMemoryIds, followUp, clarifications, excerpts } = result
  if ((conclusion !== undefined && (typeof conclusion !== 'string' || !conclusion.trim()))
    || (deliverable !== undefined && (!deliverable || !deliverableKinds.has(deliverable.kind)
      || typeof deliverable.text !== 'string' || !deliverable.text.trim()))
    || (notices !== undefined && (!Array.isArray(notices)
      || !notices.every((notice) => typeof notice === 'string' && notice.trim())))) {
    throw new Error('Invalid structured answer')
  }
  if ((conversationMode !== undefined && (kind !== 'conversation' || !conversationModes.has(conversationMode)))
    || (kind === 'conversation' && (!(steps.length && steps.every((step) => step.trim()))
      || referenceIds.length || attachmentEvidence || usedMemoryIds?.length || followUp || clarifications?.length || excerpts?.length))) {
    throw new Error('Invalid conversation result')
  }
}

export class RunService {
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly pendingText = new Map<string, PendingText>()
  private readonly active = new Map<string, { controller: AbortController; task: Promise<void> }>()
  private readonly agents: Map<string, AgentAdapter>
  private readonly models: ModelCatalog

  constructor(
    private readonly store: WorkbenchStore,
    private readonly knowledge: Pick<KnowledgeStore, 'search' | 'catalog' | 'readDocument' | 'preview'> & {
      isCurrentPassage(documentId: string, version: string, passageId: string): boolean
    },
    private readonly memory: PersonalMemory,
    options: {
      agent?: AgentAdapter; models: ModelCatalog; chunkDelay?: number; rankEvidence?: EvidenceRanker
      onError: (error: unknown, runId: string) => void
    },
  ) {
    this.models = options.models
    this.agents = new Map(this.models.choices.map(({ id, client }) => [id, options.agent ?? createAcademicAgent({
      search: (runId, query, signal, conditions) => {
        signal.throwIfAborted()
        return this.search(runId, query, conditions)
      },
      catalog: (runId, signal) => {
        signal.throwIfAborted()
        return this.knowledge.catalog(this.store.runOwner(runId, true).owner)
      },
      readDocument: (runId, documentId, section, signal) => {
        signal.throwIfAborted()
        const { owner } = this.store.runOwner(runId, true)
        return this.registerReferences(runId, this.knowledge.readDocument(documentId, section, owner))
      },
      verifyReferences: (runId, referenceIds, signal) => {
        signal.throwIfAborted()
        return this.verifyReferences(runId, referenceIds)
      },
      model: client, chunkDelay: options.chunkDelay, rankEvidence: options.rankEvidence,
    })]))
    this.onError = options.onError
  }

  private readonly onError: (error: unknown, runId: string) => void

  search(runId: string, query: string, conditions?: SearchConditions): SearchMatch[] {
    const { owner } = this.store.runOwner(runId, true)
    return this.registerReferences(runId, this.knowledge.search(query, conditions, owner))
  }

  private registerReferences(runId: string, passages: KnowledgePassage[]): SearchMatch[] {
    return passages.map((passage) => ({
      ...passage, referenceId: this.store.registerReference(runId, passage),
    }))
  }

  private verifyReferences(runId: string, referenceIds: readonly string[]): boolean {
    const { owner } = this.store.runOwner(runId, true)
    return referenceIds.every((referenceId) => {
      const reference = this.store.reference(runId, referenceId)
      if (!reference) return false
      const { documentId, version, passageId } = reference
      return this.knowledge.isCurrentPassage(documentId, version, passageId)
        && Boolean(this.knowledge.preview(documentId, version, passageId, owner))
    })
  }

  withPendingText(run: Run): Run {
    const pending = this.pendingText.get(run.id)
    return run.status === 'running' && pending?.count
      ? { ...run, text: run.text + pending.text, sequence: pending.sequence } : run
  }

  visibleRun(run: Run, owner: string): Run {
    if (!run.answer) return this.withPendingText(run)
    const { usedMemories, ...answer } = run.answer
    const citations = answer.citations.flatMap((cite) => {
      const passage = this.knowledge.preview(cite.documentId, cite.version, cite.passageId, owner)
      return passage ? [{ ...cite, category: passage.category ?? 'policy' as const }] : []
    })
    const current = usedMemories?.filter((item) => this.memory.stillCurrent(owner, item))
    return { ...run, answer: { ...answer, citations, ...(current?.length ? { usedMemories: current } : {}) } }
  }

  subscribe(runId: string, listener: Listener): () => void {
    const listeners = this.listeners.get(runId) ?? new Set<Listener>()
    this.listeners.set(runId, listeners)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.listeners.delete(runId)
    }
  }

  start(runId: string): void {
    const controller = new AbortController()
    const task = Promise.resolve().then(() => this.execute(runId, controller)).finally(() => this.active.delete(runId))
    this.active.set(runId, { controller, task })
    void task.catch((error: unknown) => this.onError(error, runId))
  }

  cancelConversation(conversationId: string): void {
    const id = this.store.activeRunId(conversationId)
    if (!id) return
    this.active.get(id)?.controller.abort(conversationDeleted)
    this.pendingText.delete(id)
    this.emit(id, { type: 'closed' })
    this.listeners.delete(id)
  }

  async stop(): Promise<void> {
    const active = [...this.active.values()]
    for (const { controller } of active) {
      controller.abort(new RequestError(503, 'INTERRUPTED', '服务停止，回复已中断。可以稍后重试。'))
    }
    await Promise.allSettled(active.map(({ task }) => task))
  }

  private async execute(id: string, controller: AbortController): Promise<void> {
    const { signal } = controller
    const timeout = setTimeout(() => controller.abort(new RequestError(504, 'AGENT_TIMEOUT', '回复超时，请重试。')), 45_000)
    let removeAbortListener = () => {}
    let length = 0
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    const pending: PendingText = { text: '', count: 0, sequence: 0 }
    this.pendingText.set(id, pending)
    const flush = () => {
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = undefined
      if (!pending.count) return
      this.store.append(id, pending.text, pending.count)
      pending.text = ''
      pending.count = 0
    }
    try {
      signal.throwIfAborted()
      const aborted = new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbortListener = () => signal.removeEventListener('abort', onAbort)
      })
      const { modelId, ...input } = this.store.agentInput(id)
      const { owner, temporary } = this.store.runOwner(id)
      let personalMemory: ReturnType<PersonalMemory['context']>
      if (!temporary) {
        const { question, topicQuestion } = prepareContext(input)
        personalMemory = this.memory.context(owner, topicQuestion === question ? question : `${topicQuestion} ${question}`)
      }
      const choice = this.models.resolve(modelId)
      const agent = this.agents.get(choice.id)
      if (!agent) throw new Error('Configured model has no Agent adapter')
      let lastPhase: TracePhase | undefined
      const onPhase = (phase: TracePhase) => {
        if (signal.aborted || phase === lastPhase) return
        const step = this.store.appendTrace(id, phase)
        if (!step) return
        lastPhase = phase
        this.emit(id, { type: 'trace', payload: { runId: id, ...step } })
      }
      const result = await Promise.race([aborted, agent.generate({ ...input, ...(personalMemory ? { personalMemory } : {}) }, (text) => {
        if (signal.aborted || !text || !this.pendingText.has(id)) return
        length += text.length
        if (length > 32_000) {
          controller.abort(new Error('Agent response exceeded limit'))
          return
        }
        pending.text += text
        pending.count += 1
        pending.sequence += 1
        flushTimer ??= setTimeout(() => {
          try {
            flush()
          } catch (error) {
            controller.abort(error)
          }
        }, flushInterval)
        this.emit(id, { type: 'delta', payload: { sequence: pending.sequence, text } })
      }, signal, onPhase)])
      signal.throwIfAborted()
      validateResult(result)

      const { kind, title, steps, conclusion, deliverable, notices, followUp, referenceIds,
        clarifications, excerpts, attachmentEvidence, usedMemoryIds, conversationMode } = result
      const used = new Set(Array.isArray(usedMemoryIds) ? usedMemoryIds.slice(0, 5) : [])
      const usedMemories = personalMemory?.items.filter((item) => used.has(item.id) && this.memory.stillCurrent(owner, item))
      const attachedId = (input.attachment ?? input.previousAttachment)?.attachmentId
      if ((kind === 'attachment_read' && !attachmentEvidence) || (attachmentEvidence && attachmentEvidence.attachmentId !== attachedId)) {
        throw new RequestError(502, 'UNVERIFIED_ANSWER', '答复的附件来源未能核验，请重试。')
      }
      if (referenceIds.length) onPhase('verifying_citations')
      const citations: Citation[] = []
      const verified: string[] = []
      for (const referenceId of new Set(referenceIds)) {
        const reference = this.store.reference(id, referenceId)
        if (!reference) continue
        const passage = this.knowledge.preview(reference.documentId, reference.version, reference.passageId, owner)
        if (!passage) continue
        const { documentId, version, passageId, title, section, status } = passage
        const highlights = [...new Set((excerpts ?? []).filter(({ referenceId: id, quote }) => id === referenceId
          && typeof quote === 'string' && quote.trim() && passage.text.includes(quote)).map(({ quote }) => quote))]
        citations.push({ documentId, version, passageId, title, section, status, category: passage.category ?? 'policy',
          ...(passage.visibility ? { visibility: passage.visibility } : {}), ...(highlights.length ? { highlights } : {}) })
        verified.push(referenceId)
      }
      // Material-backed answers must carry a verifiable citation. Other terminal kinds can ask for clarification.
      if (kind === 'answered' && citations.length === 0) {
        throw new RequestError(502, 'UNVERIFIED_ANSWER', '答复的资料依据暂时无法核实，请重试。')
      }
      const answer: Answer = { id: randomUUID(), kind, title, steps, ...(followUp ? { followUp } : {}),
        ...(conclusion ? { conclusion } : {}), ...(deliverable ? { deliverable } : {}),
        ...(notices ? { notices } : {}), ...(conversationMode ? { conversationMode } : {}),
        ...(kind === 'needs_more_info' && clarifications?.length ? { clarifications } : {}),
        ...(attachmentEvidence ? { attachmentEvidence } : {}), ...(usedMemories?.length ? { usedMemories } : {}), citations }
      flush()
      this.emit(id, { type: 'final', payload: this.store.complete(id, answer, verified) })
    } catch (error) {
      if (!this.store.hasActiveRun(id)) return
      this.onError(error, id)
      try {
        flush()
      } catch (flushError) {
        this.onError(flushError, id)
      }
      const failure = error instanceof RequestError ? { code: error.code, message: error.message }
        : { code: 'AGENT_FAILED', message: '回复生成失败，请重试。' }
      this.emit(id, { type: 'failed', payload: this.store.fail(id, failure) })
    } finally {
      clearTimeout(timeout)
      if (flushTimer) clearTimeout(flushTimer)
      this.pendingText.delete(id)
      removeAbortListener()
    }
  }

  private emit(id: string, event: RunEvent): void {
    for (const listener of this.listeners.get(id) ?? []) listener(event)
  }
}
