import { isNumberedPolicy, policyMarkerIssue } from './policy-markers.js'
import { getWikiTrace } from './wiki-trace.js'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ModelClient } from './agent/model-client.js'
import { RequestError } from './contracts.js'
import type { KnowledgeStore } from './knowledge.js'
import { scanWiki, suggestWiki, wikiIssues } from './wiki-ingest.js'
import type { WikiCatalogService } from './wiki-catalog-service.js'
import type { CatalogProposalStatus } from './wiki-catalog-store.js'
import type { WikiGapStore } from './wiki-gaps.js'
import type { MaintenanceSnapshot, WikiMaintenanceService } from './wiki-maintenance.js'
import {
  createScenarioDraft,
  isStructuredScenarioId,
  resolveEligibleScenarioSources,
  searchScenarioSources,
  suggestStructuredScenario,
  validateStructuredScenarioPage,
} from './wiki-scenario.js'
import type { WikiPage, WikiStore } from './wiki-store.js'

import type { AutoReview } from './wiki-auto-review.js'

type Options = {
  autoReview?: AutoReview
  db: DatabaseSync
  wiki?: WikiStore
  maintenance?: WikiMaintenanceService
  catalog?: WikiCatalogService
  gaps?: Pick<WikiGapStore, 'list' | 'decide'>
  organizationEnabled?: boolean
  knowledge: KnowledgeStore
  model?: ModelClient
  reviewers: ReadonlySet<string>
  accountId: (request: FastifyRequest) => string
}

function numberField(body: unknown, key: string) {
  const value = (body as Record<string, unknown> | undefined)?.[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RequestError(400, 'INVALID_INPUT', '请提供当前版本号。')
  }
  return value
}

function checkedDraft(wiki: WikiStore, request: FastifyRequest) {
  const id = (request.params as { id: string }).id
  const draft = wiki.drafts().find(item => item.id === id)
  if (!draft || draft.revision !== numberField(request.body, 'revision')) {
    throw new RequestError(409, 'WIKI_CHANGED', '草稿已变化，请刷新后重试。')
  }
  return draft
}

type WikiAccess = {
  model?: ModelClient
  maintenance?: WikiMaintenanceService
  drafts(write: boolean, action: (wiki: WikiStore, knowledge: KnowledgeStore, db: DatabaseSync) => unknown): unknown
  accountId(request: FastifyRequest): string | Promise<string>
  reviewers: ReadonlySet<string>
  dashboard(): unknown
  history(pageId: string): unknown
  withdraw(pageId: string, version: number, actor: string): void | Promise<void>
  retry?: () => Promise<void>
}

