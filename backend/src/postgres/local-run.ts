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
  const input: AgentInput = { runId: job.runId, question: current.question, history: [] }
  for (const item of conversation.items.slice(Math.max(0, index - 12), index)) {
    const run = item.latestRun
    const answer = run?.answer as Answer | null
    if (!run || run.status !== 'completed' || !answer) continue
    try {
      for (const citation of answer.citations) await evidence.preview(owner, run.id, citation)
    } catch (error) {
      if (error instanceof RequestError && [404, 409].includes(error.statusCode)) {
        input.history = []
        continue
      }
      throw error
    }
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
    input.personalMemory = await store.personal.context(owner, current.question)
  }
  return input
}

// Models may be injected by trusted callers. The server defaults to only the local rule catalog.
export async function executeLocalRun(store: PostgresRehearsalHandle, owner: string, job: SubmitResult, models = new ModelCatalog()) {
  const { evidence, workbench } = store
  let sequence = job.sequence
  try {
    const input = await loadInput(store, owner, job)
    const { modelId } = await workbench.ownedRun(owner, job.runId)
    const model = models.resolve(modelId ?? "local-rules").client
    if (!input.attachment && (/多少钱|价格|原价|优惠价|学费|报价/u.test(input.question) ||
        /^(?:那|那么|换成|改成)?(?:线上|线下|优惠)(?:班|课|课程)?(?:呢|怎么样)?[？?。！!]*$/u.test(input.question))) {
      await evidence.answerQuote(owner, job.runId, sequence)
      return
    }
    const agent = createAcademicAgent({
      model,
      ...(store.team ? { rankEvidence: (passages, query) => store.team!.rank(passages, query) } : {}),
      search: async (runId, query, signal, conditions) => {
        signal.throwIfAborted()
        const { passages } = await store.search(owner, query, conditions)
        const matches = []
        for (const passage of passages) {
          if (passage.status !== 'reviewed' || passage.category !== 'policy' || passage.visibility === 'personal') continue
          try {
            matches.push(await evidence.register(owner, runId, passage))
          } catch (error) {
            if (!(error instanceof RequestError && error.code === 'WIKI_CHANGED')) throw error
          }
        }
        return matches
      },
    })
    const chunks: string[] = []
    const result = await agent.generate(input, text => chunks.push(text), AbortSignal.timeout(45000))
    validateResult(result)
    const { referenceIds, excerpts, usedMemoryIds, files, webSources, ...content } = result
    const attachmentId = (input.attachment ?? input.previousAttachment)?.attachmentId
    if ((content.kind === 'attachment_read' && !content.attachmentEvidence) ||
        (content.attachmentEvidence && content.attachmentEvidence.attachmentId !== attachmentId)) {
      throw new RequestError(409, 'UNVERIFIED_ATTACHMENT', '无法核实附件来源。')
    }
    const answer: Answer = { ...content, id: randomUUID(), citations: [] }
    if (referenceIds.length || result.kind === 'answered') {
      // Never stream an unverified policy conclusion. Commit the answer and its citations together.
      await evidence.publish(owner, job.runId, sequence, answer, referenceIds, chunks.join(''))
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
    await workbench.failPendingRun(owner, job.runId, sequence, error instanceof RequestError ? error.code : 'LOCAL_RUN_FAILED')
  }
}
