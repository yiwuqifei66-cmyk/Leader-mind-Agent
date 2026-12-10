import { post, request } from './workbenchApi'
import type { AttachedFileMeta, CitationPreview, KnowledgeCategory } from './workbenchApi'

export interface KnowledgeDocument {
  id: string
  title: string
  name: string
  visibility: 'personal' | 'team'
  category: KnowledgeCategory
  status: 'processing' | 'ready' | 'failed'
  reviewStatus?: 'sample' | 'reviewed'
  version: string | number
  passageCount: number
  downloadable?: boolean
  attachedFile?: AttachedFileMeta
  updatedAt: string
  error?: string
}

export type KnowledgePassage = Pick<CitationPreview, 'passageId' | 'section' | 'text' | 'category'>
export type KnowledgeDetail = KnowledgeDocument & { passages: KnowledgePassage[]; markdown?: string }
export type KnowledgeMatch = KnowledgePassage & Pick<CitationPreview, 'documentId' | 'version' | 'title'> & {
  visibility?: KnowledgeDocument['visibility']
  status?: KnowledgeDocument['reviewStatus']
}

export type ScriptVisibility = 'personal' | 'team'
export type LeaderScriptInput = { rawText: string; scenarioHint?: string; conversationId?: string; messageId?: string }
export type LeaderScriptFields = {
  title: string
  scenario: string
  scope: NonNullable<CitationPreview['scope']>
  scriptBody: string
  boundaries: string
}
export type LeaderScriptDraft = LeaderScriptFields & {
  id: string
  status: 'draft' | 'published' | 'discarded'
  targetVisibility: ScriptVisibility
  publishedDocumentId: string | null
}

export interface MemorySettings {
  enabled: boolean
  autoExtract: boolean
}

export type MemoryKind = 'preference' | 'fact'
export type MemorySource = {
  kind: 'message' | 'paste' | 'manual'
  quote: string
  conversationId?: string
  messageId?: string
}

export type MemoryItem = {
  id: string
  text: string
  kind: MemoryKind
  scope: string
  status: 'active' | 'pending' | 'suspended'
  version: string | number
  updatedAt: string
  confirmedAt?: string
  sources: MemorySource[]
}

export type MemoryJob = {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  createdAt: string
  conversationId?: string
  error?: string
  summary?: string
}

const knowledge = '/api/knowledge/documents'
const scripts = '/api/knowledge/scripts'
const drafts = `${scripts}/drafts`
const memory = '/api/memory'
const segment = encodeURIComponent

function patch<T>(path: string, body: object) {
  return request<T>(path, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}

export function uploadKnowledgeFile(documentId: string, file: File) {
  const query = new URLSearchParams({ fileName: file.name })
  return request<{ documentId: string; attachedFile: AttachedFileMeta }>(`${knowledge}/${segment(documentId)}/file?${query}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
  })
}

export function deleteKnowledgeFile(documentId: string) {
  return request<{ removed: true; documentId: string }>(`${knowledge}/${segment(documentId)}/file`, { method: 'DELETE' })
}

export const knowledgeApi = {
  list: (signal?: AbortSignal) => request<{ documents: KnowledgeDocument[] }>(knowledge, { signal }),
  upload: (file: File) => request<KnowledgeDocument>(`${knowledge}?${new URLSearchParams({ fileName: file.name })}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
  }),
  detail: (id: string, signal?: AbortSignal, version?: string | number) => request<KnowledgeDetail>(
    `${knowledge}/${segment(id)}${version === undefined ? '' : `?${new URLSearchParams({ version: String(version) })}`}`, { signal },
  ),
  search: (query: string, signal?: AbortSignal) => request<{ matches: KnowledgeMatch[] }>(
    `/api/knowledge/search?${new URLSearchParams({ q: query })}`, { signal },
  ),
  retry: (id: string) => post<KnowledgeDocument>(`${knowledge}/${segment(id)}/retry`),
  remove: (id: string) => request<void>(`${knowledge}/${segment(id)}`, { method: 'DELETE' }),
}

export const leaderScriptApi = {
  extract: (input: LeaderScriptInput) => post<LeaderScriptDraft>(`${scripts}/extract`, input),
  list: (signal?: AbortSignal) => request<{ drafts: LeaderScriptDraft[] }>(drafts, { signal }),
  edit: (id: string, fields: LeaderScriptFields) => patch<LeaderScriptDraft>(`${drafts}/${segment(id)}`, fields),
  discard: (id: string) => request<{ ok: true }>(`${drafts}/${segment(id)}`, { method: 'DELETE' }),
  publish: (id: string, visibility: ScriptVisibility) => post<LeaderScriptDraft>(`${drafts}/${segment(id)}/publish`, { visibility }),
  withdraw: (documentId: string) => request<{ ok: true }>(`${scripts}/team/${segment(documentId)}`, { method: 'DELETE' }),
}

export const memoryApi = {
  settings: (signal?: AbortSignal) => request<MemorySettings>(`${memory}/settings`, { signal }),
  updateSettings: (settings: Partial<MemorySettings>) => patch<MemorySettings>(`${memory}/settings`, settings),
  list: (signal?: AbortSignal) => request<{ items: MemoryItem[]; version: string | number }>(`${memory}/items`, { signal }),
  save: (item: { messageId: string; kind: MemoryKind; scope: string }) => post<MemoryItem>(`${memory}/items`, item),
  update: (id: string, fields: Partial<Pick<MemoryItem, 'text' | 'kind' | 'scope'>> & { action?: 'confirm' }) =>
    patch<MemoryItem>(`${memory}/items/${segment(id)}`, fields),
  remove: (id: string) => request<void>(`${memory}/items/${segment(id)}`, { method: 'DELETE' }),
  jobs: (signal?: AbortSignal) => request<{ jobs: MemoryJob[] }>(`${memory}/jobs`, { signal }),
  extract: (input: { conversationId: string } | { text: string }) => post<MemoryJob>(`${memory}/jobs`, input),
  retry: (id: string) => post<MemoryJob>(`${memory}/jobs/${segment(id)}/retry`),
}