export function registerWikiReviewRoutes(app: FastifyInstance, access: WikiAccess | undefined) {
  app.get('/api/wiki/access', async request => ({
    canReview: !!access && access.reviewers.has(await access.accountId(request)),
  }))
  if (!access) return
  const reviewer = async (request: FastifyRequest) => {
    const actor = await access.accountId(request)
    if (!access.reviewers.has(actor)) throw new RequestError(403, 'FORBIDDEN', '仅指定的知识审核员可以操作。')
    return actor
  }
  app.get<{ Params: { id: string } }>('/api/wiki/drafts/:id/sources', async request => {
    await reviewer(request)
    return access.drafts(false, (wiki, knowledge, db) => {
      const draft = wiki.drafts().find(item => item.id === request.params.id)
      if (!draft) throw new RequestError(404, 'NOT_FOUND', '找不到草稿。')
      const structured = isStructuredScenarioId(draft.page.id)
      return { revision: draft.revision, trace: getWikiTrace(db, draft.page), sources: draft.page.sources.map((key, index) => {
        const hit = knowledge.reviewSource(key.documentId, key.version, key.passageId)
        const invalid = !hit || hit.category !== 'policy' || hit.visibility === 'personal'
          || (structured && hit.status !== 'reviewed')
        if (invalid) return { ...key, ordinal: `S${index + 1}`, stale: true }
        return {
          ...key,
          ordinal: `S${index + 1}`,
          status: hit.status,
          title: hit.title,
          section: hit.section,
          ...(hit.scope ? { scope: hit.scope } : {}),
          text: hit.text,
        }
      }) }
    })
  })

  app.patch('/api/wiki/drafts/:id', async request => {
    const actor = await reviewer(request)
    return access.drafts(true, (wiki) => {
      const draft = checkedDraft(wiki, request)
      const input = request.body as Record<string, unknown>
      // Evidence pointers and page identity are server-owned, even for reviewers.
      const { title, body, links, aliases } = input
      if (typeof title !== 'string' || typeof body !== 'string' || !Array.isArray(links) || !Array.isArray(aliases)
        || !links.every(link => typeof link === 'string') || !aliases.every(alias => typeof alias === 'string')) {
        throw new RequestError(400, 'INVALID_INPUT', '请检查标题、正文、别名和链接。')
      }
      return wiki.edit(draft.id, draft.revision, { ...draft.page, title, body, links, aliases }, actor)
    })
  })

  app.post('/api/wiki/drafts/:id/approve', async request => {
    const actor = await reviewer(request)
    return access.drafts(true, (wiki, knowledge) => {
      const draft = checkedDraft(wiki, request)
      const issue = policyMarkerIssue(draft.page)
      if (issue) throw new RequestError(400, 'INVALID_POLICY_MARKER', issue)
      if (isNumberedPolicy(draft.page) && (request.body as Record<string, unknown>).meaningChecked !== true) {
        throw new RequestError(400, 'WIKI_REVIEW_REQUIRED', '请逐条核对金额、时限、适用范围和例外，再确认发布。')
      }
      if (draft.page.kind === 'policy' && draft.page.sources.some(key =>
        knowledge.reviewSource(key.documentId, key.version, key.passageId)?.status !== 'reviewed')) {
        throw new RequestError(409, 'WIKI_UNREVIEWED', '正式制度必须有已审核的原文。')
      }
      wiki.approve(draft.id, draft.revision, actor)
      return { ok: true }
    })
  })

  app.post('/api/wiki/drafts/:id/reject', async request => {
    const actor = await reviewer(request)
    return access.drafts(true, (wiki) => {
      const draft = checkedDraft(wiki, request)
      wiki.reject(draft.id, draft.revision, actor)
      return { ok: true }
    })
  })

  app.get('/api/wiki', async request => {
    await reviewer(request)
    const dashboard = await access.dashboard() as object
    const autoReviewEnabled = Boolean(access.retry)
    return {
      ...dashboard,
      capabilities: { canScan: true, autoReviewEnabled, canRetry: autoReviewEnabled },
    }
  })
  if (access.retry) {
    app.post('/api/wiki/auto-review/retry', async request => {
      await reviewer(request)
      void access.retry!().catch(() => app.log.warn('自动复核未完成'))
      return { ok: true }
    })
  }
  app.get<{ Params: { id: string } }>('/api/wiki/pages/:id/sources', async request => {
    await reviewer(request)
    return access.drafts(false, (wiki, _knowledge, db) => {
      const page = wiki.pages().find(item => item.id === request.params.id)
      if (!page) throw new RequestError(404, 'NOT_FOUND', '找不到已发布的知识页。')
      return { version: page.version, trace: getWikiTrace(db, page) }
    })
  })
  app.get<{ Params: { id: string } }>('/api/wiki/pages/:id/history', async request => {
    await reviewer(request)
    return { versions: await access.history(request.params.id) }
  })
  app.post<{ Params: { id: string } }>('/api/wiki/pages/:id/withdraw', async request => {
    const actor = await reviewer(request)
    await access.withdraw(request.params.id, numberField(request.body, 'version'), actor)
    return { ok: true }
  })

  app.post('/api/wiki/maintenance/scan', async request => {
    await reviewer(request)
    const maintenance = access.maintenance
    if (!maintenance || !maintenance.enabled) {
      throw new RequestError(409, 'WIKI_MAINTENANCE_DISABLED', 'Wiki 自动维护未启用。')
    }
    return maintenance.scan()
  })

  app.post('/api/wiki/scan', async request => {
    const actor = await reviewer(request)
    return access.drafts(true, (wiki, _knowledge, db) => scanWiki(db, wiki, actor))
  })

  app.get('/api/wiki/scenario-sources', async request => {
    await reviewer(request)
    return access.drafts(false, (_wiki, _knowledge, db) => {
      const queryObj = (request.query ?? {}) as Record<string, unknown>
      const rawQ = queryObj.q
      const rawPage = queryObj.page
      const rawPageSize = queryObj.pageSize
      if (rawQ !== undefined && typeof rawQ !== 'string') {
        throw new RequestError(400, 'INVALID_INPUT', '检索关键词必须是文本。')
      }
      const parseOptionalInt = (raw: unknown, label: string): number | undefined => {
        if (raw === undefined || raw === '') return undefined
        if (typeof raw !== 'string' || !/^\d+$/u.test(raw)) {
          throw new RequestError(400, 'INVALID_INPUT', `${label}必须是正整数。`)
        }
        return Number(raw)
      }
      return searchScenarioSources(db, {
        query: rawQ,
        page: parseOptionalInt(rawPage, '页码'),
        pageSize: parseOptionalInt(rawPageSize, '每页数量'),
      })
    })
  })

  app.post('/api/wiki/scenarios', async request => {
    const actor = await reviewer(request)
    return access.drafts(true, async (wiki, _knowledge, db) => {
      return await createScenarioDraft(db, wiki, access.model, request.body, actor)
    })
  })

  app.post('/api/wiki/issues/resolve', async request => {
    const actor = await reviewer(request)
    return access.drafts(true, (wiki) => {
      wiki.resolveIssue(numberField(request.body, 'id'), actor)
      return { ok: true }
    })
  })

  app.post<{ Params: { id: string } }>('/api/wiki/pages/:id/revise', async request => {
    const actor = await reviewer(request)
    return access.drafts(true, (wiki) => {
      const page = wiki.pages().find(item => item.id === request.params.id)
      if (!page || page.stale || page.version !== numberField(request.body, 'version')) {
        throw new RequestError(409, 'WIKI_CHANGED', '页面或来源已变化，请重新扫描。')
      }
      const { version, stale, ...content } = page
      return wiki.propose(content, actor)
    })
  })

  app.post<{ Params: { id: string } }>('/api/wiki/pages/:id/restore', async request => {
    const actor = await reviewer(request)
    return access.drafts(true, (wiki, _knowledge, db) => {
      const version = numberField(request.body, 'version')
      const targetVersion = numberField(request.body, 'targetVersion')
      if (targetVersion === version) {
        throw new RequestError(400, 'INVALID_INPUT', '目标历史版本不能与当前版本相同。')
      }
      const page = wiki.pages().find(item => item.id === request.params.id)
      if (!page || page.version !== version) {
        throw new RequestError(409, 'WIKI_CHANGED', '页面当前版本已变化，请刷新后重试。')
      }
      if (!isStructuredScenarioId(page.id) || page.kind !== 'scenario') {
        throw new RequestError(400, 'WIKI_RESTORE_UNSUPPORTED', '仅支持对已发布的结构化场景页创建历史回退草稿。')
      }
      const target = wiki.history(page.id).find(item => item.version === targetVersion)
      if (!target) {
        throw new RequestError(404, 'NOT_FOUND', '找不到指定的历史版本。')
      }
      if (target.kind !== 'scenario') {
        throw new RequestError(400, 'WIKI_RESTORE_UNSUPPORTED', '目标历史版本不是结构化场景页，不支持创建回退草稿。')
      }
      const content: WikiPage = {
        id: target.id,
        title: target.title,
        kind: target.kind,
        body: target.body,
        aliases: [...target.aliases],
        links: [...target.links],
        sources: target.sources.map(source => ({ ...source })),
      }
      try {
        resolveEligibleScenarioSources(db, content.sources)
        validateStructuredScenarioPage(db, content)
      } catch (error) {
        if (error instanceof RequestError && (error.code === 'WIKI_SOURCE_INVALID' || error.statusCode === 409)) {
          throw new RequestError(409, 'WIKI_SOURCE_INVALID', '目标历史版本引用的原文已失效或变更，无法创建回退草稿。')
        }
        throw new RequestError(
          409,
          'WIKI_SOURCE_INVALID',
          error instanceof Error ? error.message : '目标历史版本证据校验未通过，无法创建回退草稿。',
        )
      }
      return wiki.propose(content, actor)
    })
  })

  app.post('/api/wiki/drafts/:id/suggest', async request => {
    const actor = await reviewer(request)
    return access.drafts(true, async (wiki, knowledge, db) => {
      const draft = checkedDraft(wiki, request)
      const result = isStructuredScenarioId(draft.page.id)
        ? await suggestStructuredScenario(db, draft.page, wiki, access.model)
        : await suggestWiki(draft.page, wiki, knowledge, access.model)
      checkedDraft(wiki, request)
      wiki.recordIssues(result.issues.map(message => ({ pageId: draft.page.id, message })), actor, draft.page.id)
      return result
    })
  })
}

