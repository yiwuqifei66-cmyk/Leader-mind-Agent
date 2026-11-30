import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import cookie from '@fastify/cookie'
import Fastify, { LogController } from 'fastify'
import type { FastifyRequest } from 'fastify'
import type { ModelClient } from './agent/model-client.js'
import { imageLimit, validateAttachment } from './attachment.js'
import type { AgentAdapter, Run, SearchConditions } from './contracts.js'
import { RequestError } from './contracts.js'
import { openDatabase } from './database.js'
import { KnowledgeStore } from './knowledge.js'
import { ModelCatalog } from './model-catalog.js'
import { RunService } from './run-service.js'
import { notFound, WorkbenchStore } from './workbench-store.js'

const sessionCookie = 'leader_session'
const validUuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
const validIdentifier = /^[a-z\d][a-z\d._-]{0,79}$/i

function sessionId(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function requireSession(request: FastifyRequest, store: WorkbenchStore): string {
  const token = request.cookies[sessionCookie]
  if (!token || !store.hasSession(sessionId(token))) throw notFound()
  return sessionId(token)
}

function badInput(label: string): RequestError {
  return new RequestError(400, 'INVALID_INPUT', `${label}无效或缺失。`)
}

function objectField(value: unknown, field: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[field] : undefined
}

function requiredText(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || value.length > limit || !value.trim()) throw badInput(label)
  return value.trim()
}

function searchConditions(value: unknown): SearchConditions | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => key !== 'campus' && key !== 'format')) throw badInput('检索条件')
  const campus = objectField(value, 'campus')
  const format = objectField(value, 'format')
  if (format !== undefined && format !== 'online' && format !== 'offline') throw badInput('试听形式')
  return { ...(campus !== undefined ? { campus: requiredText(campus, '校区', 120) } : {}), ...(format ? { format } : {}) }
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !validUuid.test(value)) throw badInput(label)
  return value.toLowerCase()
}

function routeId(request: FastifyRequest): string {
  const value = objectField(request.params, 'id')
  if (typeof value !== 'string' || !validUuid.test(value)) throw notFound()
  return value.toLowerCase()
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !validIdentifier.test(value)) throw badInput(label)
  return value
}

function sameOrigin(request: FastifyRequest): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (!origin) return true
  if (origin === `http://${request.headers.host}`) return true
  // Vite may forward a backend Host while the browser origin remains its local port.
  return (request.headers.host === '127.0.0.1:3001' || request.headers.host === 'localhost:3001')
    && (origin === 'http://127.0.0.1:5173' || origin === 'http://localhost:5173')
}

