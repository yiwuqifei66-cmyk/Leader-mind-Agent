import { modelVerifier } from '../agent/loop.js'
import { diagnosticVersions, runDiagnostics } from '../agent/diagnostics.js'
import { runProgress } from './run-progress.js'
import { sanitizeWebUrl, type WebSearchProvider } from '../web-search.js'
import type { WikiGuide } from '../wiki-query.js'
import type { KnowledgePassage } from '../knowledge.js'
import type { SearchMatch } from '../agent/retrieval.js'
import { randomUUID } from 'node:crypto'
import { ModelCatalog } from '../model-catalog.js'
import { createAcademicAgent, resolveRunBudget } from '../agent/index.js'
import { validateAttachment } from '../attachment.js'
import { isSocialAnswer, RequestError, validateResult, type AgentInput, type Answer } from '../contracts.js'
import type { PostgresRehearsalHandle } from './connection.js'
import type { SubmitResult } from './workbench.js'

async function loadInput(store: PostgresRehearsalHandle, owner: string, job: SubmitResult) {
  const { workbench, evidence } = store
  const conversation = await workbench.history(owner, job.conversationId)
  const index = conversation.items.findIndex(item => item.messageId === job.messageId)
  const current = conversation.items[index]
  if (!current || current.latestRun?.id !== job.runId || current.latestRun.status !== 'running') {
    throw new RequestError(409, 'RUN_CONFLICT', '回答状态已变化。')
  }
  const input: AgentInput = { runId: job.runId, question: current.question, history: [],
    ...(current.webSearch ? { webSearch: true } : {}) }
  const history = { truncated: Math.max(0, index - 12), incomplete: 0, invalidated: 0, retained: [] as string[] }
  for (const item of conversation.items.slice(Math.max(0, index - 12), index)) {
    const run = item.latestRun
    const answer = run?.answer as Answer | null
    if (!run || run.status !== 'completed' || !answer) {
      history.incomplete++
      continue
    }
    try {
      for (const citation of answer.citations) await evidence.preview(owner, run.id, citation)
    } catch (error) {
      if (error instanceof RequestError && [404, 409].includes(error.statusCode)) {
        history.invalidated += input.history.length + 1
        history.retained = []
        input.history = []
        continue
      }
      throw error
    }
    history.retained.push(run.id)
    input.history.push({ question: item.question, answer })
  }
  const previous = input.history.findLast(turn => !isSocialAnswer(turn.answer))
  const id = current.attachment?.id ?? previous?.answer?.attachmentEvidence?.attachmentId
  if (id) {
    const file = await workbench.download(owner, id, job.conversationId)
    const attachment = validateAttachment(file.name, file.bytes)
    const data = { ...attachment, attachmentId: id, size: file.bytes.length }
    if (current.attachment) input.attachment = data
    else input.previousAttachment = data
  }
  if (!conversation.conversation.temporary) {
    const { question } = input
    const topicQuestion = input.history.at(-1)?.question ?? question
    input.personalMemory = await store.personal.context(owner, topicQuestion === question ? question : topicQuestion + ' ' + question)
  }
  return { input, history }
}

