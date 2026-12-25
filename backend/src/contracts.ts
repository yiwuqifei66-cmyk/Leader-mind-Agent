import { sanitizeWebUrl } from './web-search.js'

export type AnswerKind = 'answered' | 'needs_more_info' | 'insufficient' | 'needs_verification' | 'attachment_read' | 'conversation'
export type ConversationMode = 'social' | 'general' | 'draft'
export type AnswerDeliverable = { kind: 'checklist' | 'parent_message' | 'steps'; text: string }
export type AnswerAudience = 'internal' | 'parent' | 'student' | 'public_moments' | 'general'
export type AnswerSourceKind = 'internal_policy' | 'web_reference' | 'general_reference' | 'conversation' | 'verification'
export interface AnswerSegment {
  id: string
  taskId?: string
  audience: AnswerAudience
  sourceKind: AnswerSourceKind
  text: string
  referenceIds?: string[]
  citations?: PassageKey[]
  webSourceIds?: string[]
  verified?: boolean
}

export type SearchConditions = { campus?: string; format?: 'online' | 'offline' }
export type AccountRole = 'leader' | 'member'
export type AccountUser = { id: string; username: string; role: AccountRole }
export type FeedbackCategory = 'wrong_answer' | 'missing_knowledge' | 'bad_copy' | 'want_file' | 'other'
export type FeedbackItem = {
  sourceDeleted?: boolean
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
export type KnowledgeTopic = 'consultation' | 'enrollment' | 'finance' | 'communication' | 'supervision' | 'forms' | 'other'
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

export const knowledgeFileMediaTypes = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
} as const

export interface DownloadableFile {
  documentId: string
  fileName: string
  mediaType: string
  size: number
  source: 'attachment' | 'markdown'
  title: string
  status: string
  visibility: 'personal' | 'team'
  downloadUrl: string
}

export interface Citation extends PassageKey {
  downloadable?: boolean
  fileName?: string
  title: string
  section: string
  status: string
  category?: KnowledgeCategory
  highlights?: string[]
  visibility?: 'personal' | 'team'
  canonicalDocumentId?: string
  canonicalTitle?: string
  canonicalTopic?: KnowledgeTopic
  canonicalSection?: string
  canonicalDownloadable?: boolean
  canonicalFileName?: string
}

export type MemoryKind = 'preference' | 'fact'
export type MemoryContextItem = { id: string; text: string; kind: MemoryKind; scope: string }
export type PersonalMemoryContext = { version: number; items: MemoryContextItem[] }

export interface WebSource {
  id: string
  title: string
  url: string
  siteName?: string
  snippet?: string
}

export function isValidWebSource(value: unknown): value is WebSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { id, title, url, siteName, snippet } = value as WebSource
  return typeof id === 'string' && /^web-[1-5]$/u.test(id)
    && typeof title === 'string' && Boolean(title.trim()) && title.length <= 160
    && Boolean(sanitizeWebUrl(url))
    && (siteName === undefined || (typeof siteName === 'string' && siteName.length <= 40))
    && (snippet === undefined || (typeof snippet === 'string' && snippet.length <= 300))
}

export type TracePhase = 'retrieving' | 'searching_web' | 'checking_scope' | 'composing' | 'verifying_citations'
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
  webSearch?: boolean
  runId: string
  question: string
  history: { question: string; answer?: Answer }[]
  attachment?: AttachmentInput
  previousAttachment?: AttachmentInput
  personalMemory?: PersonalMemoryContext
}

export interface AgentResult {
  webSources?: WebSource[]
  kind: AnswerKind
  conversationMode?: ConversationMode
  title: string
  steps: string[]
  conclusion?: string
  deliverable?: AnswerDeliverable
  segments?: AnswerSegment[]
  notices?: string[]
  followUp?: string
  files?: DownloadableFile[]
  referenceIds: string[]
  clarifications?: Clarification[]
  excerpts?: { referenceId: string; quote: string }[]
  attachmentEvidence?: AttachmentEvidence
  usedMemoryIds?: string[]
}

