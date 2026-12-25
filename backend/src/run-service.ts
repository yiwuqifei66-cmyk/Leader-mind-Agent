import { sameSource } from './agent/evidence.js'
import { modelVerifier } from './agent/loop.js'
import { randomUUID } from 'node:crypto'
import { createAcademicAgent } from './agent/index.js'
import type { AgentContext } from './agent/context.js'
import type { WikiContext } from './wiki-query.js'
import type { EvidenceRanker, SearchMatch } from './agent/retrieval.js'
import type { CanonicalCitationBinding } from './canonical-knowledge.js'
import { RequestError, validateResult } from './contracts.js'
import type { AgentAdapter, Answer, Citation, DownloadableFile, Run, RunTraceStep, SearchConditions, TracePhase } from './contracts.js'
import type { KnowledgePassage, KnowledgeStore } from './knowledge.js'
import type { ModelCatalog } from './model-catalog.js'
import type { PersonalMemory } from './personal-memory.js'
import type { WorkbenchStore } from './workbench-store.js'
import { sanitizeWebUrl, type WebSearchProvider } from './web-search.js'

type RunEvent =
  | { type: 'delta' | 'thinking'; payload: { sequence: number; text: string } }
  | { type: 'trace'; payload: RunTraceStep & { runId: string } }
  | { type: 'final' | 'failed'; payload: Run }
  | { type: 'closed'; payload?: never }

type Listener = (event: RunEvent) => void
type PendingText = { text: string; count: number; sequence: number; thinking: string; thinkingSequence: number }
const flushInterval = 250
const thinkingLimit = 8_000
const conversationDeleted = new RequestError(404, 'NOT_FOUND', '对话已删除。')

export class RunService {
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly pendingText = new Map<string, PendingText>()
  private readonly active = new Map<string, { controller: AbortController; task: Promise<void> }>()
  private readonly agents: Map<string, AgentAdapter>
  private readonly models: ModelCatalog
  private readonly webSearch?: WebSearchProvider

  constructor(
    private readonly store: WorkbenchStore,
    private readonly knowledge: Pick<KnowledgeStore, 'search' | 'catalog' | 'readDocument' | 'preview'> & {
      isCurrentPassage(documentId: string, version: string, passageId: string): boolean
    },
    private readonly memory: PersonalMemory,
    options: {
      agent?: AgentAdapter; models: ModelCatalog; chunkDelay?: number; rankEvidence?: EvidenceRanker
      webSearch?: WebSearchProvider
      wiki?: (context: AgentContext) => WikiContext<KnowledgePassage>
      fileCatalog?: (owner: string) => DownloadableFile[]
      downloadableFile?: (owner: string, documentId: string) => DownloadableFile | undefined
      resolveCanonical?: (documentId: string) => CanonicalCitationBinding | undefined
      onError: (error: unknown, runId: string) => void
    },
  ) {
    this.models = options.models
    this.webSearch = options.webSearch
    this.downloadableFile = options.downloadableFile
    this.resolveCanonical = options.resolveCanonical
    const { fileCatalog, wiki } = options
    this.agents = new Map(this.models.choices.map(({ id, client }) => [id, options.agent ?? createAcademicAgent({
      search: (runId, query, signal, conditions) => {
        signal.throwIfAborted()
        return this.search(runId, query, conditions)
      },
      verifier: client && modelVerifier(client),
      verifyReferences: (runId, referenceIds, signal, hits) => {
        signal.throwIfAborted()
        return this.verifyReferences(runId, referenceIds, hits)
      },
      readDocument: (runId, documentId) => this.registerReferences(runId,
        this.knowledge.readDocument(documentId, undefined, this.store.runOwner(runId, true).owner)),
      fileCatalog: fileCatalog && ((runId) => fileCatalog(this.store.runOwner(runId, true).owner)),
      model: client, rankEvidence: options.rankEvidence,
      webSearch: id === 'local-rules' ? undefined : this.webSearch,
      wikiLookup: wiki && ((runId, context) => {
        const data = wiki(context)
        return { ...data, passages: this.registerReferences(runId, data.passages) }
      }),
    })]))
    this.onError = options.onError
  }

  private readonly downloadableFile?: (owner: string, documentId: string) => DownloadableFile | undefined
  private readonly resolveCanonical?: (documentId: string) => CanonicalCitationBinding | undefined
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

  private verifyReferences(runId: string, referenceIds: readonly string[], hits: SearchMatch[]): boolean {
    const { owner } = this.store.runOwner(runId, true)
    return referenceIds.every((referenceId, index) => {
      const reference = this.store.reference(runId, referenceId)
      if (!reference) return false
      const { documentId, version, passageId } = reference
      const expected = hits[index]
      const current = this.knowledge.preview(documentId, version, passageId, owner)
      return !!expected && !!current && this.knowledge.isCurrentPassage(documentId, version, passageId)
        && expected.documentId === documentId && expected.version === version && expected.passageId === passageId
        && sameSource(expected, current)
    })
  }

