import { diagnosticVersions, runDiagnostics } from '../agent/diagnostics.js'
import { quoteGuidance, quoteRequest } from '../agent/wiki-quote.js'
import { runProgress } from './run-progress.js'
import { sanitizeWebUrl, type WebSearchProvider } from '../web-search.js'
import { prepareContext } from '../agent/context.js'
import type { WikiGuide } from '../wiki-query.js'
import type { KnowledgePassage } from '../knowledge.js'
import type { SearchMatch } from '../agent/retrieval.js'
import { isDraftRequest } from '../agent/dialogue.js'
import { randomUUID } from 'node:crypto'
import { ModelCatalog } from '../model-catalog.js'
import { createAcademicAgent } from '../agent/index.js'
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
    const { question, topicQuestion } = prepareContext(input)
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
    const model = models.resolve(modelId ?? "local-rules").client
    if (!model) input.webSearch = false
    const prior = input.history.at(-1)?.answer?.title
    const quote = quoteRequest(input.question, prior)
    if (!input.attachment && !isDraftRequest(input.question) && quote) {
      progress.phase('retrieving')
      progress.phase('verifying_citations')
      await progress.finish()
      if (quote.channel && !quote.exception && wikiEnabled) {
        try {
          await evidence.answerQuote(owner, job.runId, sequence)
          return
        } catch (error) {
          if (!(error instanceof RequestError && error.code === 'WIKI_CHANGED')) throw error
        }
      }
      const { referenceIds, ...guidance } = quoteGuidance(!quote.channel && !quote.exception)
      const answer = { ...guidance, id: randomUUID(), citations: [] }
      await workbench.complete(owner, job.runId, sequence, answer.id, answer)
      return
    }
    const observed = new Map<string, SearchMatch>()
    const register = async (hits: KnowledgePassage[]) => {
      if (!hits.length) return []
      const matches = await evidence.registerMatches(owner, job.runId, hits)
      for (const match of matches) observed.set(match.referenceId, match)
      return matches
    }
    let guides: WikiGuide[] = []
    const agent = createAcademicAgent({
      diagnose,
      webSearch: model ? webSearch : undefined,
      catalog: (_runId, signal) => {
        signal.throwIfAborted()
        return store.knowledge.catalog(owner)
      },
      readDocument: async (_runId, documentId, section, signal) => {
        signal.throwIfAborted()
        return register(await store.knowledge.readDocument(owner, documentId, section))
      },
      fileCatalog: () => store.knowledge.fileCatalog(owner),
      wikiLookup: wikiEnabled ? async (_runId, context) => {
        const snapshot = await store.wiki.lookup(context)
        const passages = await register(snapshot.passages)
        if (passages.length !== snapshot.passages.length) throw new RequestError(409, 'WIKI_CHANGED', '依据已变化。')
        guides = snapshot.guides
        // The final transaction checks the live version before publishing.
        return { ...snapshot, passages, isCurrent: () => true }
      } : undefined,
      model,
      ...(store.team ? { rankEvidence: (passages, query) => store.team!.rank(passages, query) } : {}),
      search: async (_runId, query, signal, conditions) => {
        signal.throwIfAborted()
        const { passages } = await store.search(owner, query, conditions, true)
        return register(passages)
      },
    })
    const chunks: string[] = []
    const timeout = AbortSignal.timeout(input.webSearch && webSearch ? 60000 : 45000)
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
    await workbench.failPendingRun(owner, job.runId, sequence, error instanceof RequestError ? error.code : 'LOCAL_RUN_FAILED')
  }
}
