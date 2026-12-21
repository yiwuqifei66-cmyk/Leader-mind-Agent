import type { AgentInput, SearchConditions } from '../contracts.js'

export type AgentContext = SearchConditions & { question: string; topicQuestion: string }

export function prepareContext({ question }: AgentInput): AgentContext {
  return { question, topicQuestion: question }
}