export function registerWikiRoutes(app: FastifyInstance, options: Options) {
  const { wiki, maintenance, catalog, gaps, organizationEnabled, db, accountId, reviewers, knowledge, model } = options
  registerWikiReviewRoutes(app, wiki ? {
    accountId, reviewers, model, maintenance,
    drafts: (_write, action) => action(wiki, knowledge, db),
    history: id => wiki.history(id),
    withdraw: (id, version, actor) => { wiki.withdraw(id, version, actor) },
    retry: options.autoReview ? () => options.autoReview!.run(true) : undefined,
    dashboard() {
      const maintenanceSnapshot: MaintenanceSnapshot = maintenance
        ? maintenance.snapshot()
        : {
            enabled: false,
            running: false,
            activeTaskId: null,
            counts: { pending: 0, running: 0, done: 0, failed: 0, manualRequired: 0 },
            tasks: [],
          }
      return {
        ...(options.autoReview ? { autoReview: options.autoReview.snapshot() } : {}),
        pages: wiki.pages(),
        drafts: wiki.drafts(),
        issues: wikiIssues(db, wiki),
        logs: wiki.logs().slice(0, 50),
        modelAvailable: !!model,
        maintenance: maintenanceSnapshot,
        ...(organizationEnabled ? { organizationEnabled: true as const } : {}),
      }
    },
  } : undefined)
  if (!wiki) return

  function reviewer(request: FastifyRequest) {
    const id = accountId(request)
    if (!reviewers.has(id)) throw new RequestError(403, 'FORBIDDEN', '仅指定的知识审核员可以操作。')
    return id
  }

  if (organizationEnabled && catalog) {
    const validProposalStatuses = new Set<CatalogProposalStatus | 'all'>([
      'pending', 'approved', 'rejected', 'obsolete', 'all',
    ])

    app.get('/api/wiki/catalog', request => {
      reviewer(request)
      const q = (request.query ?? {}) as Record<string, unknown>
      if (q.parentId !== undefined && typeof q.parentId !== 'string') {
        throw new RequestError(400, 'INVALID_INPUT', 'parentId 必须是文本。')
      }
      if (q.cursor !== undefined && typeof q.cursor !== 'string') {
        throw new RequestError(400, 'INVALID_INPUT', 'cursor 必须是文本。')
      }
      let limit: number | undefined
      if (q.limit !== undefined && q.limit !== '') {
        if (typeof q.limit !== 'string' || !/^\d+$/u.test(q.limit)) {
          throw new RequestError(400, 'INVALID_INPUT', 'limit 必须是正整数。')
        }
        limit = Number(q.limit)
      }
      return catalog.store.getCatalogLayer({
        parentId: q.parentId,
        cursor: q.cursor,
        limit,
      })
    })

    app.post('/api/wiki/catalog/scan', (request, reply) => {
      const actor = reviewer(request)
      const result = catalog.enqueueScan(request.body, actor)
      return reply.code(202).send(result)
    })

    app.get('/api/wiki/catalog/jobs', request => {
      reviewer(request)
      return { jobs: catalog.listJobs() }
    })

    app.get<{ Params: { id: string } }>('/api/wiki/catalog/jobs/:id', request => {
      reviewer(request)
      return catalog.getJob(request.params.id)
    })

    app.get('/api/wiki/catalog/proposals', request => {
      reviewer(request)
      const q = (request.query ?? {}) as Record<string, unknown>
      const rawStatus = q.status
      let status: CatalogProposalStatus | 'all' = 'pending'
      if (rawStatus !== undefined && rawStatus !== '') {
        if (typeof rawStatus !== 'string' || !validProposalStatuses.has(rawStatus as CatalogProposalStatus | 'all')) {
          throw new RequestError(400, 'INVALID_INPUT', '建议状态参数无效。')
        }
        status = rawStatus as CatalogProposalStatus | 'all'
      }
      return { items: catalog.store.listProposals(status) }
    })

    app.post<{ Params: { id: string } }>('/api/wiki/catalog/proposals/:id/decision', request => {
      const actor = reviewer(request)
      return catalog.store.decideProposal(request.params.id, request.body, actor)
    })

    app.post('/api/wiki/catalog/links', (request, reply) => {
      const actor = reviewer(request)
      return reply.code(201).send(catalog.store.createReviewerLink(request.body, actor))
    })

    app.post<{ Params: { id: string } }>('/api/wiki/catalog/links/:id/revoke', request => {
      const actor = reviewer(request)
      return catalog.store.revokeLink(request.params.id, request.body, actor)
    })

    app.post<{ Params: { id: string } }>('/api/wiki/catalog/links/:id/restore', request => {
      const actor = reviewer(request)
      return catalog.store.restoreLink(request.params.id, request.body, actor)
    })
  }

  if (organizationEnabled && gaps) {
    app.get('/api/wiki/gaps', request => {
      reviewer(request)
      return { items: gaps.list() }
    })

    app.post<{ Params: { id: string } }>('/api/wiki/gaps/:id/decision', request => {
      reviewer(request)
      return gaps.decide(request.params.id, request.body)
    })
  }
}