const answerKinds = new Set(['answered', 'needs_more_info', 'insufficient', 'needs_verification', 'attachment_read', 'conversation'])
const conversationModes = new Set(['social', 'general', 'draft'])
const deliverableKinds = new Set(['checklist', 'parent_message', 'steps'])
const answerAudiences = new Set<AnswerAudience>(['internal', 'parent', 'student', 'public_moments', 'general'])
const answerSourceKinds = new Set<AnswerSourceKind>(['internal_policy', 'web_reference', 'general_reference', 'conversation', 'verification'])

function isValidSegment(value: unknown): value is AnswerSegment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const seg = value as AnswerSegment
  return typeof seg.id === 'string' && Boolean(seg.id.trim()) && seg.id.length <= 40
    && (seg.taskId === undefined || (typeof seg.taskId === 'string' && Boolean(seg.taskId.trim()) && seg.taskId.length <= 40))
    && answerAudiences.has(seg.audience)
    && answerSourceKinds.has(seg.sourceKind)
    && typeof seg.text === 'string' && Boolean(seg.text.trim()) && seg.text.length <= 16_000
    && (seg.referenceIds === undefined || (Array.isArray(seg.referenceIds) && seg.referenceIds.every((id) => typeof id === 'string' && Boolean(id.trim()))))
    && (seg.webSourceIds === undefined || (Array.isArray(seg.webSourceIds) && seg.webSourceIds.every((id) => typeof id === 'string' && /^web-[1-5]$/u.test(id))))
    && (seg.verified === undefined || typeof seg.verified === 'boolean')
}

export function knowledgeDownloadUrl(documentId: string): string {
  return `/api/knowledge/${encodeURIComponent(documentId)}/download`
}

function isDownloadableFile(value: unknown): value is DownloadableFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const file = value as DownloadableFile
  if (![file.documentId, file.fileName, file.mediaType, file.title, file.status]
    .every((field) => typeof field === 'string' && Boolean(field.trim()))) return false
  const extension = file.fileName.slice(file.fileName.lastIndexOf('.')).toLowerCase()
  return Object.hasOwn(knowledgeFileMediaTypes, extension)
    && file.mediaType === knowledgeFileMediaTypes[extension as keyof typeof knowledgeFileMediaTypes]
    && /^[a-z\d][a-z\d._-]{0,79}$/iu.test(file.documentId)
    && !/[\\/\p{Cc}]/u.test(file.fileName) && !file.fileName.includes('..') && file.fileName.length <= 180
    && Number.isSafeInteger(file.size) && file.size > 0
    && (file.source === 'attachment' || (file.source === 'markdown' && extension === '.md'))
    && (file.visibility === 'personal' || file.visibility === 'team')
    && file.downloadUrl === knowledgeDownloadUrl(file.documentId)
}

export function validateResult(result: AgentResult): void {
  if (!result || !answerKinds.has(result.kind) || typeof result.title !== 'string' || !result.title.trim()
    || !Array.isArray(result.steps) || !result.steps.every((step) => typeof step === 'string')
    || (result.followUp !== undefined && typeof result.followUp !== 'string')
    || !Array.isArray(result.referenceIds) || !result.referenceIds.every((id) => typeof id === 'string')) {
    throw new Error('Invalid agent result')
  }
  const { kind, conversationMode, steps, conclusion, deliverable, notices, referenceIds,
    attachmentEvidence, usedMemoryIds, followUp, clarifications, excerpts, files } = result
  const { webSources, segments } = result
  if (webSources !== undefined && (!Array.isArray(webSources) || webSources.length > 5 || !webSources.every(isValidWebSource))) {
    throw new Error('Invalid web sources')
  }
  if (segments !== undefined && (!Array.isArray(segments) || segments.length > 32 || !segments.every(isValidSegment))) {
    throw new Error('Invalid structured answer')
  }
  if (files !== undefined && (kind === 'conversation' || !Array.isArray(files) || !files.every(isDownloadableFile))) {
    throw new Error('Invalid downloadable files')
  }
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
