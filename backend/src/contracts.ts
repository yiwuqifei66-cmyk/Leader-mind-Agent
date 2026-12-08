export type AnswerKind = 'answered' | 'needs_more_info' | 'insufficient' | 'needs_verification' | 'attachment_read' | 'conversation'
export type ConversationMode = 'social' | 'general' | 'draft'
export type AnswerDeliverable = { kind: 'checklist' | 'parent_message' | 'steps'; text: string }

export type SearchConditions = { campus?: string; format?: 'online' | 'offline' }
export type AccountRole = 'leader' | 'member'
export type AccountUser = { id: string; username: string; role: AccountRole }
export type KnowledgeCategory = 'policy' | 'leader_script'
export type ScriptVisibility = 'personal' | 'team'
export type LeaderScriptFields = {
  title: string
  scenario: string
  scope: KnowledgeScope
  scriptBody: string
  boundaries: string
}
export type KnowledgeScope = {
  campus?: { kind: 'all' | 'unknown' } | { kind: 'specific'; names: string[] }
  format?: 'online' | 'offline' | 'any' | 'unknown'
}

export interface PassageKey {
  documentId: string
  version: string
  passageId: string
}

export interface Citation extends PassageKey {
  title: string
  section: string
  status: string
  category?: KnowledgeCategory
  highlights?: string[]
  visibility?: 'personal' | 'team'
}

export type MemoryKind = 'preference' | 'fact'
export type MemoryContextItem = { id: string; text: string; kind: MemoryKind; scope: string }
export type PersonalMemoryContext = { version: number; items: MemoryContextItem[] }

export type TracePhase = 'retrieving' | 'checking_scope' | 'composing' | 'verifying_citations'
export type RunTraceStep = { stepIndex: number; phase: TracePhase; at: string }
export type Clarification = { id: string; label: string; fill: string }
export type AttachmentMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'text/markdown' | 'text/plain'
export type AttachmentInfo = { attachmentId: string; name: string; mediaType: AttachmentMediaType; size: number }
export type AttachmentInput = AttachmentInfo & { bytes: Uint8Array }
export type AttachmentExcerpt = { text: string; startLine?: number; endLine?: number }
export type AttachmentEvidence = AttachmentInfo & {
  excerpts: AttachmentExcerpt[]
  fields?: { campus?: string; format?: 'online' | 'offline'; reviewStatus?: string }
  effectiveConditions?: SearchConditions
  description?: string
  sourceText?: string
}

export interface AgentInput {
  runId: string
  question: string
  history: { question: string; answer?: Answer }[]
  attachment?: AttachmentInput
  previousAttachment?: AttachmentInput
  personalMemory?: PersonalMemoryContext
}

export interface AgentResult {
  kind: AnswerKind
  conversationMode?: ConversationMode
  title: string
  steps: string[]
  conclusion?: string
  deliverable?: AnswerDeliverable
  notices?: string[]
  followUp?: string
  referenceIds: string[]
  clarifications?: Clarification[]
  excerpts?: { referenceId: string; quote: string }[]
  attachmentEvidence?: AttachmentEvidence
  usedMemoryIds?: string[]
}

export interface AgentAdapter {
  generate(input: AgentInput, onDelta: (text: string) => void, signal: AbortSignal,
    onPhase?: (phase: TracePhase) => void): Promise<AgentResult>
}

export type Answer = Omit<AgentResult, 'referenceIds' | 'excerpts' | 'usedMemoryIds'> & {
  id: string; citations: Citation[]; usedMemories?: MemoryContextItem[]
}

export function isSocialAnswer(answer?: Answer): boolean {
  return answer?.kind === 'conversation' && answer.conversationMode === 'social'
}
export type ApiError = { code: string; message: string }

export interface Run {
  id: string
  conversationId: string
  messageId: string
  status: 'running' | 'completed' | 'failed'
  sequence: number
  text: string
  modelId?: string
  trace?: RunTraceStep[]
  answer?: Answer
  error?: ApiError
}

export interface ConversationSummary {
  id: string
  title: string
  updatedAt: string
  temporary?: boolean
}

export interface Conversation extends ConversationSummary {
  exchanges: { id: string; question: string; run: Run; attachment?: AttachmentInfo }[]
}

export type Submission = { messageId: string; runId: string }

export class RequestError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options)
  }
}