function authorizedAgent(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Bearer ')) return false
  const actual = Buffer.from(header.slice(7))
  const expected = Buffer.from(token)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export interface AppOptions {
  db?: DatabaseSync
  agent?: AgentAdapter
  model?: ModelClient
  models?: ModelCatalog
  agentToken?: string
  chunkDelay?: number
  logger?: boolean
}

export function createApp(options: AppOptions = {}) {
  const app = Fastify({
    logger: options.logger ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
  })
  const db = options.db ?? openDatabase()
  const knowledge = new KnowledgeStore(db)
  const store = new WorkbenchStore(db)
  const models = options.models ?? new ModelCatalog(options.model
    ? [{ id: 'configured', label: '已配置模型', client: options.model }]
    : [])
  const runs = new RunService(store, knowledge, {
    agent: options.agent,
    models,
    chunkDelay: options.chunkDelay,
    onError(error, runId) {
      app.log.warn({ runId, code: error instanceof RequestError ? error.code : 'AGENT_FAILED' }, 'Run ended early')
    },
  })
  const agentToken = (options.agentToken ?? process.env.WORKBENCH_AGENT_TOKEN)?.trim()
  const openStreams = new Set<() => void>()

  app.register(cookie)
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))
  app.addHook('onListen', async () => store.recoverInterruptedRuns())
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (request.method === 'POST' && request.url.startsWith('/api/') && !sameOrigin(request)) {
      throw new RequestError(403, 'ORIGIN_FORBIDDEN', '请从工作台页面发起请求。')
    }
  })
  app.addHook('preClose', async () => {
    for (const close of openStreams) close()
    await runs.stop()
  })
  if (!options.db) app.addHook('onClose', async () => db.close())

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof RequestError) {
      void reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } })
      return
    }
    const status = (error as { statusCode?: number }).statusCode
    if (status === 413 && request.method === 'POST' && request.url.split('?')[0]?.endsWith('/attachments')) {
      void reply.code(413).send({ error: { code: 'ATTACHMENT_TOO_LARGE', message: '图片不能超过 8 MiB。' } })
      return
    }
    if (status && status >= 400 && status < 500) {
      void reply.code(status).send({ error: { code: 'INVALID_INPUT', message: '请求数据无效。' } })
      return
    }
    request.log.error({ requestId: request.id, name: error instanceof Error ? error.name : 'Error' }, 'Workbench request failed')
    void reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: '工作台服务暂时不可用。' } })
  })
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({
    error: { code: 'NOT_FOUND', message: '找不到这条记录。' },
  }))

  app.post('/api/workbench/session', (request, reply) => {
    let token = request.cookies[sessionCookie]
    if (!token || !store.hasSession(sessionId(token))) {
      token = randomBytes(32).toString('base64url')
      store.createSession(sessionId(token))
    }
    return reply.setCookie(sessionCookie, token, {
      path: '/api', httpOnly: true, sameSite: 'strict', secure: request.protocol === 'https', maxAge: 30 * 24 * 60 * 60,
    }).send({ ok: true })
  })

  app.get('/api/workbench/models', (request) => {
    requireSession(request, store)
    return models.describe()
  })

  app.get('/api/conversations', (request) => ({ conversations: store.listConversations(requireSession(request, store)) }))
  app.post('/api/conversations', (request) => store.createConversation(
    requireSession(request, store), uuid(objectField(request.body, 'id'), '对话编号'),
  ))
  app.get('/api/conversations/:id', (request) => {
    const conversation = store.conversation(requireSession(request, store), routeId(request))
    return { ...conversation, exchanges: conversation.exchanges.map((exchange) => ({
      ...exchange, run: runs.visibleRun(exchange.run),
    })) }
  })
  app.post('/api/conversations/:id/attachments', { bodyLimit: imageLimit }, (request, reply) => {
    const session = requireSession(request, store)
    const id = routeId(request)
    const file = validateAttachment(objectField(request.query, 'fileName'), request.body)
    return reply.code(201).send(store.saveAttachment(session, id, file.name, file.mediaType, file.bytes))
  })
  app.get('/api/conversations/:id/attachments/:attachmentId', (request, reply) => {
    const session = requireSession(request, store)
    const id = routeId(request)
    const attachmentId = uuid(objectField(request.params, 'attachmentId'), '附件编号')
    const file = store.ownedAttachment(session, id, attachmentId)
    return reply.header('X-Content-Type-Options', 'nosniff')
      .type(file.mediaType.startsWith('image/') ? file.mediaType : 'text/plain; charset=utf-8').send(Buffer.from(file.bytes))
  })
  app.post('/api/conversations/:id/messages', (request, reply) => {
    const session = requireSession(request, store)
    const id = routeId(request)
    const requestId = uuid(objectField(request.body, 'requestId'), '发送编号')
    const rawAttachmentId = objectField(request.body, 'attachmentId')
    const attachmentId = rawAttachmentId === undefined ? undefined : uuid(rawAttachmentId, '附件编号')
    const rawQuestion = objectField(request.body, 'question')
    const question = attachmentId && (rawQuestion === undefined || (typeof rawQuestion === 'string' && rawQuestion.length <= 6_000 && !rawQuestion.trim()))
      ? '' : requiredText(rawQuestion, '问题', 6_000)
    const rawModelId = objectField(request.body, 'modelId')
    const requested = rawModelId === undefined ? undefined : identifier(rawModelId, '模型')
    const { submission, start } = store.submit(session, id, requestId, question, {
      requested,
      resolve: (modelId, mediaType) => {
        const choice = models.resolve(modelId)
        if (mediaType?.startsWith('image/') && !choice.client?.supportsImage) {
          throw new RequestError(409, 'MODEL_IMAGE_UNSUPPORTED', '当前模型不能识别图片，请选择支持图片的模型后发送。')
        }
        return choice.id
      },
    }, attachmentId)
    if (start) runs.start(submission.runId)
    return reply.code(202).send(submission)
  })
  app.get('/api/runs/:id', (request) => runs.visibleRun(store.ownedRun(requireSession(request, store), routeId(request))))
  app.post('/api/runs/:id/retry', (request, reply) => {
    const { submission, start } = store.retry(requireSession(request, store), routeId(request), (modelId) => {
      models.resolve(modelId)
    })
    if (start) runs.start(submission.runId)
    return reply.code(202).send(submission)
  })

  app.get('/api/runs/:id/events', (request, reply) => {
    const run = runs.visibleRun(store.ownedRun(requireSession(request, store), routeId(request)))
    const output = reply.hijack().raw
    output.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    })
    output.flushHeaders()
    function write(type: string, payload: Run | { sequence: number; text: string }): boolean {
      return output.write(`id: ${payload.sequence}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`)
    }
    const ready = write('snapshot', run)
    if (run.status !== 'running' || !ready) {
      output.end()
      return
    }

    const keepAlive = setInterval(() => {
      if (!output.write(': keep-alive\n\n')) close()
    }, 15_000)
    const unsubscribe = runs.subscribe(run.id, ({ type, payload }) => {
      if (type === 'trace') {
        if (!output.write(`event: trace\ndata: ${JSON.stringify(payload)}\n\n`)) close()
        return
      }
      if (!write(type, payload) || type !== 'delta') close()
    })
    function close() {
      clearInterval(keepAlive)
      unsubscribe()
      openStreams.delete(close)
      if (!output.writableEnded && !output.destroyed) output.end()
    }
    openStreams.add(close)
    output.once('close', close)
    output.once('error', close)
  })

  app.get('/api/knowledge/:id/preview', (request) => {
    const session = requireSession(request, store)
    const documentId = identifier(objectField(request.params, 'id'), '文档编号')
    const version = identifier(objectField(request.query, 'version'), '文档版本')
    const passageId = identifier(objectField(request.query, 'passageId'), '段落编号')
    if (!store.canPreview(session, { documentId, version, passageId })) throw notFound()
    const preview = knowledge.preview(documentId, version, passageId)
    if (!preview) throw notFound()
    return { ...preview, isCurrent: knowledge.isCurrent(documentId, version),
      scope: preview.scope ?? { campus: { kind: 'unknown' }, format: 'unknown' } }
  })

  app.post('/api/messages/:id/feedback', (request) => store.saveFeedback(
    requireSession(request, store), routeId(request), requiredText(objectField(request.body, 'reason'), '反馈内容', 2_000),
  ))

  app.post('/internal/knowledge/search', (request) => {
    if (!agentToken) throw notFound()
    if (!authorizedAgent(request.headers.authorization, agentToken)) {
      throw new RequestError(401, 'AGENT_UNAUTHORIZED', '缺少有效的 Agent 调用凭据。')
    }
    const runId = uuid(objectField(request.body, 'runId'), '任务编号')
    const query = requiredText(objectField(request.body, 'query'), '检索词', 6_000)
    return { matches: runs.search(runId, query, searchConditions(objectField(request.body, 'conditions'))) }
  })

  return app
}