  withPendingText(run: Run): Run {
    const pending = this.pendingText.get(run.id)
    if (run.status !== 'running' || !pending) return run
    return {
      ...run,
      ...(pending.count ? { text: run.text + pending.text, sequence: pending.sequence } : {}),
      ...(pending.thinkingSequence ? {
        thinking: (run.thinking ?? '') + pending.thinking, thinkingSequence: pending.thinkingSequence,
      } : {}),
    }
  }

  private visibleFiles(owner: string, files: DownloadableFile[] | undefined, citations: Citation[]) {
    if (!files?.length) return []
    const cited = new Set<string>()
    for (const citation of citations) {
      cited.add(citation.documentId)
      if (citation.canonicalDocumentId) cited.add(citation.canonicalDocumentId)
    }
    const ids = [...new Set(files.map(({ documentId }) => documentId))].filter((id) => cited.has(id))
    return ids.slice(0, 5).flatMap((id) => {
      const file = this.downloadableFile?.(owner, id)
      return file ? [file] : []
    })
  }

  private citationDownload(owner: string, citation: Citation): Citation {
    const {
      downloadable: _downloadable, fileName: _fileName,
      canonicalDocumentId: _cid, canonicalTitle: _ctitle, canonicalTopic: _ctopic,
      canonicalSection: _csection, canonicalDownloadable: _cdownloadable, canonicalFileName: _cfileName,
      ...cite
    } = citation
    const file = this.downloadableFile?.(owner, cite.documentId)
    const binding = cite.visibility === 'personal' || cite.category === 'leader_script'
      ? undefined : this.resolveCanonical?.(cite.documentId)
    const canonicalFile = binding ? this.downloadableFile?.(owner, binding.canonicalDocumentId) : undefined
    return {
      ...cite,
      ...(file ? { downloadable: true } : {}),
      ...(file?.source === 'attachment' ? { fileName: file.fileName } : {}),
      ...(binding ? {
        canonicalDocumentId: binding.canonicalDocumentId,
        canonicalTitle: binding.canonicalTitle,
        canonicalTopic: binding.canonicalTopic,
        ...(binding.canonicalSection ? { canonicalSection: binding.canonicalSection } : {}),
        ...(canonicalFile ? { canonicalDownloadable: true } : {}),
        ...(canonicalFile?.source === 'attachment' ? { canonicalFileName: canonicalFile.fileName } : {}),
      } : {}),
    }
  }

