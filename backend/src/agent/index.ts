import { setTimeout as delay } from 'node:timers/promises'
import type { AgentAdapter } from '../contracts.js'
import { generateAnswer, verificationAnswer } from './answer.js'
import { prepareContext } from './context.js'
import type { ModelClient } from './model-client.js'
import { retrieveEvidence } from './retrieval.js'
import type { Search } from './retrieval.js'

export function createAcademicAgent(options: { search: Search; model?: ModelClient; chunkDelay?: number }): AgentAdapter {
  return {
    async generate(input, onDelta, signal) {
      signal.throwIfAborted()
      if (!options.model && input.question === '模拟故障') {
        await delay(options.chunkDelay === 0 ? 0 : 250, undefined, { signal })
        throw new Error('Simulated agent failure')
      }

      const context = prepareContext(input)
      const result = context.intent === 'actual_record' ? verificationAnswer(input.question)
        : await generateAnswer(context, await retrieveEvidence(context, options.search, input.runId, signal), options.model, signal)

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
