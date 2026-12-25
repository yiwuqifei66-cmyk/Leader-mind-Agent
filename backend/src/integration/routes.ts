import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { demoDocument, type DocumentGrant, type ReaderFactory } from './knowledge.js'

const base = '/api/integration/v1/knowledge'
const actions = ['list', 'read', 'search'] as const
type Action = typeof actions[number]
type Grant = { clientId: string; tokenSha256: string; documents: DocumentGrant[]; actions: Action[] }
type Audit = { requestId: string; clientId?: string; action: Action; status: number; elapsedMs: number }

class Failure extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}
function invalid(): never {
  throw new Failure(400, 'INVALID_INPUT', '请检查请求字段和取值。')
}
function stale(): never {
  throw new Failure(409, 'STALE_REFERENCE', '资料版本或分页已变化，请重新查询。')
}
function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) invalid()
  return value as Record<string, unknown>
}
function identifier(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value)) invalid()
  return value
}
function count(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) invalid()
  return value
}

// Temporary service identity adapter. Never merge permissions from request headers or body.
export function parseGrants(raw: string | undefined): Grant[] {
  if (!raw?.trim()) return []
  try {
    const items: unknown = JSON.parse(raw)
    if (!Array.isArray(items) || items.length > 100) invalid()
    const clients = new Set<string>()
    const hashes = new Set<string>()
    return items.map(item => {
      const g = fields(item, ['clientId', 'tokenSha256', 'documents', 'actions'])
      const clientId = identifier(g.clientId)
      const tokenSha256 = g.tokenSha256
      if (typeof tokenSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(tokenSha256) ||
          hashes.has(tokenSha256) || clients.has(clientId)) invalid()
      hashes.add(tokenSha256)
      clients.add(clientId)
      if (!Array.isArray(g.actions) || !g.actions.length || g.actions.some(a => !actions.includes(a))) invalid()
      if (!Array.isArray(g.documents) || !g.documents.length || g.documents.length > 100) invalid()
      const documents = g.documents.map(entry => {
        const doc = fields(entry, ['documentId', 'version'])
        return { documentId: identifier(doc.documentId), version: identifier(doc.version) }
      })
      if (new Set(documents.map(doc => doc.documentId)).size !== documents.length) invalid()
      if (documents.some(doc => doc.documentId === demoDocument.documentId &&
          (documents.length !== 1 || doc.version !== demoDocument.version))) invalid()
      return { clientId, tokenSha256, documents, actions: g.actions }
    })
  } catch {
    throw new Error('WORKBENCH_KNOWLEDGE_GRANTS 配置无效，请检查服务身份、工具和文档版本。')
  }
}

function authorize(header: string | undefined, grants: Grant[]) {
  const token = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(header ?? '')?.[1]
  if (!token) return
  const digest = createHash('sha256').update(token).digest()
  return grants.find(g => timingSafeEqual(digest, Buffer.from(g.tokenSha256, 'hex')))
}

function paginate<T>(rows: T[], grant: Grant, action: Action, body: Record<string, unknown>) {
  const limit = count(body.limit, 10, 20)
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([grant, action, body.documentId, body.version, rows])).digest('hex')
  let offset = 0
  if (body.cursor !== undefined) {
    if (typeof body.cursor !== 'string' || body.cursor.length > 2048) invalid()
    const match = /^([1-9]\d{0,9})\.([0-9a-f]{64})$/.exec(body.cursor)
    if (!match) invalid()
    offset = Number(match[1])
    if (offset >= rows.length || match[2] !== fingerprint) stale()
  }
  const end = offset + limit
  return { items: rows.slice(offset, end), nextCursor: end < rows.length ? end + '.' + fingerprint : undefined }
}

async function execute(action: Action, input: unknown, grant: Grant, factory: ReaderFactory) {
  const reader = factory(grant.documents)
  if (action === 'search') {
    const body = fields(input, ['query', 'topK'])
    if (typeof body.query !== 'string' || !body.query.trim() || body.query.length > 500 || body.query.includes('\0')) invalid()
    return { matches: await reader.search(body.query.trim(), count(body.topK, 5, 10)) }
  }
  if (action === 'list') {
    const body = fields(input, ['cursor', 'limit'])
    const { items, nextCursor } = paginate(await reader.list(), grant, action, body)
    return { documents: items, nextCursor }
  }
  const body = fields(input, ['documentId', 'version', 'passageId', 'cursor', 'limit'])
  const documentId = identifier(body.documentId)
  const version = identifier(body.version)
  const passageId = body.passageId === undefined ? undefined : identifier(body.passageId)
  if (passageId && (body.cursor !== undefined || body.limit !== undefined)) invalid()
  const rows = await reader.read(documentId, passageId)
  const first = rows[0]
  if (!first) throw new Failure(404, 'NOT_FOUND', '资料不存在或不可访问。')
  if (first.version !== version) stale()
  const passages = rows.map(({ passageId, section, text }) => ({ passageId, section, text }))
  const { items, nextCursor } = paginate(passages, grant, action, body)
  return { documentId, version, title: first.title, passages: items, nextCursor }
}

export function registerKnowledgeTools(app: FastifyInstance, factory: ReaderFactory, grants: Grant[],
  audit: (event: Audit) => void = event => console.info(JSON.stringify({ tool: 'knowledge', ...event }))) {
  if (!grants.length) return
  const buckets = new Map<string, { since: number; calls: number }>()
  for (const action of actions) {
    app.post(base + '/' + action, {
      bodyLimit: 8192,
      errorHandler(error, _request, reply) {
        const status = (error as { statusCode?: number }).statusCode
        const denied = status === 403
        const requestId = randomUUID()
        const http = denied ? 403 : status && status >= 400 && status < 500 ? 400 : 503
        audit({ requestId, action, status: http, elapsedMs: 0 })
        return reply.code(http).send({ requestId, code: denied ? 'FORBIDDEN' : http === 400 ? 'INVALID_INPUT' : 'UNAVAILABLE',
          message: '请求无法受理。' })
      },
    }, async (request, reply) => {
      const requestId = randomUUID()
      const start = Date.now()
      const grant = authorize(request.headers.authorization, grants)
      reply.header('cache-control', 'no-store')
      let status = 200
      try {
        if (!grant) throw new Failure(401, 'UNAUTHORIZED', '需提供有效服务凭证。')
        if (!grant.actions.includes(action)) throw new Failure(403, 'FORBIDDEN', '未授权使用该工具。')
        let bucket = buckets.get(grant.clientId)
        if (!bucket || start - bucket.since >= 60000) {
          bucket = { since: start, calls: 0 }
          buckets.set(grant.clientId, bucket)
        }
        if (++bucket.calls > 60) throw new Failure(429, 'RATE_LIMITED', '请求过于频繁。')
        const result = await execute(action, request.body, grant, factory)
        return { requestId, ...result }
      } catch (error) {
        const failure = error instanceof Failure ? error : new Failure(503, 'UNAVAILABLE', '知识服务暂不可用。')
        status = failure.status
        return reply.code(status).send({ requestId, code: failure.code, message: failure.message })
      } finally {
        audit({ requestId, clientId: grant?.clientId, action, status, elapsedMs: Date.now() - start })
      }
    })
  }
}