  visibleRun(run: Run, owner: string): Run {
    if (!run.answer) return this.withPendingText(run)
    const { usedMemories, files, segments, ...answer } = run.answer
    const citations = answer.citations.flatMap((cite) => {
      const passage = this.knowledge.preview(cite.documentId, cite.version, cite.passageId, owner)
      return passage ? [this.citationDownload(owner, { ...cite, category: passage.category ?? 'policy' })] : []
    })
    const staleCitations = citations.length !== answer.citations.length
    if (staleCitations) {
      answer.notices = ['原引用已失效或不可用，请重新核实。', ...(answer.notices ?? [])]
    }
    const validKey = new Set(citations.map((c) => `${c.documentId}|${c.version}|${c.passageId}`))
    const checkedSegments = segments?.map((seg) => {
      if (seg.sourceKind !== 'internal_policy') return seg
      if (seg.citations?.length) {
        const stillValid = seg.citations.every((c) => validKey.has(`${c.documentId}|${c.version}|${c.passageId}`))
        return stillValid ? seg : { ...seg, verified: false }
      }
      return staleCitations ? { ...seg, verified: false } : seg
    })
    const current = usedMemories?.filter((item) => this.memory.stillCurrent(owner, item))
    const downloads = this.visibleFiles(owner, files, citations)
    return { ...run, answer: { ...answer, citations,
      ...(checkedSegments?.length ? { segments: checkedSegments } : {}),
      ...(downloads.length ? { files: downloads } : {}),
      ...(current?.length ? { usedMemories: current } : {}) } }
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
    let timeout: ReturnType<typeof setTimeout> | undefined
    let removeAbortListener = () => {}
    let length = 0
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    let thinkingLength = 0
    const pending: PendingText = { text: '', count: 0, sequence: 0, thinking: '', thinkingSequence: 0 }
    this.pendingText.set(id, pending)
    const flush = () => {
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = undefined
      if (!pending.count && !pending.thinking) return
      this.store.append(id, pending.text, pending.count, pending.thinking)
      pending.text = ''
      pending.count = 0
      pending.thinking = ''
    }
    const scheduleFlush = () => {
      flushTimer ??= setTimeout(() => {
        try {
          flush()
        } catch (error) {
          controller.abort(error)
        }
      }, flushInterval)
    }
    try {
      signal.throwIfAborted()
      const aborted = new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbortListener = () => signal.removeEventListener('abort', onAbort)
      })
      const { modelId, ...input } = this.store.agentInput(id)
      if (modelId === 'local-rules') input.webSearch = false
      const timeoutMs = input.webSearch && Boolean(this.webSearch) ? 60_000 : 45_000
      timeout = setTimeout(() => controller.abort(new RequestError(504, 'AGENT_TIMEOUT', '回复超时，请重试。')), timeoutMs)
      const { owner, temporary } = this.store.runOwner(id)
      let personalMemory: ReturnType<PersonalMemory['context']>
      if (!temporary) {
        const { question } = input
        const topicQuestion = input.history.at(-1)?.question ?? question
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
      const onThinking = (delta: string) => {
        if (signal.aborted || !delta || !this.pendingText.has(id) || thinkingLength >= thinkingLimit) return
        const available = thinkingLimit - thinkingLength
        let end = Math.min(delta.length, available)
        if (end < delta.length && (delta.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1
        const text = delta.slice(0, end)
        thinkingLength = end < delta.length ? thinkingLimit : thinkingLength + end
        if (!text) return
        pending.thinking += text
        pending.thinkingSequence += 1
        scheduleFlush()
        this.emit(id, { type: 'thinking', payload: { sequence: pending.thinkingSequence, text } })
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
        scheduleFlush()
        this.emit(id, { type: 'delta', payload: { sequence: pending.sequence, text } })
      }, signal, onPhase, onThinking)])
      signal.throwIfAborted()
      validateResult(result)

      const { kind, title, steps, conclusion, deliverable, segments, notices, followUp, referenceIds,
        clarifications, excerpts, attachmentEvidence, usedMemoryIds, conversationMode, files } = result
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
        if (!passage) throw new RequestError(502, 'UNVERIFIED_ANSWER', '原文已变化或撤回，请重新核实依据。')
        const { documentId, version, passageId, title, section, status } = passage
        const highlights = [...new Set((excerpts ?? []).filter(({ referenceId: id, quote }) => id === referenceId
          && typeof quote === 'string' && quote.trim() && passage.text.includes(quote)).map(({ quote }) => quote))]
        citations.push(this.citationDownload(owner, { documentId, version, passageId, title, section, status, category: passage.category ?? 'policy',
          ...(passage.visibility ? { visibility: passage.visibility } : {}), ...(highlights.length ? { highlights } : {}) }))
        verified.push(referenceId)
      }
      // Material-backed answers must carry a verifiable citation. Other terminal kinds can ask for clarification.
      if (kind === 'answered' && citations.length === 0) {
        throw new RequestError(502, 'UNVERIFIED_ANSWER', '答复的资料依据暂时无法核实，请重试。')
      }
      const downloads = this.visibleFiles(owner, files, citations)
      const seenUrls = new Set<string>()
      const webSources = (result.webSources ?? []).flatMap((source) => {
        const url = sanitizeWebUrl(source.url)
        if (!url || seenUrls.has(url)) return []
        seenUrls.add(url)
        return [{ ...source, url }]
      })
      const persistedSegments = segments?.map((seg) => {
        const segCitations = [...new Set(seg.referenceIds ?? [])].flatMap((refId) => {
          const ref = this.store.reference(id, refId)
          return ref ? [{ documentId: ref.documentId, version: ref.version, passageId: ref.passageId }] : []
        })
        const validWebIds = (seg.webSourceIds ?? []).filter((wid) => webSources.some((ws) => ws.id === wid))
        const { referenceIds: _dropRefs, ...rest } = seg
        return {
          ...rest,
          ...(segCitations.length ? { citations: segCitations } : {}),
          ...(validWebIds.length ? { webSourceIds: validWebIds } : {}),
          verified: seg.verified ?? (seg.sourceKind === 'internal_policy' ? segCitations.length > 0 : true),
        }
      })
      const answer: Answer = { ...(downloads.length ? { files: downloads } : {}), id: randomUUID(), kind, title, steps, ...(followUp ? { followUp } : {}),
        ...(webSources.length ? { webSources } : {}),
        ...(conclusion ? { conclusion } : {}), ...(deliverable ? { deliverable } : {}),
        ...(persistedSegments?.length ? { segments: persistedSegments } : {}),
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
