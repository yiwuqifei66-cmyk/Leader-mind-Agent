import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { accountCookie, AccountAuth } from '../src/account-auth.js'
import type { ModelClient, ModelRequest } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { WikiBackgroundSlot } from '../src/wiki-bg-slot.js'
import type {
  CatalogJobView,
  CatalogLayerView,
  CatalogLinkView,
  CatalogProposalDecisionResult,
  CatalogProposalView,
} from '../src/wiki-catalog-store.js'
import { wikiContext } from '../src/wiki-query.js'
import { WikiStore } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const ONLINE_SCOPE = '{"campus":{"kind":"all"},"format":"online"}'
const OFFLINE_SCOPE = '{"campus":{"kind":"all"},"format":"offline"}'

function policyMarkdown(opts: {
  id: string
  version?: string
  title: string
  sections: Array<{ heading: string; text: string }>
  status?: 'reviewed' | 'sample'
  scope?: string
  source?: string
}) {
  return [
    '---',
    `id: ${opts.id}`,
    `version: ${opts.version ?? '1'}`,
    `title: ${opts.title}`,
    `source: ${opts.source ?? 'W3 合成夹具'}`,
    `status: ${opts.status ?? 'reviewed'}`,
    ...(opts.scope ? [`scope: ${opts.scope}`] : []),
    '---',
    '',
    ...opts.sections.flatMap(sec => [`## ${sec.heading}`, sec.text, '']),
  ].join('\n')
}

