import { registrationInfo } from './account-access.js'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import cookie from '@fastify/cookie'
import Fastify, { LogController } from 'fastify'
import type { PostgresPersonalStore } from './postgres/personal.js'
import type { Conversation, ConversationSummary } from './contracts.js'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { registerSecurityRoutes } from './account-security-routes.js'
import { credentialTransport } from './credential-transport.js'
import { AccountAuth, accountCookie, accountSessionSeconds, legacyCookie, sessionDigest } from './account-auth.js'
import type { ModelClient } from './agent/model-client.js'
import { extractPersonalMemory } from './agent/memory-extraction.js'
import { imageLimit, validateAttachment } from './attachment.js'
import { CanonicalKnowledgeStore, canonicalTopicLabels, isKnowledgeTopic } from './canonical-knowledge.js'
import type { AccountRole, AgentAdapter, FeedbackCategory, KnowledgeTopic, MemoryKind, Run, SearchConditions } from './contracts.js'
import { RequestError } from './contracts.js'
import { openDatabase, storageTarget, writeTransaction } from './database.js'
import { feedbackCategoryLabels, formatFeedbackCsv, formatFeedbackMarkdown } from './feedback-export.js'
import { attachmentDisposition, describeDownload, fileTooLarge, knowledgeFileLimit, KnowledgeFileStore, markdownFileName } from './knowledge-files.js'
import { capKnowledgeCatalog, KnowledgeStore } from './knowledge.js'
import { assertExtractableSourceAnswer, LeaderScripts } from './leader-scripts.js'
import { ModelCatalog, type WorkbenchModelCatalog } from './model-catalog.js'
import { documentLimit, PersonalKnowledge } from './personal-knowledge.js'
import { PersonalMemory, type MemoryExtractor } from './personal-memory.js'
import { RunService } from './run-service.js'
import { AutoReview } from './wiki-auto-review.js'
import { WikiStore } from './wiki-store.js'
import { WikiBackgroundSlot } from './wiki-bg-slot.js'
import { WikiCatalogService, type WikiCatalogOptions } from './wiki-catalog-service.js'
import { WikiGapStore } from './wiki-gaps.js'
import { WikiMaintenanceService, type WikiMaintenanceOptions } from './wiki-maintenance.js'
import { registerWikiRoutes } from './wiki-routes.js'
import { wikiContext } from './wiki-query.js'
import type { WebSearchProvider } from './web-search.js'
import { createStaticHosting } from './static-hosting.js'
import { isLinkedKnowledgeId, type TeamKnowledge } from './team-knowledge.js'
import { notFound, WorkbenchStore, type AttachmentLimits } from './workbench-store.js'

const validUuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
const validIdentifier = /^[a-z\d][a-z\d._-]{0,79}$/i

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

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value
  throw badInput(label)
}