// Rehearsals default to local rules. The local workbench supplies its configured catalog.
export async function executeLocalRun(store: PostgresRehearsalHandle, owner: string, job: SubmitResult, models = new ModelCatalog(),
  wikiEnabled = false, webSearch?: WebSearchProvider, cancellation?: AbortSignal) {
  const { evidence, workbench } = store
  const progress = runProgress(workbench, owner, job)
  let sequence = job.sequence
  try {
    const { input, history } = await loadInput(store, owner, job)
    cancellation?.throwIfAborted()
    let retryOf: string | undefined
    const { modelId } = await workbench.ownedRun(owner, job.runId, id => { retryOf = id })
    const diagnose = runDiagnostics(job.runId, retryOf)
    diagnose('input', { history, model: modelId ?? 'local-rules', ...diagnosticVersions() })
    const resolvedModelId = modelId ?? 'local-rules'
    const model = models.resolve(resolvedModelId).client
    if (!model) input.webSearch = false
    const budget = resolveRunBudget(resolvedModelId, Boolean(input.webSearch && webSearch))
    const observed = new Map<string, SearchMatch>()
    const register = async (hits: KnowledgePassage[]) => {
      if (!hits.length) return []
      const matches = await evidence.registerMatches(owner, job.runId, hits)
      for (const match of matches) observed.set(match.referenceId, match)
      return matches
    }
    const guides: WikiGuide[] = []
    const agent = createAcademicAgent({
      diagnose,
      runTimeoutMs: budget.runTimeoutMs,
      webSearchRunTimeoutMs: budget.runTimeoutMs,
      stepTimeoutMs: budget.stepTimeoutMs,
      verifierTimeoutMs: budget.verifierTimeoutMs,
      webSearch: model ? webSearch : undefined,
      readDocument: async (_runId, documentId) => register(await store.knowledge.readDocument(owner, documentId, undefined)),
      fileCatalog: () => store.knowledge.fileCatalog(owner),
      wikiLookup: wikiEnabled ? async (_runId, context) => {
        const snapshot = await store.wiki.lookup(context)
        const passages = await register(snapshot.passages)
        if (passages.length !== snapshot.passages.length) throw new RequestError(409, 'WIKI_CHANGED', '依据已变化。')
        guides.push(...snapshot.guides)
        return { ...snapshot, passages,
          isCurrent: () => evidence.verifyReferences(owner, job.runId, [], snapshot.guides),
        }
      } : undefined,
      model,
      verifier: model && modelVerifier(model),
      verifyReferences: async (_runId, ids, signal, hits) => {
        signal.throwIfAborted()
        if (hits.some((hit, index) => hit.referenceId !== ids[index])) return false
        return evidence.verifyReferences(owner, job.runId, hits, [])
      },
      ...(store.team ? { rankEvidence: (passages, query) => store.team!.rank(passages, query) } : {}),
      search: async (_runId, query, signal, conditions) => {
        signal.throwIfAborted()
        const { passages } = await store.search(owner, query, conditions, true)
        return register(passages)
      },
    })
    const chunks: string[] = []
    const timeout = AbortSignal.timeout(budget.runTimeoutMs)
    const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout
    signal.throwIfAborted()
    let length = 0
    const result = await agent.generate(input, text => {
      signal.throwIfAborted()
      length += text.length
      if (length > 32_000) throw new Error('Agent response exceeded limit')
      chunks.push(text)
    }, signal, progress.phase, progress.append)
    signal.throwIfAborted()
    validateResult(result)
    if (result.referenceIds.length) progress.phase('verifying_citations')
    await progress.finish()
    const { referenceIds, excerpts, usedMemoryIds, files, webSources, ...content } = result
    const attachmentId = (input.attachment ?? input.previousAttachment)?.attachmentId
    if ((content.kind === 'attachment_read' && !content.attachmentEvidence) ||
        (content.attachmentEvidence && content.attachmentEvidence.attachmentId !== attachmentId)) {
      throw new RequestError(409, 'UNVERIFIED_ATTACHMENT', '无法核实附件来源。')
    }
    const used = new Set(usedMemoryIds?.slice(0, 5))
    const usedMemories = []
    for (const item of input.personalMemory?.items ?? []) {
      if (used.has(item.id) && await store.personal.stillCurrent(owner, item)) usedMemories.push(item)
    }
    const sources = new Map<string, NonNullable<Answer['webSources']>[number]>()
    for (const source of webSources ?? []) {
      const url = sanitizeWebUrl(source.url)
      if (url && !sources.has(url)) sources.set(url, { ...source, url })
    }
    const answer: Answer = { ...content, ...(sources.size ? { webSources: [...sources.values()] } : {}), id: randomUUID(), citations: [],
      ...(usedMemories.length ? { usedMemories } : {}), ...(files?.length ? { files } : {}) }
    if (referenceIds.length || result.kind === 'answered') {
      // Never stream an unverified policy conclusion. Commit the answer and its citations together.
      await evidence.publish(owner, job.runId, sequence, answer, referenceIds, chunks.join(''), observed, guides, excerpts)
      return
    }
    // Batch small deltas, preserving the complete text for reconnection.
    for (let start = 0; start < chunks.length; start += 8) {
      const batch = chunks.slice(start, start + 8).join('')
      const saved = await workbench.append(owner, job.runId, sequence, batch)
      sequence = saved.sequence
    }
    await workbench.complete(owner, job.runId, sequence, answer.id, answer)
  } catch (error) {
    await progress.finish().catch(() => undefined)
    const isTimeout = (error instanceof Error && error.name === 'TimeoutError')
      || (error instanceof RequestError && error.code === 'AGENT_TIMEOUT')
    const code = isTimeout ? 'AGENT_TIMEOUT' : error instanceof RequestError ? error.code : 'LOCAL_RUN_FAILED'
    await workbench.failPendingRun(owner, job.runId, sequence, code)
  }
}