async function waitForJob(
  api: (path: string, payload?: object, method?: 'GET' | 'POST' | 'PATCH') => Promise<{ statusCode: number; body: string; json: <T>() => T }>,
  jobId: string,
  timeoutMs = 5_000,
): Promise<CatalogJobView> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const res = await api(`/catalog/jobs/${jobId}`)
    assert.equal(res.statusCode, 200, res.body)
    const job = res.json<CatalogJobView>()
    if (job.status === 'done' || job.status === 'failed') return job
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for catalog job ${jobId}`)
}

async function setup(
  t: TestContext,
  opts: {
    model?: ModelClient
    wikiEnabled?: boolean
    wikiOrganizationEnabled?: boolean
    wikiMaintenanceEnabled?: boolean
    modelTimeoutMs?: number
    maxChangesPerBatch?: number
    maxPassagesPerGroup?: number
    maxModelCallsPerRun?: number
    maxTransientRetries?: number
    maxSummaryNodesPerBatch?: number
    db?: ReturnType<typeof openDatabase>
    closeDb?: boolean
  } = {},
) {
  const db = opts.db ?? openDatabase(':memory:')
  new WorkbenchStore(db)
  const accounts = new AccountAuth(db, '', 'leader')
  async function ensureUser(name: string) {
    try {
      const { user, token } = await accounts.register(name, 'synthetic-test-only', false, undefined, undefined)
      return { cookie: `${accountCookie}=${token}`, 'x-workbench-account': user.id }
    } catch {
      const { user, token } = await accounts.login(name, 'synthetic-test-only', undefined)
      return { cookie: `${accountCookie}=${token}`, 'x-workbench-account': user.id }
    }
  }
  const reviewer = await ensureUser('w3-reviewer')
  const reviewer2 = await ensureUser('w3-reviewer-2')
  const teacher = await ensureUser('w3-teacher')

  const app = createApp({
    db,
    model: opts.model,
    accountLogin: true,
    defaultRole: 'leader',
    chunkDelay: 0,
    wikiEnabled: opts.wikiEnabled ?? true,
    wikiMaintenanceEnabled: opts.wikiMaintenanceEnabled ?? false,
    wikiMaintenanceOptions: { pollIntervalMs: 0, eventPollIntervalMs: 0, modelTimeoutMs: 5_000 },
    wikiOrganizationEnabled: opts.wikiOrganizationEnabled ?? true,
    wikiCatalogOptions: {
      weeklyIntervalMs: 0,
      autoIncrementalEnabled: false,
      ...(opts.modelTimeoutMs !== undefined ? { modelTimeoutMs: opts.modelTimeoutMs } : {}),
      ...(opts.maxChangesPerBatch !== undefined ? { maxChangesPerBatch: opts.maxChangesPerBatch } : {}),
      ...(opts.maxPassagesPerGroup !== undefined ? { maxPassagesPerGroup: opts.maxPassagesPerGroup } : {}),
      ...(opts.maxModelCallsPerRun !== undefined ? { maxModelCallsPerRun: opts.maxModelCallsPerRun } : {}),
      ...(opts.maxTransientRetries !== undefined ? { maxTransientRetries: opts.maxTransientRetries } : {}),
      ...(opts.maxSummaryNodesPerBatch !== undefined ? { maxSummaryNodesPerBatch: opts.maxSummaryNodesPerBatch } : {}),
    },
    wikiReviewerIds: [reviewer['x-workbench-account'], reviewer2['x-workbench-account']],
    memoryExtractor: async () => [],
  })
  t.after(async () => {
    await app.close()
    if (opts.closeDb ?? true) db.close()
  })

  const knowledge = new KnowledgeStore(db)
  const wiki = new WikiStore(db)

  function api(
    path: string,
    payload?: object,
    method: 'GET' | 'POST' | 'PATCH' = payload ? 'POST' : 'GET',
    headers = reviewer,
  ) {
    return app.inject({ method, url: '/api/wiki' + path, headers, payload })
  }

  return { db, app, knowledge, wiki, reviewer, reviewer2, teacher, api }
}

function createOralEvalModel(): ModelClient {
  return {
    async generate(request: ModelRequest) {
      const input = JSON.parse(request.input) as {
        task?: string
        passages?: Array<{ candidateId: string; documentId: string; title: string; text: string }>
      }
      if (input.task === 'catalog_incremental_classify') {
        const passages = input.passages ?? []
        const ops = passages.filter(p => p.title.includes('操作规范'))
        const parent = passages.filter(p => p.title.includes('家长沟通'))
        const entries = []
        if (ops.length) {
          entries.push({
            purpose: '操作规范',
            pageTitle: '口语测评操作规范',
            action: 'create_draft',
            existingPageId: null,
            candidateIds: ops.map(p => p.candidateId),
            summary: '规范线上班口语测评预约与执行步骤。',
            quotes: [{ candidateId: ops[0]!.candidateId, statement: '线上班每学期安排2次口语测评', quote: '每学期安排 2 次口语测评' }],
          })
        }
        if (parent.length) {
          entries.push({
            purpose: '家长沟通',
            pageTitle: '口语测评家长沟通说明',
            action: 'create_draft',
            existingPageId: null,
            candidateIds: parent.map(p => p.candidateId),
            summary: '面向家长的口语测评安排与反馈说明。',
            quotes: [{ candidateId: parent[0]!.candidateId, statement: '测评后24小时内向家长反馈结果', quote: '测评结束后 24 小时内向家长反馈结果' }],
          })
        }
        if (!entries.length && passages.length) {
          entries.push({
            purpose: '通用规范',
            pageTitle: passages[0]!.title,
            action: 'create_draft',
            existingPageId: null,
            candidateIds: passages.map(p => p.candidateId),
            summary: `${passages[0]!.title}摘要`,
          })
        }
        return {
          topicTitle: '口语测评',
          parentNodeId: null,
          departmentTag: '教务',
          topicSummary: '涵盖线上班口语测评操作规范与家长沟通说明。',
          entries,
          relations: [],
        }
      }
      return { navigationLinks: [], strategicLinks: [], mergeSuggestions: [], summaryUpdates: [] }
    },
  }
}

test('AC-01: default-off switch hides catalog; empty catalog suggests Oral Eval split by purpose into W1 drafts without auto-publish', async t => {
  // 1. Default-off flag
  const offCtx = await setup(t, { wikiOrganizationEnabled: false, model: createOralEvalModel() })
  const offWiki = await offCtx.api('')
  assert.equal(offWiki.statusCode, 200)
  assert.equal((offWiki.json<Record<string, unknown>>()).organizationEnabled, undefined)
  const offScan = await offCtx.api('/catalog/scan', {})
  assert.equal(offScan.statusCode, 404)

  // 2. Enabled empty catalog -> 2 reviewed same-scope shared docs
  const ctx = await setup(t, { wikiOrganizationEnabled: true, model: createOralEvalModel() })
  const wikiRes = await ctx.api('')
  assert.equal(wikiRes.statusCode, 200)
  assert.equal(wikiRes.json<{ organizationEnabled?: boolean }>().organizationEnabled, true)

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-oral-ops',
    title: '口语测评操作规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '执行要求', text: '线上班每学期安排 2 次口语测评，教师须提前 48 小时预约。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-oral-parent',
    title: '口语测评家长沟通说明',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '沟通口径', text: '测评结束后 24 小时内向家长反馈结果与阶段性学习建议。' }],
  }))

  const scanRes = await ctx.api('/catalog/scan', {})
  assert.equal(scanRes.statusCode, 202, scanRes.body)
  const { jobId } = scanRes.json<{ jobId: string }>()
  const job = await waitForJob(ctx.api, jobId)
  assert.equal(job.status, 'done', job.reason ?? '')
  assert.equal(job.counts.proposalsCreated, 1)

  const propRes = await ctx.api('/catalog/proposals')
  assert.equal(propRes.statusCode, 200)
  const { items } = propRes.json<{ items: CatalogProposalView[] }>()
  assert.equal(items.length, 1)
  const proposal = items[0]!
  assert.equal(proposal.kind, 'create_topic')
  assert.equal(proposal.title, '口语测评')
  assert.equal(proposal.payload.entries?.length, 2)

  // Approve with reviewer edit -> creates topic + 2 W1 pending drafts (NOT auto-published)
  const decRes = await ctx.api(`/catalog/proposals/${proposal.id}/decision`, {
    revision: proposal.revision,
    action: 'approve',
    title: '口语测评（审核确认）',
  })
  assert.equal(decRes.statusCode, 200, decRes.body)
  const decided = decRes.json<CatalogProposalDecisionResult>()
  assert.equal(decided.status, 'approved')
  assert.ok(decided.nodeId)
  assert.equal(decided.draftIds?.length, 2)

  // Verify W1 drafts exist and NOTHING was auto-published
  assert.equal(ctx.wiki.drafts().length, 2)
  assert.equal(ctx.wiki.pages().length, 0)

  // Verify catalog layer shows approved topic
  const catRes = await ctx.api('/catalog')
  assert.equal(catRes.statusCode, 200)
  const layer = catRes.json<CatalogLayerView>()
  assert.equal(layer.children.length, 1)
  assert.equal(layer.children[0]!.title, '口语测评（审核确认）')
})

test('AC-02: cross-document categorization updates only affected node & ancestors; unrelated topic revision & summary unchanged; cursor pagination works', async t => {
  const ctx = await setup(t, { model: createOralEvalModel() })
  const now = new Date().toISOString()

  // Seed a parent directory, an unrelated topic, and two extra nodes for pagination
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_nodes (id, parent_id, kind, title, summary, revision, status, created_by, updated_by, created_at, updated_at)
    VALUES
      ('cat-dir-edu', NULL, 'directory', '教务部目录', '教务初始摘要', 1, 'active', 'seed', 'seed', ?, ?),
      ('cat-topic-unrelated', NULL, 'topic', '无关主题-考勤', '考勤制度原摘要', 1, 'active', 'seed', 'seed', ?, ?),
      ('cat-topic-oral', 'cat-dir-edu', 'topic', '口语测评', '口语初始摘要', 1, 'active', 'seed', 'seed', ?, ?)
  `).run(now, now, now, now, now, now)

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-ac02-ops',
    title: '口语测评操作规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '操作', text: '线上班每学期安排 2 次口语测评，教师须提前预约。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-ac02-parent',
    title: '口语测评家长沟通说明',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '沟通', text: '测评结束后 24 小时内向家长反馈结果。' }],
  }))

  // Create attach proposals targeting cat-topic-oral
  const p1 = ctx.app.inject({
    method: 'POST',
    url: '/api/wiki/catalog/scan',
    headers: ctx.reviewer,
    payload: {},
  })
  const scan1 = await p1
  assert.equal(scan1.statusCode, 202)
  await waitForJob(ctx.api, scan1.json<{ jobId: string }>().jobId)

  // Also test cursor pagination at root (limit=1)
  const page1Res = await ctx.api('/catalog?limit=1')
  assert.equal(page1Res.statusCode, 200)
  const page1 = page1Res.json<CatalogLayerView>()
  assert.equal(page1.children.length, 1)
  assert.ok(page1.nextCursor)
  const page2Res = await ctx.api(`/catalog?limit=1&cursor=${encodeURIComponent(page1.nextCursor!)}`)
  assert.equal(page2Res.statusCode, 200)
  const page2 = page2Res.json<CatalogLayerView>()
  assert.equal(page2.children.length, 1)
  assert.notEqual(page1.children[0]!.id, page2.children[0]!.id)

  // Approve a proposal targeting cat-topic-oral (by editing parentId/targetNodeId or creating direct update_summary)
  const propId = randomUUID()
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_proposals (id, kind, status, revision, dedup_key, node_id, title, purpose, scope_json, summary, reason, payload_json, created_at, updated_at)
    VALUES (?, 'attach_member', 'pending', 1, ?, 'cat-topic-oral', '口语测评操作规范', '操作规范', ?, '已挂接口语测评操作规范', '归类', ?, ?, ?)
  `).run(
    propId,
    'dedup-ac02',
    ONLINE_SCOPE,
    JSON.stringify({
      targetNodeId: 'cat-topic-oral',
      sources: [{ documentId: 'w3-ac02-ops', version: '1', passageId: 'p1' }],
    }),
    now,
    now,
  )

  const decRes = await ctx.api(`/catalog/proposals/${propId}/decision`, { revision: 1, action: 'approve' })
  assert.equal(decRes.statusCode, 200, decRes.body)

  // Affected topic and its ancestor directory updated; unrelated topic untouched!
  const affectedTopic = (await ctx.api('/catalog?parentId=cat-topic-oral')).json<CatalogLayerView>()
  assert.equal(affectedTopic.revision, 2)
  assert.equal(affectedTopic.summary, '已挂接口语测评操作规范')
  const affectedAncestor = (await ctx.api('/catalog?parentId=cat-dir-edu')).json<CatalogLayerView>()
  assert.equal(affectedAncestor.revision, 2)
  assert.ok(affectedAncestor.summary.includes('口语测评'))

  const unrelated = (await ctx.api('/catalog?parentId=cat-topic-unrelated')).json<CatalogLayerView>()
  assert.equal(unrelated.revision, 1)
  assert.equal(unrelated.summary, '考勤制度原摘要')
})

test('AC-03 & AC-04: repeated scan deduplicates without moving W2 cursor; empty candidates stay empty; concurrent approval returns 409', async t => {
  const ctx = await setup(t, { wikiMaintenanceEnabled: true, model: createOralEvalModel() })

  // Record W2 cursor before W3 scan
  const w2Before = ctx.db.prepare(`SELECT value FROM wiki_maintenance_meta WHERE key = 'last_event_id'`).get() as { value: string } | undefined

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-ac03-doc',
    title: '口语测评操作规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '执行', text: '线上班每学期安排 2 次口语测评。' }],
  }))

  const first = await ctx.api('/catalog/scan', {})
  assert.equal(first.statusCode, 202)
  const firstBody = first.json<{ jobId: string; deduplicated: boolean }>()
  assert.equal(firstBody.deduplicated, false)
  const firstJob = await waitForJob(ctx.api, firstBody.jobId)
  assert.equal(firstJob.status, 'done')

  // Second scan on same batch -> deduplicated!
  const second = await ctx.api('/catalog/scan', {})
  assert.equal(second.statusCode, 202)
  const secondBody = second.json<{ jobId: string; deduplicated: boolean }>()
  assert.equal(secondBody.deduplicated, true)
  assert.equal(secondBody.jobId, firstBody.jobId)

  // W2 cursor untouched!
  const w2After = ctx.db.prepare(`SELECT value FROM wiki_maintenance_meta WHERE key = 'last_event_id'`).get() as { value: string } | undefined
  assert.equal(w2After?.value, w2Before?.value)

  // AC-04: Concurrent approval with same revision
  const props = (await ctx.api('/catalog/proposals')).json<{ items: CatalogProposalView[] }>().items
  assert.equal(props.length, 1)
  const prop = props[0]!

  const winner = await ctx.api(`/catalog/proposals/${prop.id}/decision`, { revision: prop.revision, action: 'approve' }, 'POST', ctx.reviewer)
  assert.equal(winner.statusCode, 200)

  const loser = await ctx.api(`/catalog/proposals/${prop.id}/decision`, { revision: prop.revision, action: 'reject' }, 'POST', ctx.reviewer2)
  assert.equal(loser.statusCode, 409)
  assert.ok(loser.body.includes('刷新'))

  // Empty candidate batch (sample doc only) -> completes cleanly, proposals stay empty
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-ac03-sample',
    title: '待核样例文档',
    status: 'sample',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '草稿', text: '这是一条待核样例，不应进入编目候选。' }],
  }))
  const third = await ctx.api('/catalog/scan', {})
  assert.equal(third.statusCode, 202)
  const thirdJob = await waitForJob(ctx.api, third.json<{ jobId: string }>().jobId)
  assert.equal(thirdJob.status, 'done')
  assert.equal(thirdJob.counts.proposalsCreated, 0)
  assert.equal((await ctx.api('/catalog/proposals')).json<{ items: CatalogProposalView[] }>().items.length, 0)
})

test('AC-05: same-scope navigation revoke, stale revision 409, cycle rejection, and reversible restore', async t => {
  const ctx = await setup(t, { model: createOralEvalModel() })
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-ac05-a',
    title: '教务制度A',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '规定', text: '线上班开课前须完成排课确认。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-ac05-b',
    title: '教务制度B',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '规定', text: '线上班开课后须记录首次出勤情况。' }],
  }))

  const draftA = ctx.wiki.propose({
    id: 'page-ac05-a', title: '开课排课说明', kind: 'policy', body: '线上班开课前须完成排课确认。',
    aliases: [], links: [], sources: [{ documentId: 'w3-ac05-a', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(draftA.id, draftA.revision, 'reviewer')
  const draftB = ctx.wiki.propose({
    id: 'page-ac05-b', title: '首次出勤说明', kind: 'policy', body: '线上班开课后须记录首次出勤情况。',
    aliases: [], links: [], sources: [{ documentId: 'w3-ac05-b', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(draftB.id, draftB.revision, 'reviewer')

  // Create reviewer navigation A -> B
  const linkRes = await ctx.api('/catalog/links', {
    sourceKind: 'page', sourceId: 'page-ac05-a',
    targetKind: 'page', targetId: 'page-ac05-b',
    relationType: 'navigation', reason: '同范围低风险导航',
  })
  assert.equal(linkRes.statusCode, 201, linkRes.body)
  const link = linkRes.json<CatalogLinkView>()
  assert.equal(link.revision, 1)

  // Cycle B -> A must be rejected with 400!
  const cycleRes = await ctx.api('/catalog/links', {
    sourceKind: 'page', sourceId: 'page-ac05-b',
    targetKind: 'page', targetId: 'page-ac05-a',
    relationType: 'navigation', reason: '形成环路',
  })
  assert.equal(cycleRes.statusCode, 400)
  assert.ok(cycleRes.body.includes('循环'))

  // Revoke A -> B with valid revision
  const revokeRes = await ctx.api(`/catalog/links/${link.id}/revoke`, { revision: link.revision })
  assert.equal(revokeRes.statusCode, 200)
  const revoked = revokeRes.json<{ status: string; suppressed: boolean; revision: number }>()
  assert.equal(revoked.status, 'revoked')
  assert.equal(revoked.suppressed, true)

  // Hidden from catalog view
  const layer = (await ctx.api('/catalog')).json<CatalogLayerView>()
  assert.equal(layer.links.length, 0)

  // Stale revision revoke -> 409
  const staleRevoke = await ctx.api(`/catalog/links/${link.id}/revoke`, { revision: 1 })
  assert.equal(staleRevoke.statusCode, 409)

  // Reversible suppressed navigation -> reviewer explicitly restores with current revision
  const restoreRes = await ctx.api(`/catalog/links/${link.id}/restore`, { revision: revoked.revision })
  assert.equal(restoreRes.statusCode, 200, restoreRes.body)
  const layerAfterRestore = (await ctx.api('/catalog')).json<CatalogLayerView>()
  assert.equal(layerAfterRestore.links.length, 1)
})

test('AC-06: 2nd synthetic department (reimbursement) auto-nav isolated from W1 wiki_links, suppressed after revoke, strategic basis requires review', async t => {
  const financeModel: ModelClient = {
    async generate(request: ModelRequest) {
      const input = JSON.parse(request.input) as { task?: string; pages?: Array<{ pageId: string; title: string }> }
      if (input.task === 'catalog_weekly_summary_organize') {
        const flow = input.pages?.find(p => p.title.includes('报销流程'))
        const list = input.pages?.find(p => p.title.includes('材料清单'))
        return {
          navigationLinks: flow && list
            ? [{ sourceKind: 'page', sourceId: flow.pageId, targetKind: 'page', targetId: list.pageId, reason: '报销流程与材料清单互为导航' }]
            : [],
          strategicLinks: flow && list
            ? [{ sourceKind: 'page', sourceId: list.pageId, targetKind: 'page', targetId: flow.pageId, relationType: 'basis', reason: '材料清单以报销流程制度为依据' }]
            : [],
          mergeSuggestions: [],
          summaryUpdates: [],
        }
      }
      return { navigationLinks: [], strategicLinks: [], mergeSuggestions: [], summaryUpdates: [] }
    },
  }

  const ctx = await setup(t, { model: financeModel })
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-fin-flow',
    title: '财务报销流程',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '流程', text: '员工提交报销单后须经直属主管与财务复核。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-fin-list',
    title: '财务报销材料清单',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '材料', text: '报销须附电子发票、审批截图与费用明细表。' }],
  }))

  const d1 = ctx.wiki.propose({
    id: 'page-fin-flow', title: '财务报销流程', kind: 'workflow', body: '员工提交报销单后须经直属主管与财务复核。',
    aliases: ['报销流程'], links: [], sources: [{ documentId: 'w3-fin-flow', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(d1.id, d1.revision, 'reviewer')
  const d2 = ctx.wiki.propose({
    id: 'page-fin-list', title: '财务报销材料清单', kind: 'policy', body: '报销须附电子发票、审批截图与费用明细表。',
    aliases: ['报销材料清单'], links: [], sources: [{ documentId: 'w3-fin-list', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(d2.id, d2.revision, 'reviewer')

  const scan = await ctx.api('/catalog/scan', { mode: 'weekly_summary' })
  assert.equal(scan.statusCode, 202)
  const job = await waitForJob(ctx.api, scan.json<{ jobId: string }>().jobId)
  assert.equal(job.status, 'done')
  assert.equal(job.counts.linksCreated, 1)
  assert.equal(job.counts.proposalsCreated, 1)

  // Auto-navigation exists in wiki_catalog_links, NOT in W1 wiki_links!
  const layer = (await ctx.api('/catalog')).json<CatalogLayerView>()
  assert.equal(layer.links.length, 1)
  assert.equal(layer.links[0]!.relationType, 'navigation')
  assert.equal(layer.links[0]!.origin, 'auto')
  assert.deepEqual(ctx.wiki.current('page-fin-flow')?.links, [])

  // QA retrieval (wikiContext) must NOT follow wiki_catalog_links!
  const qaCtx = wikiContext(ctx.wiki, ctx.knowledge, {
    topicQuestion: '财务报销流程',
    campus: { kind: 'all' },
    format: 'online',
  } as Parameters<typeof wikiContext>[2])
  assert.equal(qaCtx.guides.length, 1)
  assert.equal(qaCtx.guides[0]!.id, 'page-fin-flow')

  // Strategic 'basis' relation stayed pending until reviewer approves
  const props = (await ctx.api('/catalog/proposals')).json<{ items: CatalogProposalView[] }>().items
  assert.equal(props.length, 1)
  assert.equal(props[0]!.kind, 'link_relation')
  assert.equal(props[0]!.payload.relationType, 'basis')

  // Revoke auto-nav -> suppressed, re-running weekly scan does NOT recreate it!
  const navLink = layer.links[0]!
  const rev = await ctx.api(`/catalog/links/${navLink.id}/revoke`, { revision: navLink.revision })
  assert.equal(rev.statusCode, 200)
  const scan2 = await ctx.api('/catalog/scan', { mode: 'weekly_summary' })
  const job2 = await waitForJob(ctx.api, scan2.json<{ jobId: string }>().jobId)
  assert.equal(job2.counts.linksCreated, 0)
  assert.equal((await ctx.api('/catalog')).json<CatalogLayerView>().links.length, 0)
})

test('AC-07 & AC-08: distinct purposes kept separate; merge creates meaningful evidence-based W1 draft preserving originals; weekly scan is strictly summary-only', async t => {
  const seenModelInputs: string[] = []
  const weeklyModel: ModelClient = {
    async generate(request: ModelRequest) {
      seenModelInputs.push(request.input)
      const input = JSON.parse(request.input) as { task?: string; pages?: Array<{ pageId: string; title: string }> }
      if (input.task === 'catalog_weekly_summary_organize') {
        const dup1 = input.pages?.find(p => p.pageId === 'page-dup-1')
        const dup2 = input.pages?.find(p => p.pageId === 'page-dup-2')
        const diff1 = input.pages?.find(p => p.pageId === 'page-diff-ops')
        const diff2 = input.pages?.find(p => p.pageId === 'page-diff-comm')
        return {
          navigationLinks: [],
          strategicLinks: [],
          mergeSuggestions: [
            ...(dup1 && dup2 ? [{ sourcePageId: dup1.pageId, targetPageId: dup2.pageId, mergedTitle: '退费申请合并说明', reason: '标题和摘要高度相似且用途重复' }] : []),
            ...(diff1 && diff2 ? [{ sourcePageId: diff1.pageId, targetPageId: diff2.pageId, mergedTitle: '不应合并', reason: '测试拦截不同用途' }] : []),
          ],
          summaryUpdates: [],
        }
      }
      return { navigationLinks: [], strategicLinks: [], mergeSuggestions: [], summaryUpdates: [] }
    },
  }

  const ctx = await setup(t, { model: weeklyModel })
  const secretUnflaggedSentence = 'SECRET_UNFLAGGED_BODY_SENTENCE_NEVER_IN_SUMMARY'

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-dup-doc1', title: '退费申请规则一', scope: ONLINE_SCOPE,
    sections: [{ heading: '规则', text: `线上班开课前 7 天可申请全额退费。${secretUnflaggedSentence}` }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-dup-doc2', title: '退费申请规则二', scope: ONLINE_SCOPE,
    sections: [{ heading: '规则', text: '退费申请须在工作台提交审批并在 5 个工作日内原路退回。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-diff-doc1', title: '试听操作指南', scope: ONLINE_SCOPE,
    sections: [{ heading: '操作', text: '教师须提前 10 分钟进入试听教室调试设备。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-diff-doc2', title: '试听家长沟通话术', scope: ONLINE_SCOPE,
    sections: [{ heading: '沟通', text: '试听结束后主动向家长了解学员兴趣反馈。' }],
  }))

  const pDup1 = ctx.wiki.propose({
    id: 'page-dup-1', title: '线上退费申请说明', kind: 'policy', body: '线上班开课前 7 天可申请全额退费。',
    aliases: ['退费说明'], links: ['page-diff-ops'], sources: [{ documentId: 'w3-dup-doc1', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(pDup1.id, pDup1.revision, 'reviewer')
  const pDup2 = ctx.wiki.propose({
    id: 'page-dup-2', title: '线上退费申请指引', kind: 'policy', body: '退费申请须在工作台提交审批并在 5 个工作日内原路退回。',
    aliases: ['退费指引'], links: ['page-diff-comm'], sources: [{ documentId: 'w3-dup-doc2', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(pDup2.id, pDup2.revision, 'reviewer')
  const pDiff1 = ctx.wiki.propose({
    id: 'page-diff-ops', title: '试听操作指南', kind: 'workflow', body: '教师须提前 10 分钟进入试听教室调试设备。',
    aliases: [], links: [], sources: [{ documentId: 'w3-diff-doc1', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(pDiff1.id, pDiff1.revision, 'reviewer')
  const pDiff2 = ctx.wiki.propose({
    id: 'page-diff-comm', title: '试听家长沟通', kind: 'strategy', body: '试听结束后主动向家长了解学员兴趣反馈。',
    aliases: [], links: [], sources: [{ documentId: 'w3-diff-doc2', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(pDiff2.id, pDiff2.revision, 'reviewer')

  // Attach distinct purposes to pDiff1 and pDiff2 in catalog members
  const now = new Date().toISOString()
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_nodes (id, parent_id, kind, title, scope_json, summary, revision, status, created_by, updated_by, created_at, updated_at)
    VALUES ('cat-topic-trial', NULL, 'topic', '试听课', ?, '试听课目录摘要', 1, 'active', 'seed', 'seed', ?, ?)
  `).run(ONLINE_SCOPE, now, now)
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_members (id, node_id, member_kind, page_id, purpose, scope_json, status, created_by, created_at, updated_at)
    VALUES
      ('m-diff-1', 'cat-topic-trial', 'wiki_page', 'page-diff-ops', '内部操作', ?, 'active', 'seed', ?, ?),
      ('m-diff-2', 'cat-topic-trial', 'wiki_page', 'page-diff-comm', '家长沟通', ?, 'active', 'seed', ?, ?)
  `).run(ONLINE_SCOPE, now, now, ONLINE_SCOPE, now, now)

  const scan = await ctx.api('/catalog/scan', { mode: 'weekly_summary' })
  assert.equal(scan.statusCode, 202)
  const job = await waitForJob(ctx.api, scan.json<{ jobId: string }>().jobId)
  assert.equal(job.status, 'done')

  // AC-08: Unflagged body sentence must NEVER appear in weekly summary-only model input!
  assert.ok(seenModelInputs.length >= 1)
  for (const inp of seenModelInputs) {
    assert.equal(inp.includes(secretUnflaggedSentence), false)
  }

  // AC-07: Distinct-purpose pair was blocked; only the duplicate pair got a merge_pages proposal!
  const props = (await ctx.api('/catalog/proposals')).json<{ items: CatalogProposalView[] }>().items
  assert.equal(props.length, 1)
  assert.equal(props[0]!.kind, 'merge_pages')

  const decRes = await ctx.api(`/catalog/proposals/${props[0]!.id}/decision`, {
    revision: props[0]!.revision,
    action: 'approve',
  })
  assert.equal(decRes.statusCode, 200, decRes.body)
  const decided = decRes.json<CatalogProposalDecisionResult>()
  assert.ok(decided.draftId)

  // Verify merged target draft is meaningful & evidence-based, and BOTH original pages & links remain published!
  const mergedDraft = ctx.wiki.drafts().find(d => d.id === decided.draftId)
  assert.ok(mergedDraft)
  assert.equal(mergedDraft.page.sources.length, 2)
  assert.ok(mergedDraft.page.body.includes('摘句：'))
  assert.ok(mergedDraft.page.links.includes('page-diff-ops'))
  assert.ok(mergedDraft.page.links.includes('page-diff-comm'))
  assert.ok(ctx.wiki.current('page-dup-1'))
  assert.ok(ctx.wiki.current('page-dup-2'))
  assert.deepEqual(ctx.wiki.current('page-dup-1')?.links, ['page-diff-ops'])
  assert.deepEqual(ctx.wiki.current('page-dup-2')?.links, ['page-diff-comm'])
})

test('AC-11: bounded batch (<=10 changes, <=6 passages/group), 5000 synthetic nodes cap, transient retry, chat priority, shared slot & SQLite recovery', async t => {
  let maxPassagesSeen = 0
  let transientFailuresLeft = 1
  let totalModelCalls = 0

  const boundedModel: ModelClient = {
    async generate(request: ModelRequest) {
      totalModelCalls += 1
      const input = JSON.parse(request.input) as {
        task?: string
        passages?: Array<{ candidateId: string; title: string }>
        nodes?: Array<{ nodeId: string }>
      }
      if (transientFailuresLeft > 0) {
        transientFailuresLeft -= 1
        throw new Error('temporary network glitch')
      }
      if (input.task === 'catalog_incremental_classify') {
        const passages = input.passages ?? []
        if (passages.length > maxPassagesSeen) maxPassagesSeen = passages.length
        return {
          topicTitle: passages[0]?.title ?? '批量主题',
          parentNodeId: null,
          departmentTag: '教务',
          topicSummary: '批量整理摘要',
          entries: [{
            purpose: '操作规范',
            pageTitle: passages[0]?.title ?? '批量页面',
            action: 'create_draft',
            existingPageId: null,
            candidateIds: [passages[0]!.candidateId],
            summary: '摘要',
          }],
          relations: [],
        }
      }
      // Weekly summary bounded check
      assert.ok((input.nodes?.length ?? 0) <= 20, `Expected <=20 nodes per batch, got ${input.nodes?.length}`)
      return { navigationLinks: [], strategicLinks: [], mergeSuggestions: [], summaryUpdates: [] }
    },
  }

  const ctx = await setup(t, {
    model: boundedModel,
    maxChangesPerBatch: 10,
    maxPassagesPerGroup: 6,
    maxModelCallsPerRun: 10,
    maxTransientRetries: 1,
    maxSummaryNodesPerBatch: 20,
  })

  // 1. Import 12 changed docs, including one with 8 passages
  const eightSections = Array.from({ length: 8 }, (_, idx) => ({
    heading: `条款${idx + 1}`,
    text: `线上班第 ${idx + 1} 条具体教务执行规范说明内容。`,
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-many-passages',
    title: '超长制度文档',
    scope: ONLINE_SCOPE,
    sections: eightSections,
  }))
  for (let i = 1; i <= 11; i += 1) {
    ctx.knowledge.importMarkdown(policyMarkdown({
      id: `w3-batch-doc-${String(i).padStart(2, '0')}`,
      title: `独立制度${i}`,
      scope: ONLINE_SCOPE,
      sections: [{ heading: '细则', text: `第 ${i} 份独立共享制度的正文内容说明。` }],
    }))
  }

  // 2. Chat priority: insert a running chat run row, start scan, verify job stays pending until chat finishes
  const now = new Date().toISOString()
  ctx.db.prepare(`
    INSERT INTO sessions (id) VALUES ('sess-chat')
  `).run()
  ctx.db.prepare(`
    INSERT INTO conversations (id, session_id, title, updated_at, temporary)
    VALUES ('conv-chat', 'sess-chat', '聊天优先测试', ?, 0)
  `).run(now)
  ctx.db.prepare(`
    INSERT INTO messages (id, conversation_id, request_id, question)
    VALUES ('msg-chat', 'conv-chat', 'req-chat', '测试聊天')
  `).run()
  ctx.db.prepare(`
    INSERT INTO runs (id, conversation_id, message_id, status, sequence, text)
    VALUES ('run-chat', 'conv-chat', 'msg-chat', 'running', 1, '')
  `).run()

  let jobId = ''
  try {
    const scanRes = await ctx.api('/catalog/scan', {})
    assert.equal(scanRes.statusCode, 202)
    jobId = scanRes.json<{ jobId: string }>().jobId
    await new Promise(resolve => setTimeout(resolve, 120))
    const whileChatting = (await ctx.api(`/catalog/jobs/${jobId}`)).json<CatalogJobView>()
    assert.equal(whileChatting.status, 'pending')
    assert.equal(totalModelCalls, 0)
  } finally {
    // Finish chat -> catalog job proceeds!
    ctx.db.prepare(`UPDATE runs SET status = 'completed' WHERE id = 'run-chat'`).run()
  }
  const finishedJob = await waitForJob(ctx.api, jobId, 6_000)
  assert.equal(finishedJob.status, 'done')
  assert.ok(finishedJob.counts.scanned <= 10, `Expected <=10 scanned per batch, got ${finishedJob.counts.scanned}`)
  assert.ok(maxPassagesSeen <= 6, `Expected <=6 passages per group, got ${maxPassagesSeen}`)
  assert.ok(finishedJob.counts.modelCalls <= 10, `Expected <=10 model calls including retries, got ${finishedJob.counts.modelCalls}`)
  assert.equal(finishedJob.hasMore, true)

  // 3. 5,000 synthetic catalog nodes boundedness test
  ctx.db.exec('BEGIN IMMEDIATE')
  const insertNode = ctx.db.prepare(`
    INSERT INTO wiki_catalog_nodes (id, parent_id, kind, title, scope_json, summary, revision, status, created_by, updated_by, created_at, updated_at)
    VALUES (?, NULL, 'topic', ?, ?, ?, 1, 'active', 'synth', 'synth', ?, ?)
  `)
  for (let i = 0; i < 5_000; i += 1) {
    insertNode.run(`cat-synth-${String(i).padStart(4, '0')}`, `合成主题${i}`, ONLINE_SCOPE, `摘要${i}`, now, now)
  }
  ctx.db.exec('COMMIT')

  const weeklyRes = await ctx.api('/catalog/scan', { mode: 'weekly_summary' })
  assert.equal(weeklyRes.statusCode, 202)
  const weeklyJob = await waitForJob(ctx.api, weeklyRes.json<{ jobId: string }>().jobId, 6_000)
  assert.equal(weeklyJob.status, 'done')
  assert.equal(weeklyJob.counts.scanned, 20)
  assert.equal(weeklyJob.hasMore, true)
  assert.ok(weeklyJob.counts.modelCalls <= 10)

  // 4. Shared W2/W3 single background slot exclusion unit check
  const slot = new WikiBackgroundSlot(ctx.db)
  assert.equal(slot.tryAcquire('w2-maintenance'), true)
  assert.equal(slot.tryAcquire('w3-catalog'), false)
  slot.release('w2-maintenance')
  assert.equal(slot.tryAcquire('w3-catalog'), true)
  slot.release('w3-catalog')
})

test('AC-12: stale withdrawal hides summary/links & obsoletes proposals while preserving manual draft; model failure degrades cleanly; 400/403/404 & SQLite recovery', async t => {
  const sharedDb = openDatabase(':memory:')
  t.after(() => sharedDb.close())

  // 1. Hallucinated citation model -> fails with Chinese reason, preserves catalog
  const badModel: ModelClient = {
    async generate() {
      return {
        topicTitle: '伪造主题',
        parentNodeId: null,
        departmentTag: '',
        topicSummary: '摘要',
        entries: [{
          purpose: '操作',
          pageTitle: '伪造页',
          action: 'create_draft',
          existingPageId: null,
          candidateIds: ['C999_FAKE'],
          summary: '摘要',
        }],
        relations: [],
      }
    },
  }

  const ctx = await setup(t, { db: sharedDb, closeDb: false, model: badModel })
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-ac12-doc', title: '线上试听退改规则', scope: ONLINE_SCOPE,
    sections: [{ heading: '规则', text: '线上试听课开课前 2 小时可免费改期一次。' }],
  }))

  // Existing manual W1 draft must be preserved untouched
  const manualDraft = ctx.wiki.propose({
    id: 'manual-draft-page', title: '人工草稿页', kind: 'policy', body: '人工编写的正文内容。',
    aliases: [], links: [], sources: [{ documentId: 'w3-ac12-doc', version: '1', passageId: 'p1' }],
  }, 'reviewer')

  const badScan = await ctx.api('/catalog/scan', {})
  assert.equal(badScan.statusCode, 202)
  const badJob = await waitForJob(ctx.api, badScan.json<{ jobId: string }>().jobId)
  assert.equal(badJob.status, 'failed')
  assert.ok(badJob.reason?.includes('伪造引用') || badJob.reason?.includes('拒绝'))

  // 403 for non-reviewer, 400 for bad params, 404 for missing job/node
  assert.equal((await ctx.api('/catalog', undefined, 'GET', ctx.teacher)).statusCode, 403)
  assert.equal((await ctx.api('/catalog/scan', {}, 'POST', ctx.teacher)).statusCode, 403)
  assert.equal((await ctx.api('/catalog?limit=0')).statusCode, 400)
  assert.equal((await ctx.api('/catalog/jobs/nonexistent-job')).statusCode, 404)
  assert.equal((await ctx.api('/catalog?parentId=nonexistent-node')).statusCode, 404)

  // Stale invalidation: create node + member + pending proposal, then withdraw source doc
  const now = new Date().toISOString()
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_nodes (id, parent_id, kind, title, scope_json, summary, revision, status, created_by, updated_by, created_at, updated_at)
    VALUES ('cat-stale-node', NULL, 'topic', '试听退改', ?, '将被隐藏的过期摘要', 1, 'active', 'seed', 'seed', ?, ?)
  `).run(ONLINE_SCOPE, now, now)
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_members (id, node_id, member_kind, document_id, document_version, passage_id, purpose, scope_json, status, created_by, created_at, updated_at)
    VALUES ('m-stale-1', 'cat-stale-node', 'source_doc', 'w3-ac12-doc', '1', 'p1', '规则', ?, 'active', 'seed', ?, ?)
  `).run(ONLINE_SCOPE, now, now)
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_proposals (id, kind, status, revision, dedup_key, node_id, title, purpose, scope_json, summary, reason, payload_json, created_at, updated_at)
    VALUES ('prop-stale-1', 'attach_member', 'pending', 1, 'dedup-stale', 'cat-stale-node', '试听退改', '规则', ?, '摘要', '原因', ?, ?, ?)
  `).run(
    ONLINE_SCOPE,
    JSON.stringify({ targetNodeId: 'cat-stale-node', sources: [{ documentId: 'w3-ac12-doc', version: '1', passageId: 'p1' }] }),
    now,
    now,
  )

  // Withdraw doc -> summary hidden, member hidden, proposal obsoleted, manual draft body untouched!
  ctx.db.prepare(`UPDATE knowledge_documents SET active = 0, withdrawn = 1 WHERE document_id = 'w3-ac12-doc'`).run()
  const staleLayer = (await ctx.api('/catalog?parentId=cat-stale-node')).json<CatalogLayerView>()
  assert.equal(staleLayer.summary, '')
  assert.equal(staleLayer.members.length, 0)
  const pendingAfterWithdraw = (await ctx.api('/catalog/proposals?status=pending')).json<{ items: CatalogProposalView[] }>().items
  assert.equal(pendingAfterWithdraw.length, 0)
  const obsoleteAfterWithdraw = (await ctx.api('/catalog/proposals?status=obsolete')).json<{ items: CatalogProposalView[] }>().items
  assert.equal(obsoleteAfterWithdraw.some(p => p.id === 'prop-stale-1'), true)
  assert.equal(ctx.wiki.drafts().find(d => d.id === manualDraft.id)?.page.body, '人工编写的正文内容。')

  // Scope-change check: import another doc with offline scope and verify direct search still works
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w3-ac12-offline', title: '线下试听规则', scope: OFFLINE_SCOPE,
    sections: [{ heading: '规则', text: '线下试听课请提前一天到校区签到。' }],
  }))
  assert.ok(ctx.knowledge.search('线下试听课', {}).length > 0)

  // Simulate interrupted running job before restart -> recovered on next app listen!
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_jobs (id, mode, node_id, dedup_key, status, checkpoint_json, attempts, available_at, created_by, created_at, updated_at)
    VALUES ('job-interrupted', 'weekly_summary', NULL, 'dedup-recover', 'running', '{}', 1, ?, 'reviewer', ?, ?)
  `).run(Date.now(), now, now)
  await ctx.app.close()

  // Restart with W3 enabled and listen -> recovers interrupted job
  const restarted = await setup(t, { db: sharedDb, closeDb: false, model: createOralEvalModel() })
  await restarted.app.listen({ host: '127.0.0.1', port: 0 })
  const recoveredJob = await waitForJob(restarted.api, 'job-interrupted')
  assert.equal(recoveredJob.status, 'done')
})