function memoryKind(value: unknown): MemoryKind {
  if (value === 'preference' || value === 'fact') return value
  throw badInput('记忆类型')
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
  if (origin === `${request.protocol}://${request.headers.host}`) return true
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

type Result<T> = T | Promise<T>
type CommonServices = {
  health?(): Promise<boolean>
  owner(request: FastifyRequest): Result<string>
  models(): WorkbenchModelCatalog
  list(owner: string): Result<ConversationSummary[]>
  create(owner: string, id: string, temporary?: boolean): Result<Conversation>
  history(owner: string, id: string): Result<Conversation>
  memory: Pick<PersonalMemory | PostgresPersonalStore, 'settings' | 'updateSettings' | 'list' | 'remember' | 'update' | 'remove'>
  jobs: {
    jobs(owner: string): Result<unknown>
    enqueue(owner: string, source: { conversationId: string } | { text: string }): Result<unknown>
    retry(owner: string, id: string): Result<unknown>
  }
  upload(owner: string, fileName: unknown, bytes: unknown): Result<unknown>
  removeUpload(owner: string, id: string): Result<unknown>
}

export function registerWorkbenchRoutes(app: FastifyInstance, services: CommonServices) {
  const { owner: requireSession, memory, jobs } = services
  app.get('/api/health', async (_request, reply) => {
    if (services.health && !await services.health()) return reply.code(503).send({ ok: false })
    return { ok: true }
  })
  app.get('/api/workbench/models', async request => {
    await requireSession(request)
    return services.models()
  })
  app.get('/api/conversations', async request => ({ conversations: await services.list(await requireSession(request)) }))
  app.post('/api/conversations', async request => {
    const owner = await requireSession(request)
    const id = uuid(objectField(request.body, 'id'), '对话编号')
    const temporary = optionalBoolean(objectField(request.body, 'temporary'), '临时对话标记')
    return services.create(owner, id, temporary)
  })
  app.get('/api/conversations/:id', async request => services.history(await requireSession(request), routeId(request)))
  app.post('/api/knowledge/documents', { bodyLimit: documentLimit }, async (request, reply) => {
    const owner = await requireSession(request)
    return reply.code(201).send(await services.upload(owner, objectField(request.query, 'fileName'), request.body))
  })
  app.delete('/api/knowledge/documents/:id', async request =>
    services.removeUpload(await requireSession(request), identifier(objectField(request.params, 'id'), '文档编号')))

  app.get('/api/memory/settings', async (request) => memory.settings(await requireSession(request)))
  app.patch('/api/memory/settings', async (request) => {
    const owner = await requireSession(request)
    const enabled = optionalBoolean(objectField(request.body, 'enabled'), '记忆使用设置')
    const autoExtract = optionalBoolean(objectField(request.body, 'autoExtract'), '自动提炼设置')
    return memory.updateSettings(owner, { ...(enabled !== undefined ? { enabled } : {}),
      ...(autoExtract !== undefined ? { autoExtract } : {}) })
  })
  app.get('/api/memory/items', async (request) => memory.list(await requireSession(request)))
  app.post('/api/memory/items', async (request, reply) => {
    const owner = await requireSession(request)
    const text = objectField(request.body, 'text')
    const messageId = objectField(request.body, 'messageId')
    const scope = objectField(request.body, 'scope')
    return reply.code(201).send(await memory.remember(owner, {
      ...(text !== undefined ? { text: requiredText(text, '记忆内容', 600) } : {}),
      ...(messageId !== undefined ? { messageId: uuid(messageId, '来源消息') } : {}),
      kind: memoryKind(objectField(request.body, 'kind') ?? 'preference'),
      scope: scope === undefined ? '通用' : requiredText(scope, '记忆范围', 120),
    }))
  })
  app.patch('/api/memory/items/:id', async (request) => {
    const owner = await requireSession(request)
    const id = routeId(request)
    const text = objectField(request.body, 'text')
    const kind = objectField(request.body, 'kind')
    const scope = objectField(request.body, 'scope')
    const action = objectField(request.body, 'action')
    if (action !== undefined && action !== 'confirm') throw badInput('记忆操作')
    if ([text, kind, scope, action].every((value) => value === undefined)) throw badInput('记忆修改')
    return memory.update(owner, id, {
      ...(text !== undefined ? { text: requiredText(text, '记忆内容', 600) } : {}),
      ...(kind !== undefined ? { kind: memoryKind(kind) } : {}),
      ...(scope !== undefined ? { scope: requiredText(scope, '记忆范围', 120) } : {}),
      ...(action ? { action } : {}),
    })
  })
  app.delete('/api/memory/items/:id', async (request) => memory.remove(await requireSession(request), routeId(request)))
  app.get('/api/memory/jobs', async (request) => ({ jobs: await jobs.jobs(await requireSession(request)) }))
  app.post('/api/memory/jobs', async (request, reply) => {
    const owner = await requireSession(request)
    const conversationId = objectField(request.body, 'conversationId')
    const text = objectField(request.body, 'text')
    if ((text === undefined) === (conversationId === undefined)) throw badInput('提炼来源')
    const job = await jobs.enqueue(owner, conversationId !== undefined
      ? { conversationId: uuid(conversationId, '来源对话') } : { text: requiredText(text, '本人发言', 6000) })
    return reply.code(202).send(job)
  })
  app.post('/api/memory/jobs/:id/retry', async (request, reply) => reply.code(202)
    .send(await jobs.retry(await requireSession(request), routeId(request))))
}

export interface AppOptions {
  wikiEnabled?: boolean
  wikiMaintenanceEnabled?: boolean
  wikiMaintenanceOptions?: Omit<WikiMaintenanceOptions, 'enabled'>
  wikiOrganizationEnabled?: boolean
  wikiCatalogOptions?: Omit<WikiCatalogOptions, 'enabled' | 'slot'>
  wikiReviewerIds?: readonly string[]
  db?: DatabaseSync
  agent?: AgentAdapter
  model?: ModelClient
  models?: ModelCatalog
  webSearch?: WebSearchProvider
  agentToken?: string
  chunkDelay?: number
  attachmentLimits?: AttachmentLimits
  logger?: boolean | { write(message: string): void }
  memoryExtractor?: MemoryExtractor
  teamKnowledge?: TeamKnowledge
  accountLogin?: boolean
  defaultRole?: AccountRole
  staticDir?: string
  trustProxy?: boolean
}

// Select one database before loading any model or team-knowledge configuration.
export async function createConfiguredApp(
  target: ReturnType<typeof storageTarget>,
  options: Pick<AppOptions, 'staticDir' | 'wikiEnabled' | 'wikiReviewerIds'>,
  sqliteOptions: () => Promise<AppOptions>,
  review?: { autoReview: boolean; reviewModel?: ModelClient; models?: AppOptions['models']; teamKnowledge?: TeamKnowledge; webSearch?: WebSearchProvider },
) {
  if (target.driver !== 'sqlite') {
    const { createPostgresPilot } = await import('./postgres/pilot-app.js')
    return createPostgresPilot(target.schema, { ...options, ...review })
  }
  return createApp({ ...await sqliteOptions(), ...options })
}

export function createApp(options: AppOptions = {}) {
  const transport = credentialTransport(options.trustProxy ?? (process.env.WORKBENCH_TRUST_PROXY === 'true'))
  const app = Fastify({
    logger: options.logger ? {
      ...(typeof options.logger === 'object' ? { stream: options.logger } : {}),
      redact: ['req.headers.cookie', 'req.headers.authorization', 'req.body', 'body', 'password',
        'newPassword', 'currentPassword', 'invitation', 'resetCode', 'res.headers["set-cookie"]'],
    } : false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
    trustProxy: transport.trustProxy,
  })
  const db = options.db ?? openDatabase()
  const localKnowledge = new KnowledgeStore(db)
  const canonical = new CanonicalKnowledgeStore(db)
  const wikiEnabled = options.wikiEnabled ?? process.env.WORKBENCH_WIKI_ENABLED === 'true'
  let wiki: WikiStore | undefined
  if (wikiEnabled) {
    try {
      wiki = new WikiStore(db)
    } catch {
      app.log.warn('Wiki storage unavailable. Using the original knowledge store.')
    }
  }
  const team = options.teamKnowledge
  const files = new KnowledgeFileStore(db, team)
  const knowledge: Pick<KnowledgeStore, 'search' | 'catalog' | 'readDocument' | 'preview' | 'isCurrent'> & {
    isCurrentPassage(documentId: string, version: string, passageId: string): boolean
  } = {
    search(query, conditions, owner) {
      const local = localKnowledge.search(query, conditions, owner)
      if (!team) return local
      return team.rank([...team.search(query, conditions), ...local], query)
    },
    catalog(owner) {
      const local = localKnowledge.catalog(owner)
      return team ? capKnowledgeCatalog([...local.filter((entry) => entry.category !== 'leader_script'),
        ...team.catalog(), ...local.filter((entry) => entry.category === 'leader_script')]) : local
    },
    readDocument(documentId, sectionQuery, owner) {
      const direct = isLinkedKnowledgeId(documentId) ? team?.readDocument(documentId, sectionQuery) ?? []
        : localKnowledge.readDocument(documentId, sectionQuery, owner)
      if (direct.length) return direct
      if (!canonical.detail(documentId)) return []
      for (const linkedId of canonical.linkedRetrievalIds(documentId)) {
        const passages = isLinkedKnowledgeId(linkedId) ? team?.readDocument(linkedId, sectionQuery) ?? []
          : localKnowledge.readDocument(linkedId, sectionQuery, owner)
        if (passages.length) return passages
      }
      return []
    },
    preview(documentId, version, passageId, owner) {
      return isLinkedKnowledgeId(documentId) ? team?.preview(documentId, version, passageId) ?? null
        : localKnowledge.preview(documentId, version, passageId, owner)
    },
    isCurrent(documentId, version) {
      return isLinkedKnowledgeId(documentId) ? team?.isCurrent(documentId, version) ?? false
        : localKnowledge.isCurrent(documentId, version)
    },
    isCurrentPassage(documentId, version, passageId) {
      return isLinkedKnowledgeId(documentId) ? team?.isCurrentPassage(documentId, version, passageId) ?? false
        : localKnowledge.isCurrent(documentId, version)
    },
  }
  const store = new WorkbenchStore(db, options.attachmentLimits)
  const authenticationRequired = options.accountLogin ?? false
  const accounts = new AccountAuth(
    db,
    authenticationRequired ? process.env.WORKBENCH_LEADER_USERNAMES ?? '' : '',
    options.defaultRole,
  )
  const staticHosting = createStaticHosting(options.staticDir)

  function requireAccount(request: FastifyRequest) {
    const session = authenticationRequired ? accounts.current(request.cookies[accountCookie]) : undefined
    const expectedAccount = request.headers['x-workbench-account']
    if (session && (expectedAccount === undefined || expectedAccount === session.user.id)) return session
    throw new RequestError(401, 'AUTH_REQUIRED', '请先登录工作台。')
  }

  function requireSession(request: FastifyRequest): string {
    if (authenticationRequired) return requireAccount(request).ownerId
    const owner = accounts.legacyOwner(request.cookies[legacyCookie])
    if (!owner) throw notFound()
    return owner
  }

  function requireLeader(request: FastifyRequest) {
    if (authenticationRequired) {
      const actor = requireAccount(request)
      if (actor.user.role !== 'leader') {
        throw new RequestError(403, 'FORBIDDEN', '仅 Leader 可查看或管理团队权威资料。')
      }
      return actor
    }
    return { ownerId: requireSession(request), user: undefined }
  }

  function fileActor(request: FastifyRequest) {
    if (authenticationRequired) return requireAccount(request)
    const ownerId = accounts.legacyOwner(request.cookies[legacyCookie])
    if (!ownerId) throw new RequestError(401, 'AUTH_REQUIRED', '请先建立工作台会话。')
    return { ownerId, user: undefined }
  }

  function fileDocument(owner: string, id: string) {
    return isLinkedKnowledgeId(id) ? team?.fileDocuments(id)[0]
      : localKnowledge.fileDocuments(owner, id)[0] ?? canonical.fileDocuments(id)[0]
  }

  function fileTarget(request: FastifyRequest, write = false) {
    const { ownerId, user } = fileActor(request)
    const id = objectField(request.params, 'documentId')
    if (typeof id !== 'string' || !validIdentifier.test(id)) throw notFound()
    const document = fileDocument(ownerId, id)
    if (!document) throw notFound()
    if (write && document.ownerSession === null && user?.role !== 'leader') {
      throw new RequestError(403, 'FORBIDDEN', '仅 Leader 可管理团队资料原件。')
    }
    return { ownerId, document }
  }

  function feedbackActor(request: FastifyRequest, legacyRoute = false) {
    if (authenticationRequired) {
      const { ownerId, user } = requireAccount(request)
      return { sessionId: ownerId, authorAccountId: user.id, authorUsername: user.username }
    }
    const sessionId = accounts.legacyOwner(request.cookies[legacyCookie])
    if (!sessionId) {
      if (legacyRoute) throw notFound()
      throw new RequestError(401, 'AUTH_REQUIRED', '请先建立工作台会话。')
    }
    return { sessionId, authorUsername: '本机会话' }
  }

  function accountState(request: FastifyRequest) {
    const user = authenticationRequired ? accounts.current(request.cookies[accountCookie])?.user ?? null : null
    return { authenticationRequired, ...registrationInfo(accounts.registration), user, legacyAvailable: !user && authenticationRequired
      && Boolean(accounts.legacyOwner(request.cookies[legacyCookie])) }
  }

  function accountCookieOptions(request: FastifyRequest) {
    return { path: '/api', httpOnly: true, sameSite: 'strict' as const, secure: request.protocol === 'https' }
  }
  const personalKnowledge = new PersonalKnowledge(db, localKnowledge, files)
  const models = options.models ?? new ModelCatalog(options.model
    ? [{ id: 'configured', label: '已配置模型', client: options.model }]
    : [])
  const scripts = new LeaderScripts(db, localKnowledge, models.resolve().client)
  const memory = new PersonalMemory(db, options.memoryExtractor
    ?? (input => {
      const local = db.prepare("SELECT 1 FROM messages WHERE model_id='local-rules' AND id IN (SELECT value FROM json_each(?))")
        .get(JSON.stringify(input.messages.map(message => message.id)))
      return extractPersonalMemory({ ...input, model: local ? undefined : models.resolve().client })
    }))
  const autoReview = wiki && process.env.WORKBENCH_WIKI_AUTO_REVIEW === 'true'
    ? new AutoReview(db, wiki, models.choices.find(choice => choice.id === 'deepseek-flash')?.client,
      { pinned: process.env.WORKBENCH_WIKI_CONFIRMED_SHA256 })
    : undefined
  if (autoReview) localKnowledge.onChange(() => { void autoReview.run() })
  const wikiBgSlot = wiki ? new WikiBackgroundSlot(db) : undefined
  const wikiMaintenanceEnabled = wikiEnabled
    && (options.wikiMaintenanceEnabled ?? process.env.WORKBENCH_WIKI_MAINTENANCE_ENABLED === 'true')
  const wikiMaintenance = wiki
    ? new WikiMaintenanceService(db, wiki, localKnowledge, () => models.resolve().client, {
        enabled: wikiMaintenanceEnabled,
        slot: wikiBgSlot,
        ...options.wikiMaintenanceOptions,
      })
    : undefined
  const wikiOrganizationEnabled = wikiEnabled && Boolean(wiki)
    && (options.wikiOrganizationEnabled ?? process.env.WORKBENCH_WIKI_ORGANIZATION_ENABLED === 'true')
  const wikiCatalog = wikiOrganizationEnabled && wiki
    ? new WikiCatalogService(db, wiki, () => models.resolve().client, {
        enabled: true,
        slot: wikiBgSlot,
        ...options.wikiCatalogOptions,
      })
    : undefined
  const wikiGaps = wikiOrganizationEnabled ? new WikiGapStore(db) : undefined
  if (wikiMaintenance) {
    localKnowledge.onChange(() => wikiMaintenance.notifyChange())
  }
  if (wikiCatalog) {
    localKnowledge.onChange(() => wikiCatalog.notifyChange())
  }
  const runs = new RunService(store, knowledge, memory, {
    wiki: wiki ? context => wikiContext(wiki, localKnowledge, context) : undefined,
    agent: options.agent,
    webSearch: options.webSearch,
    fileCatalog(owner) {
      const canonicalDocs = canonical.fileDocuments()
      const corpusDocs = [
        ...localKnowledge.fileDocuments(owner).filter(({ documentId }) => !isLinkedKnowledgeId(documentId)),
        ...(team?.fileDocuments() ?? []),
      ]
      const seen = new Set(canonicalDocs.map(({ documentId }) => documentId))
      const combined = [...canonicalDocs]
      const attached = files.metaMap([...canonicalDocs, ...corpusDocs].map(({ documentId }) => documentId), owner)
      for (const doc of corpusDocs) {
        if (seen.has(doc.documentId)) continue
        const mapped = doc.ownerSession === null && Boolean(canonical.resolveCitation(doc.documentId))
        if (mapped && !attached.has(doc.documentId)) continue
        seen.add(doc.documentId)
        combined.push(doc)
      }
      return combined.map((document) => describeDownload(document, attached.get(document.documentId)))
    },
    downloadableFile(owner, documentId) {
      const document = fileDocument(owner, documentId)
      return document && describeDownload(document, files.meta(documentId, owner))
    },
    resolveCanonical(documentId) {
      return canonical.resolveCitation(documentId)
    },
    models,
    chunkDelay: options.chunkDelay,
    rankEvidence: team ? (passages, query) => team.rank(passages, query) : undefined,
    onError(error, runId) {
      const { code, cause } = error instanceof RequestError ? error : { code: 'AGENT_FAILED', cause: undefined }
      const reason = typeof cause === 'string' && /^loop:[a-z_]+$/u.test(cause) ? cause : undefined
      const detail = error instanceof RequestError ? undefined
        : error instanceof Error && /^(?:无法连接|DeepSeek 请求失败|模型服务请求失败|当前模型无法识别图片)/u.test(error.message)
          ? error.message
          : error instanceof Error ? error.name : undefined
      app.log.warn({ runId, code, ...(reason ? { reason } : {}), ...(detail ? { detail } : {}) }, 'Run ended early')
    },
  })
  const agentToken = (options.agentToken ?? process.env.WORKBENCH_AGENT_TOKEN)?.trim()
  const openStreams = new Map<() => void, string | undefined>()

  function closeAccountStreams(token: string | undefined) {
    if (!token) return
    const digest = sessionDigest(token)
    for (const [close, streamDigest] of openStreams) {
      if (streamDigest === digest) close()
    }
  }

  app.register(cookie)
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))
  app.addHook('onListen', async () => {
    store.recoverInterruptedRuns()
    personalKnowledge.recover()
    memory.recover()
    autoReview?.start()
    wikiMaintenance?.recover()
    wikiCatalog?.recover()
  })
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    transport.requireSecure(request)
    if (['POST', 'PATCH', 'DELETE'].includes(request.method) && request.url.startsWith('/api/') && !sameOrigin(request)) {
      throw new RequestError(403, 'ORIGIN_FORBIDDEN', '请从工作台页面发起请求。')
    }
  })
  app.addHook('preClose', async () => {
    for (const close of openStreams.keys()) close()
    try {
      await Promise.all([
        runs.stop(),
        memory.stop(),
        autoReview?.stop() ?? Promise.resolve(),
        wikiMaintenance?.stop() ?? Promise.resolve(),
        wikiCatalog?.stop() ?? Promise.resolve(),
      ])
    } finally {
      wikiGaps?.close()
    }
  })
  if (!options.db) app.addHook('onClose', async () => db.close())
  if (team) app.addHook('onClose', async () => team.close())

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof RequestError) {
      void reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } })
      return
    }
    const status = (error as { statusCode?: number }).statusCode
    if (status === 413 && request.routeOptions.url === '/api/knowledge/documents/:documentId/file') {
      const error = fileTooLarge()
      void reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } })
      return
    }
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
  app.setNotFoundHandler((request, reply) => {
    if (staticHosting?.serve(request, reply)) return
    return reply.code(404).send({
      error: { code: 'NOT_FOUND', message: '找不到这条记录。' },
    })
  })

  registerWikiRoutes(app, {
    db, wiki, autoReview, maintenance: wikiMaintenance, catalog: wikiCatalog, gaps: wikiGaps,
    organizationEnabled: wikiOrganizationEnabled,
    knowledge: localKnowledge, model: models.resolve().client,
    accountId: request => requireAccount(request).user.id,
    reviewers: new Set(options.wikiReviewerIds ?? (process.env.WORKBENCH_WIKI_REVIEWER_IDS ?? '')
      .split(',').map(id => id.trim()).filter(Boolean)),
  })
  app.get('/api/auth/me', accountState)
  if (authenticationRequired) {
    registerSecurityRoutes(app, accounts, requireAccount, () => {
      const active = db.prepare('SELECT 1 FROM workbench_account_sessions WHERE digest=? AND expires_at>?')
      for (const [close, digest] of openStreams) {
        if (digest && !active.get(digest, Date.now())) close()
      }
    })
    function signIn(request: FastifyRequest, reply: FastifyReply, token: string) {
      closeAccountStreams(request.cookies[accountCookie])
      reply.setCookie(accountCookie, token, { ...accountCookieOptions(request), maxAge: accountSessionSeconds })
    }

    app.post('/api/auth/register', async (request, reply) => {
      accounts.limit(`register:${request.ip}`, 6)
      const claimLegacy = optionalBoolean(objectField(request.body, 'claimLegacy'), '旧会话关联') ?? false
      const { user, token } = await accounts.register(
        objectField(request.body, 'username'), objectField(request.body, 'password'), claimLegacy,
        request.cookies[legacyCookie], request.cookies[accountCookie], objectField(request.body, 'invitation'),
      )
      signIn(request, reply, token)
      if (claimLegacy) reply.clearCookie(legacyCookie, accountCookieOptions(request))
      return reply.code(201).send({ authenticationRequired, user, legacyAvailable: false })
    })

    app.post('/api/auth/login', async (request, reply) => {
      accounts.limit(`login:${request.ip}`, 12)
      const { user, token } = await accounts.login(
        objectField(request.body, 'username'), objectField(request.body, 'password'), request.cookies[accountCookie],
      )
      signIn(request, reply, token)
      return { authenticationRequired, user, legacyAvailable: false }
    })

    app.post('/api/auth/logout', (request, reply) => {
      const token = request.cookies[accountCookie]
      accounts.revoke(token)
      closeAccountStreams(token)
      reply.clearCookie(accountCookie, accountCookieOptions(request))
      return accountState(request)
    })
  }

  app.post('/api/workbench/session', (request, reply) => {
    if (authenticationRequired) {
      requireSession(request)
      return { ok: true }
    }
    let token = request.cookies[legacyCookie]
    if (!token || !accounts.legacyOwner(token)) {
      token = randomBytes(32).toString('base64url')
      store.createSession(sessionDigest(token))
    }
    return reply.setCookie(legacyCookie, token, {
      ...accountCookieOptions(request), maxAge: 30 * 24 * 60 * 60,
    }).send({ ok: true })
  })

  registerWorkbenchRoutes(app, {
    owner: requireSession,
    models: () => ({ ...models.describe(), webSearchAvailable: Boolean(options.webSearch) }),
    list: owner => store.listConversations(owner),
    create: (owner, id, temporary) => {
      const conversation = store.createConversation(owner, id, temporary)
      if (!conversation.temporary && !conversation.exchanges.length) memory.enqueueRecent(owner, id)
      return { ...conversation, exchanges: conversation.exchanges.map(exchange => ({
        ...exchange, run: runs.withPendingText(exchange.run),
      })) }
    },
    history: (owner, id) => {
      const conversation = store.conversation(owner, id)
      return { ...conversation, exchanges: conversation.exchanges.map(exchange => ({
        ...exchange, run: runs.visibleRun(exchange.run, owner),
      })) }
    },
    memory,
    jobs: memory,
    upload: (owner, name, bytes) => personalKnowledge.upload(owner, name, bytes),
    removeUpload: (owner, id) => personalKnowledge.remove(owner, id),
  })
  app.delete('/api/conversations/:id', (request) => {
    const owner = requireSession(request)
    const id = routeId(request)
    store.requireConversation(owner, id)
    runs.cancelConversation(id)
    store.deleteConversation(owner, id, () => memory.onConversationDeleted(owner, id))
    return { deleted: true, id }
  })
  app.post('/api/conversations/:id/attachments', { bodyLimit: imageLimit }, (request, reply) => {
    const session = requireSession(request)
    const id = routeId(request)
    const file = validateAttachment(objectField(request.query, 'fileName'), request.body)
    return reply.code(201).send(store.saveAttachment(session, id, file.name, file.mediaType, file.bytes))
  })
  app.get('/api/conversations/:id/attachments/:attachmentId', (request, reply) => {
    const session = requireSession(request)
    const id = routeId(request)
    const attachmentId = uuid(objectField(request.params, 'attachmentId'), '附件编号')
    const file = store.ownedAttachment(session, id, attachmentId)
    return reply.header('X-Content-Type-Options', 'nosniff')
      .type(file.mediaType.startsWith('image/') ? file.mediaType : 'text/plain; charset=utf-8').send(Buffer.from(file.bytes))
  })
  app.post('/api/conversations/:id/messages', (request, reply) => {
    const session = requireSession(request)
    const id = routeId(request)
    const requestId = uuid(objectField(request.body, 'requestId'), '发送编号')
    const rawAttachmentId = objectField(request.body, 'attachmentId')
    const attachmentId = rawAttachmentId === undefined ? undefined : uuid(rawAttachmentId, '附件编号')
    const rawQuestion = objectField(request.body, 'question')
    const question = attachmentId && (rawQuestion === undefined || (typeof rawQuestion === 'string' && rawQuestion.length <= 6_000 && !rawQuestion.trim()))
      ? '' : requiredText(rawQuestion, '问题', 6_000)
    const rawModelId = objectField(request.body, 'modelId')
    const webSearch = optionalBoolean(objectField(request.body, 'webSearch'), '联网搜索标记')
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
    }, attachmentId, webSearch)
    if (start) runs.start(submission.runId)
    return reply.code(202).send(submission)
  })
  app.get('/api/runs/:id', (request) => {
    const owner = requireSession(request)
    return runs.visibleRun(store.ownedRun(owner, routeId(request)), owner)
  })
  app.post('/api/runs/:id/retry', (request, reply) => {
    const { submission, start } = store.retry(requireSession(request), routeId(request), (modelId) => {
      models.resolve(modelId)
    })
    if (start) runs.start(submission.runId)
    return reply.code(202).send(submission)
  })

  app.get('/api/runs/:id/events', (request, reply) => {
    const owner = requireSession(request)
    const run = runs.visibleRun(store.ownedRun(owner, routeId(request)), owner)
    const output = reply.hijack().raw
    output.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    })
    output.flushHeaders()
    function write(type: string, payload: Run | { sequence: number; text: string }): boolean {
      const id = type === 'thinking' ? '' : `id: ${payload.sequence}\n`
      return output.write(`${id}event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`)
    }
    const ready = write('snapshot', run)
    if (run.status !== 'running' || !ready) {
      output.end()
      return
    }

    const token = authenticationRequired ? request.cookies[accountCookie] : undefined
    const keepAlive = setInterval(() => {
      if ((token && !accounts.current(token)) || !output.write(': keep-alive\n\n')) close()
    }, 15_000)
    const unsubscribe = runs.subscribe(run.id, ({ type, payload }) => {
      if (type === 'closed' || (token && !accounts.current(token))) {
        close()
        return
      }
      if (type === 'trace') {
        if (!output.write(`event: trace\ndata: ${JSON.stringify(payload)}\n\n`)) close()
        return
      }
      if (!write(type, payload) || type === 'final' || type === 'failed') close()
    })
    function close() {
      clearInterval(keepAlive)
      unsubscribe()
      openStreams.delete(close)
      if (!output.writableEnded && !output.destroyed) output.end()
    }
    openStreams.set(close, token && sessionDigest(token))
    output.once('close', close)
    output.once('error', close)
  })

  app.get('/api/knowledge/:id/preview', (request) => {
    const session = requireSession(request)
    const documentId = identifier(objectField(request.params, 'id'), '文档编号')
    const version = identifier(objectField(request.query, 'version'), '文档版本')
    const passageId = identifier(objectField(request.query, 'passageId'), '段落编号')
    if (!store.canPreview(session, { documentId, version, passageId })) throw notFound()
    const preview = knowledge.preview(documentId, version, passageId, session)
    if (!preview) throw notFound()
    const binding = preview.visibility === 'personal' || preview.category === 'leader_script'
      ? undefined : canonical.resolveCitation(documentId)
    const canonicalPreview = binding
      ? canonical.resolvePreview(documentId, preview.section, files.meta(binding.canonicalDocumentId, session))
      : undefined
    return {
      ...preview,
      isCurrent: knowledge.isCurrent(documentId, version),
      scope: preview.scope ?? { campus: { kind: 'unknown' }, format: 'unknown' },
      ...(canonicalPreview ? { canonical: canonicalPreview } : {}),
    }
  })

  app.get('/api/knowledge/canonical', (request) => {
    const { ownerId } = requireLeader(request)
    const rawTopic = objectField(request.query, 'topic')
    let topic: KnowledgeTopic | undefined
    if (rawTopic !== undefined && rawTopic !== '' && rawTopic !== 'all') {
      if (!isKnowledgeTopic(rawTopic)) throw badInput('业务板块分类')
      topic = rawTopic
    }
    const documents = canonical.list(topic)
    const teamScripts = personalKnowledge.list(ownerId)
      .filter((doc) => doc.visibility === 'team' && doc.category === 'leader_script')
    const attached = files.metaMap([
      ...documents.map(({ id }) => id),
      ...teamScripts.map(({ id }) => id),
    ], ownerId)
    return {
      topics: canonicalTopicLabels,
      documents: documents.map((doc) => {
        const attachedFile = attached.get(doc.id)
        return { ...doc, downloadable: true as const, ...(attachedFile ? { attachedFile } : {}) }
      }),
      teamScripts: teamScripts.map((doc) => {
        const attachedFile = attached.get(doc.id)
        return { ...doc, ...(doc.status === 'ready' ? { downloadable: true as const } : {}), ...(attachedFile ? { attachedFile } : {}) }
      }),
    }
  })

  app.get('/api/knowledge/canonical/:id', (request) => {
    const { ownerId } = requireLeader(request)
    const id = identifier(objectField(request.params, 'id'), '权威文档编号')
    const detail = canonical.detail(id)
    if (!detail) throw notFound()
    const attachedFile = files.meta(id, ownerId)
    return { ...detail, downloadable: true as const, ...(attachedFile ? { attachedFile } : {}) }
  })

  app.patch('/api/knowledge/canonical/:id', (request) => {
    const { ownerId } = requireLeader(request)
    const id = identifier(objectField(request.params, 'id'), '权威文档编号')
    const body = request.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badInput('权威文档信息')
    const updated = canonical.updateMetadata(id, {
      title: objectField(body, 'title'),
      topic: objectField(body, 'topic'),
      summary: objectField(body, 'summary'),
      sortOrder: objectField(body, 'sortOrder'),
    })
    const attachedFile = files.meta(id, ownerId)
    return { ...updated, downloadable: true as const, ...(attachedFile ? { attachedFile } : {}) }
  })

  app.get('/api/knowledge/documents', (request) => {
    const owner = requireSession(request)
    const view = objectField(request.query, 'view')
    if (view !== undefined && view !== 'personal' && view !== 'all') throw badInput('资料视图')
    const allDocuments = [...personalKnowledge.list(owner), ...(team?.list() ?? [])]
      .sort((left, right) => Number(left.category === 'leader_script') - Number(right.category === 'leader_script'))
    const documents = view === 'personal'
      ? allDocuments.filter((doc) => doc.visibility === 'personal')
      : allDocuments
    const attached = files.metaMap(documents.filter(({ status }) => status === 'ready').map(({ id }) => id), owner)
    return { documents: documents.map((document) => {
      const attachedFile = attached.get(document.id)
      return { ...document, ...(document.status === 'ready' ? { downloadable: true } : {}), ...(attachedFile ? { attachedFile } : {}) }
    }) }
  })
  app.get('/api/knowledge/documents/:id', (request) => {
    const owner = requireSession(request)
    const id = identifier(objectField(request.params, 'id'), '文档编号')
    const requested = objectField(request.query, 'version')
    const document = isLinkedKnowledgeId(id)
      ? team?.detail(id, requested === undefined ? undefined : identifier(requested, '文档版本'))
      : personalKnowledge.detail(owner, id)
    if (!document) throw notFound()
    if (document.status !== 'ready') return document
    const attachedFile = files.meta(id, owner)
    return { ...document, downloadable: true, ...(attachedFile ? { attachedFile } : {}) }
  })
  app.post('/api/knowledge/documents/:id/retry', (request) => personalKnowledge.retry(requireSession(request),
    identifier(objectField(request.params, 'id'), '文档编号')))
  app.get('/api/knowledge/:documentId/download', (request, reply) => {
    const { ownerId, document: { documentId, title } } = fileTarget(request)
    const format = objectField(request.query, 'format')
    if (format !== undefined && format !== 'markdown') throw badInput('下载格式')
    const original = format === 'markdown' ? undefined : files.get(documentId, ownerId)
    if (original) {
      return reply.type(original.mediaType).header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', attachmentDisposition(original.fileName)).send(Buffer.from(original.bytes))
    }
    const markdown = isLinkedKnowledgeId(documentId)
      ? team?.downloadMarkdown(documentId)
      : localKnowledge.downloadMarkdown(documentId, ownerId) ?? canonical.downloadMarkdown(documentId)
    if (markdown === undefined) throw notFound()
    return reply.type('text/markdown; charset=utf-8').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', attachmentDisposition(markdownFileName(title))).send(Buffer.from(markdown, 'utf8'))
  })
  app.post('/api/knowledge/documents/:documentId/file', {
    bodyLimit: knowledgeFileLimit,
    onRequest: async (request) => {
      fileTarget(request, true)
      if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') {
        throw new RequestError(400, 'INVALID_FILE', '请使用 application/octet-stream 上传原件。')
      }
    },
  }, (request) => writeTransaction(db, () => {
    const { document: { documentId, ownerSession } } = fileTarget(request, true)
    return { documentId, attachedFile: files.put(documentId, ownerSession, objectField(request.query, 'fileName'), request.body, objectField(request.query, 'expectedVersion')) }
  }))
  app.delete('/api/knowledge/documents/:documentId/file', (request) => writeTransaction(db, () => {
    const { document: { documentId } } = fileTarget(request, true)
    files.remove(documentId)
    return { removed: true, documentId }
  }))
  app.get('/api/knowledge/search', (request) => {
    const owner = requireSession(request)
    const query = requiredText(objectField(request.query, 'q'), '检索词', 500)
    const scope = objectField(request.query, 'scope')
    if (scope !== undefined && scope !== 'personal' && scope !== 'canonical' && scope !== 'all') {
      throw badInput('检索范围')
    }
    if (scope === 'personal') {
      return { matches: localKnowledge.searchPersonal(query, owner) }
    }
    if (scope === 'canonical') {
      requireLeader(request)
      const canonicalMatches = canonical.search(query).map((match) => ({
        ...match,
        passageId: 'canonical',
      }))
      const scriptMatches = localKnowledge.searchTeamScripts(query)
      return { matches: [...canonicalMatches, ...scriptMatches] }
    }
    return { matches: knowledge.search(query, {}, owner) }
  })

  app.post('/api/knowledge/scripts/extract', async (request, reply) => {
    const actor = requireAccount(request)
    const rawTextInput = requiredText(objectField(request.body, 'rawText'), '原话', 12_000)
    const hint = objectField(request.body, 'scenarioHint')
    const conversation = objectField(request.body, 'conversationId')
    const message = objectField(request.body, 'messageId')
    const segField = objectField(request.body, 'segmentId')
    const segmentId = segField === undefined ? undefined : requiredText(segField, '段落编号', 40)
    if (segmentId && message === undefined) throw badInput('来源消息')
    const source = store.knowledgeSource(actor.ownerId, conversation === undefined ? undefined : uuid(conversation, '来源对话'),
      message === undefined ? undefined : uuid(message, '来源消息'))
    const liveAnswer = source.runId ? runs.visibleRun(store.ownedRun(actor.ownerId, source.runId), actor.ownerId).answer : source.answer
    const authoritativeSegmentText = source.messageId ? assertExtractableSourceAnswer(liveAnswer, segmentId) : undefined
    const rawText = authoritativeSegmentText ?? rawTextInput
    const draft = await scripts.extract(actor, { rawText, conversationId: source.conversationId, messageId: source.messageId,
      ...(hint === undefined ? {} : { scenarioHint: requiredText(hint, '适用场景提示', 600) }) })
    return reply.code(201).send(draft)
  })
  app.get('/api/knowledge/scripts/drafts', (request) => scripts.list(requireAccount(request)))
  app.patch('/api/knowledge/scripts/drafts/:id', (request) => scripts.edit(requireAccount(request), routeId(request), request.body))
  app.delete('/api/knowledge/scripts/drafts/:id', (request) => scripts.discard(requireAccount(request), routeId(request)))
  app.post('/api/knowledge/scripts/drafts/:id/publish', (request) => {
    const actor = requireAccount(request)
    const visibility = objectField(request.body, 'visibility')
    if (visibility !== 'personal' && visibility !== 'team') throw badInput('发布范围')
    return scripts.publish(actor, routeId(request), visibility)
  })
  app.delete('/api/knowledge/scripts/team/:documentId', (request) => scripts.withdraw(requireAccount(request),
    identifier(objectField(request.params, 'documentId'), '文档编号')))

  app.post('/api/messages/:id/feedback', (request) => {
    const { sessionId, ...actor } = feedbackActor(request, true)
    return store.saveFeedback(sessionId, routeId(request), requiredText(objectField(request.body, 'reason'), '反馈内容', 2_000), actor)
  })

  app.get('/api/feedback', (request) => ({ items: store.listFeedback(feedbackActor(request).sessionId) }))
  app.post('/api/feedback', (request, reply) => {
    const actor = feedbackActor(request)
    const rawContent = objectField(request.body, 'content')
    const content = requiredText(typeof rawContent === 'string' ? rawContent.trim() : rawContent, '反馈内容', 2_000)
    const category = objectField(request.body, 'category')
    if (category !== undefined && (typeof category !== 'string' || !Object.hasOwn(feedbackCategoryLabels, category))) {
      throw badInput('反馈分类')
    }
    const conversationId = objectField(request.body, 'conversationId')
    const messageId = objectField(request.body, 'messageId')
    const answerId = objectField(request.body, 'answerId')
    const item = store.createFeedback({
      ...actor, content, category: (category as FeedbackCategory | undefined) ?? 'other',
      ...(conversationId === undefined ? {} : { conversationId: uuid(conversationId, '对话编号') }),
      ...(messageId === undefined ? {} : { messageId: uuid(messageId, '消息编号') }),
      ...(answerId === undefined ? {} : { answerId: uuid(answerId, '答复编号') }),
    })
    return reply.code(201).send({ item })
  })
  app.get('/api/feedback/export', (request, reply) => {
    const { sessionId } = feedbackActor(request)
    const format = objectField(request.query, 'format')
    if (format !== undefined && format !== 'markdown' && format !== 'csv') throw badInput('导出格式')
    const items = store.listFeedback(sessionId)
    const csv = format === 'csv'
    return reply.type(csv ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="trial-feedback.${csv ? 'csv' : 'md'}"`)
      .send(csv ? formatFeedbackCsv(items) : formatFeedbackMarkdown(items, '本人反馈'))
  })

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
