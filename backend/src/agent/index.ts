import { setTimeout as delay } from 'node:timers/promises'
import type { AgentAdapter } from '../contracts.js'
import { generateAnswer, verificationAnswer } from './answer.js'
import { activeAttachment, attachmentAnswer, readAttachment, readsAttachmentDirectly } from './attachment-reader.js'
import { isConditionReply, prepareContext } from './context.js'
import type { ModelClient } from './model-client.js'
import { applyPersonalMemory } from './personal-memory.js'
import { retrieveEvidence } from './retrieval.js'
import type { Search, SearchMatch } from './retrieval.js'

export function createAcademicAgent(options: { search: Search; model?: ModelClient; chunkDelay?: number }): AgentAdapter {
  return {
    async generate(input, onDelta, signal, onPhase) {
      signal.throwIfAborted()
      if (!options.model && input.question === '模拟故障') {
        await delay(options.chunkDelay === 0 ? 0 : 250, undefined, { signal })
        throw new Error('Simulated agent failure')
      }

      const attachment = activeAttachment(input)
      const previous = input.attachment ? undefined : input.history.at(-1)?.answer?.attachmentEvidence
      const observed = attachment ? await readAttachment(attachment, input.question, options.model, signal, previous) : undefined
      const context = prepareContext(input, observed)
      const direct = observed && context.intent !== 'actual_record' && (readsAttachmentDirectly(input.question, context.intent)
        || (context.intent === 'method' && isConditionReply(input.question)))
      let passages: SearchMatch[] = []
      if (context.intent !== 'actual_record' && !direct) {
        onPhase?.('retrieving')
        passages = await retrieveEvidence(context, options.search, input.runId, signal, () => onPhase?.('checking_scope'))
      }
      onPhase?.('composing')
      const answer = context.intent === 'actual_record' ? verificationAnswer(input.question)
        : observed && direct ? attachmentAnswer(observed) : await generateAnswer(context, passages, options.model, signal)
      const result = applyPersonalMemory(answer, context, input.personalMemory)
      if (observed) {
        const effectiveConditions = { ...(context.campus ? { campus: context.campus } : {}), ...(context.format ? { format: context.format } : {}) }
        const { sourceText, ...evidence } = observed
        result.attachmentEvidence = { ...evidence, effectiveConditions,
          ...(observed.mediaType.startsWith('image/') && sourceText ? { sourceText } : {}) }
      }

      const visibleText = [result.title, ...result.steps, result.followUp].filter(Boolean).join('\n\n')
      const characters = Array.from(visibleText)
      const chunkSize = Math.max(8, Math.ceil(characters.length / 100))
      for (let index = 0; index < characters.length; index += chunkSize) {
        await delay(options.chunkDelay ?? 24, undefined, { signal })
        onDelta(characters.slice(index, index + chunkSize).join(''))
      }
      return result
    },
  }
}
