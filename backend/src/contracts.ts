export type AnswerKind = 'answered' | 'needs_more_info' | 'insufficient' | 'needs_verification' | 'attachment_read' | 'conversation'
export type ConversationMode = 'social' | 'general' | 'draft'
export type AnswerDeliverable = { kind: 'checklist' | 'parent_message' | 'steps'; text: string }

export type SearchConditions = { campus?: string; format?: 'online' | 'offline' }
export type AccountRole = 'leader' | 'member'
export type AccountUser = { id: string; username: string; role: AccountRole }
export type FeedbackCategory = 'wrong_answer' | 'missing_knowledge' | 'bad_copy' | 'want_file' | 'other'
export type FeedbackItem = {
  id: string
  content: string
  category: FeedbackCategory
  authorUsername: string
  createdAt: string
  updatedAt: string
  conversationId?: string
  messageId?: string
  answerId?: string
  authorAccountId?: string
}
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

const answerKinds = new Set(['answered', 'needs_more_info', 'insufficient', 'needs_verification', 'attachment_read', 'conversation'])
const conversationModes = new Set(['social', 'general', 'draft'])
const deliverableKinds = new Set(['checklist', 'parent_message', 'steps'])

export function validateResult(result: AgentResult): void {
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

export interface AgentAdapter {
  generate(input: AgentInput, onDelta: (text: string) => void, signal: AbortSignal,
    onPhase?: (phase: TracePhase) => void, onThinking?: (text: string) => void): Promise<AgentResult>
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
  thinking?: string
  thinkingSequence?: number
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
