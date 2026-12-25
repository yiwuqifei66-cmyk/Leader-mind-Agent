// Standalone Node.js adapter. Instantiate on the workbench server, outside the model's tools.
type DocumentRef = { documentId: string; version: string }
type DocumentInfo = DocumentRef & { title: string }
type Passage = { passageId: string; section: string; text: string }
type Page = { cursor?: string; limit?: number }
type Result = { requestId: string }
type PageResult = Result & { nextCursor?: string }
type ReadInput = DocumentRef & ((Page & { passageId?: never }) |
  { passageId: string; cursor?: never; limit?: never })

export class KnowledgeError extends Error {
  constructor(readonly status: number, readonly code: string, readonly requestId?: string) {
    super(code)
  }
}

export function createKnowledgeTools(origin: string, token: string) {
  const url = new URL(origin)
  const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((!local && url.protocol !== 'https:') || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/') throw new Error('Invalid knowledge service origin')
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error('Invalid service credential')

  async function post<T extends Result>(action: string, body: object): Promise<T> {
    const endpoint = new URL('/api/integration/v1/knowledge/' + action, url)
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    })
    const data = await response.json().catch(() => null) as Record<string, unknown> | null
    if (!response.ok) throw new KnowledgeError(response.status, typeof data?.code === 'string' ? data.code : 'HTTP_ERROR',
      typeof data?.requestId === 'string' ? data.requestId : undefined)
    const field = action === 'search' ? 'matches' : action === 'list' ? 'documents' : 'passages'
    if (typeof data?.requestId !== 'string' || !Array.isArray(data[field])) {
      throw new KnowledgeError(response.status, 'INVALID_RESPONSE')
    }
    return data as T
  }

  return {
    searchKnowledge: (input: { query: string; topK?: number }) =>
      post<Result & { matches: (DocumentInfo & Passage)[] }>('search', input),
    readKnowledge: (input: ReadInput) =>
      post<PageResult & DocumentInfo & { passages: Passage[] }>('read', input),
    listKnowledge: (input: Page = {}) =>
      post<PageResult & { documents: DocumentInfo[] }>('list', input),
  }
}
