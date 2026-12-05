import { post, request } from './workbenchApi'
import type { CitationPreview } from './workbenchApi'

export interface KnowledgeDocument {
  id: string
  title: string
  name: string
  visibility: 'personal' | 'team'
  status: 'processing' | 'ready' | 'failed'
  reviewStatus?: 'sample' | 'reviewed'
  version: string | number
  passageCount: number
  updatedAt: string
  error?: string
}

export type KnowledgePassage = Pick<CitationPreview, 'passageId' | 'section' | 'text'>
export type KnowledgeDetail = KnowledgeDocument & { passages: KnowledgePassage[] }
export type KnowledgeMatch = KnowledgePassage & Pick<CitationPreview, 'documentId' | 'version' | 'title'> & {
  visibility?: KnowledgeDocument['visibility']
  status?: KnowledgeDocument['reviewStatus']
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
const memory = '/api/memory'
const segment = encodeURIComponent

function patch<T>(path: string, body: object) {
  return request<T>(path, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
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
