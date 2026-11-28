export type AnswerKind = 'answered' | 'needs_more_info' | 'insufficient' | 'needs_verification'

export interface PassageKey {
  documentId: string
  version: string
  passageId: string
}

export interface Citation extends PassageKey {
  title: string
  section: string
  status: string
}

export interface AgentInput {
  runId: string
  question: string
  history: { question: string; answer?: Answer }[]
}

export interface AgentResult {
  kind: AnswerKind
  title: string
  steps: string[]
  followUp?: string
  referenceIds: string[]
}

export interface AgentAdapter {
  generate(input: AgentInput, onDelta: (text: string) => void, signal: AbortSignal): Promise<AgentResult>
}

export type Answer = Omit<AgentResult, 'referenceIds'> & { id: string; citations: Citation[] }
export type ApiError = { code: string; message: string }

export interface Run {
  id: string
  conversationId: string
  messageId: string
  status: 'running' | 'completed' | 'failed'
  sequence: number
  text: string
  modelId?: string
  answer?: Answer
  error?: ApiError
}

export interface ConversationSummary {
  id: string
  title: string
  updatedAt: string
}

export interface Conversation extends ConversationSummary {
  exchanges: { id: string; question: string; run: Run }[]
}

export type Submission = { messageId: string; runId: string }

export class RequestError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message)
  }
}
