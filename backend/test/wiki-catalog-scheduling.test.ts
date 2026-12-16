import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import type { ModelClient, ModelRequest } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { Answer, Run } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { WikiBackgroundSlot } from '../src/wiki-bg-slot.js'
import { WikiCatalogService, type WikiCatalogOptions } from '../src/wiki-catalog-service.js'
import type { CatalogJobView } from '../src/wiki-catalog-store.js'
import { recordCompletedRunGap } from '../src/wiki-gaps.js'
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
}): string {
  return [
    '---',
    `id: ${opts.id}`,
    `version: ${opts.version ?? '1'}`,
    `title: ${opts.title}`,
    `source: ${opts.source ?? 'W3 调度与边界测试夹具'}`,
    `status: ${opts.status ?? 'reviewed'}`,
    ...(opts.scope ? [`scope: ${opts.scope}`] : []),
    '---',
    '',
    ...opts.sections.flatMap(sec => [`## ${sec.heading}`, sec.text, '']),
  ].join('\n')
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4_000,
  intervalMs = 20,
  label = 'condition',
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function waitForServiceJob(
  service: WikiCatalogService,
  jobId: string,
  timeoutMs = 4_000,
): Promise<CatalogJobView> {
  let latest = service.getJob(jobId)
  await waitFor(() => {
    latest = service.getJob(jobId)
    return latest.status === 'done' || latest.status === 'failed'
  }, timeoutMs, 20, `catalog job ${jobId}`)
  return latest
}

function createHarness(
  t: TestContext,
  opts: {
    model?: ModelClient
    catalogOptions?: Partial<WikiCatalogOptions>
    wireNotifyChange?: boolean
  } = {},
) {
  const db = openDatabase(':memory:')
  const workbench = new WorkbenchStore(db)
  const knowledge = new KnowledgeStore(db)
  const wiki = new WikiStore(db)
  const slot = opts.catalogOptions?.slot ?? new WikiBackgroundSlot(db)
  let currentModel = opts.model

  const service = new WikiCatalogService(db, wiki, () => currentModel, {
    enabled: true,
    slot,
    pollIntervalMs: 0,
    eventPollIntervalMs: 0,
    ...opts.catalogOptions,
  })
  if (opts.wireNotifyChange) {
    knowledge.onChange(() => service.notifyChange())
  }

  t.after(async () => {
    await service.stop()
    db.close()
  })

  function startActiveChatRun(): string {
    const sessionId = randomUUID()
    workbench.createSession(sessionId)
    const convId = randomUUID()
    workbench.createConversation(sessionId, convId, false)
    const { submission } = workbench.submit(sessionId, convId, randomUUID(), '测试对话占用', {
      resolve: () => 'configured',
    })
    return submission.runId
  }

  function finishChatRun(runId: string): void {
    db.prepare(`UPDATE runs SET status = 'completed' WHERE id = ?`).run(runId)
  }

  function publishPage(id: string, title: string, documentId: string, version = '1', passageId = 'p1'): void {
    const draft = wiki.propose({
      id,
      title,
      kind: 'policy',
      body: `${title}正文说明。`,
      aliases: [],
      links: [],
      sources: [{ documentId, version, passageId }],
    }, 'reviewer')
    wiki.approve(draft.id, draft.revision, 'reviewer')
  }

  function getLastEventId(): number {
    const row = db.prepare(`SELECT value FROM wiki_catalog_meta WHERE key = 'last_event_id'`).get() as { value: string } | undefined
    return row ? Number(row.value) : 0
  }

  return {
    db,
    workbench,
    knowledge,
    wiki,
    slot,
    service,
    setModel(next: ModelClient | undefined) {
      currentModel = next
    },
    startActiveChatRun,
    finishChatRun,
    publishPage,
    getLastEventId,
  }
}

test('catalog recovery registers only incremental polls, once each', t => {
  const { service } = createHarness(t, {
    catalogOptions: { eventPollIntervalMs: 5_000, pollIntervalMs: 60_000 },
  })
  const intervals = t.mock.method(globalThis, 'setInterval')
  service.recover()
  service.recover()

  const delays = intervals.mock.calls.map(call => call.arguments[1])
  assert.deepEqual(delays.sort((a, b) => Number(a) - Number(b)), [5_000, 60_000])
})

test('catalog recovery schedules no periodic scans when incremental polling is off', t => {
  const { service } = createHarness(t)
  const intervals = t.mock.method(globalThis, 'setInterval')
  service.recover()
  assert.equal(intervals.mock.callCount(), 0)
})

function makeSimpleIncrementalResponse(passages: Array<{ candidateId: string; title: string }>, topicTitle = '默认主题') {
  return {
    topicTitle,
    parentNodeId: null,
    departmentTag: '教务',
    topicSummary: `${topicTitle}摘要`,
    entries: [
      {
        purpose: '操作规范',
        pageTitle: passages[0]?.title ?? topicTitle,
        action: 'create_draft',
        existingPageId: null,
        candidateIds: passages.map(p => p.candidateId),
        summary: '规则摘要',
      },
    ],
    relations: [],
  }
}

test('scope-filter and freshness check ALL model context (loadBoundedCatalogContext, findTopicByTitle, weekly SQL)', async t => {
  const seenIncrementalInputs: Array<{ existingNodes: Array<{ id: string; title: string }> }> = []
  const seenWeeklyInputs: Array<{
    scopeLabel: string
    nodes: Array<{ nodeId: string; title: string }>
    pages: Array<{ pageId: string; purpose: string }>
  }> = []

  const model: ModelClient = {
    async generate(request: ModelRequest) {
      const input = JSON.parse(request.input) as {
        task: string
        scopeLabel: string
        existingNodes?: Array<{ id: string; title: string }>
        passages?: Array<{ candidateId: string; title: string }>
        nodes?: Array<{ nodeId: string; title: string }>
        pages?: Array<{ pageId: string; purpose: string }>
      }
      if (input.task === 'catalog_incremental_classify') {
        seenIncrementalInputs.push({ existingNodes: input.existingNodes ?? [] })
        return makeSimpleIncrementalResponse(input.passages ?? [], '口语测评')
      }
      seenWeeklyInputs.push({
        scopeLabel: input.scopeLabel,
        nodes: input.nodes ?? [],
        pages: input.pages ?? [],
      })
      return { navigationLinks: [], strategicLinks: [], mergeSuggestions: [], summaryUpdates: [] }
    },
  }

  const ctx = createHarness(t, { model })
  const now = new Date().toISOString()

  // Seed docs: online fresh, online withdrawn (to make a same-scope node stale), offline fresh.
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-online-fresh',
    title: '口语测评线上规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '执行', text: '线上班口语测评每学期安排两次并提前预约。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-online-stale',
    title: '口语测评旧规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '旧规', text: '旧版线上口语测评安排说明。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-offline-fresh',
    title: '口语测评线下规范',
    scope: OFFLINE_SCOPE,
    sections: [{ heading: '线下', text: '线下班口语测评须在教室完成并留存记录。' }],
  }))

  // Seed catalog nodes:
  // 1) Offline top-level topic with SAME title '口语测评' -> must NOT appear in online topRows/matched OR match findTopicByTitle!
  // 2) Online top-level topic with stale (withdrawn) member -> must NOT appear in online context or weekly SQL!
  // 3) Online fresh directory -> MUST appear in online context and weekly SQL!
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_nodes (id, parent_id, kind, title, scope_json, summary, revision, status, created_by, updated_by, created_at, updated_at)
    VALUES
      ('cat-topic-offline-oral', NULL, 'topic', '口语测评', ?, '线下口语测评摘要', 1, 'active', 'seed', 'seed', ?, ?),
      ('cat-topic-online-stale', NULL, 'topic', '口语测评过期节点', ?, '已撤回来源的过期摘要', 1, 'active', 'seed', 'seed', ?, ?),
      ('cat-dir-online-fresh', NULL, 'directory', '口语测评教务目录', ?, '线上教务健康摘要', 1, 'active', 'seed', 'seed', ?, ?)
  `).run(OFFLINE_SCOPE, now, now, ONLINE_SCOPE, now, now, ONLINE_SCOPE, now, now)

  ctx.db.prepare(`
    INSERT INTO wiki_catalog_members (id, node_id, member_kind, document_id, document_version, passage_id, purpose, scope_json, status, created_by, created_at, updated_at)
    VALUES ('mem-stale', 'cat-topic-online-stale', 'source_doc', 'doc-online-stale', '1', 'p1', '旧规范', ?, 'active', 'seed', ?, ?)
  `).run(ONLINE_SCOPE, now, now)

  // Withdraw doc-online-stale so cat-topic-online-stale becomes unhealthy/stale!
  ctx.db.prepare(`UPDATE knowledge_documents SET active = 0, withdrawn = 1 WHERE document_id = 'doc-online-stale'`).run()

  // Publish an online page and attach a wrong-scope member row pointing to offline node to test weekly member SQL filtering.
  ctx.publishPage('page-online-valid', '线上口语测评页', 'doc-online-fresh')
  ctx.db.prepare(`
    INSERT INTO wiki_catalog_members (id, node_id, member_kind, page_id, purpose, scope_json, status, created_by, created_at, updated_at)
    VALUES ('mem-wrong-scope', 'cat-topic-offline-oral', 'wiki_page', 'page-online-valid', '不应泄露的线下用途', ?, 'active', 'seed', ?, ?)
  `).run(OFFLINE_SCOPE, now, now)

  // Consume events up to now? No, scan doc-online-fresh via manual incremental scan after marking offline doc seen.
  ctx.db.prepare(`
    INSERT OR REPLACE INTO wiki_catalog_doc_state (document_id, version, status, withdrawn, scope_json, updated_at)
    VALUES ('doc-offline-fresh', '1', 'reviewed', 0, ?, ?)
  `).run(OFFLINE_SCOPE, now)
  const maxEv = (ctx.db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM knowledge_change_events`).get() as { m: number }).m
  ctx.db.prepare(`INSERT OR REPLACE INTO wiki_catalog_meta (key, value) VALUES ('last_event_id', ?)`).run(String(maxEv))

  const { jobId } = ctx.service.enqueueScan({ mode: 'incremental' }, 'reviewer')
  const job = await waitForServiceJob(ctx.service, jobId)
  assert.equal(job.status, 'done', job.reason ?? '')

  // Verify loadBoundedCatalogContext excluded offline node AND stale online node, kept fresh online node.
  assert.equal(seenIncrementalInputs.length, 1)
  const sentIds = seenIncrementalInputs[0]!.existingNodes.map(n => n.id)
  assert.ok(sentIds.includes('cat-dir-online-fresh'))
  assert.ok(!sentIds.includes('cat-topic-offline-oral'), 'other-scope node must not enter model context')
  assert.ok(!sentIds.includes('cat-topic-online-stale'), 'stale node must not enter model context')

  // Verify findTopicByTitle did NOT match offline '口语测评' topic -> created a create_topic proposal for online scope!
  const proposals = ctx.service.store.listProposals('pending')
  assert.equal(proposals.length, 1)
  assert.equal(proposals[0]!.kind, 'create_topic')

  // Verify weekly summary SQL excludes stale node and wrong-scope member metadata.
  const weekly = ctx.service.enqueueScan({ mode: 'weekly_summary' }, 'reviewer')
  const weeklyJob = await waitForServiceJob(ctx.service, weekly.jobId)
  assert.equal(weeklyJob.status, 'done', weeklyJob.reason ?? '')

  const allWeeklyNodeIds = seenWeeklyInputs.flatMap(i => i.nodes.map(n => n.nodeId))
  assert.ok(allWeeklyNodeIds.includes('cat-dir-online-fresh'))
  assert.ok(!allWeeklyNodeIds.includes('cat-topic-online-stale'), 'stale node must be excluded from weekly context')

  const onlineWeekly = seenWeeklyInputs.find(i => i.pages.some(p => p.pageId === 'page-online-valid'))
  assert.ok(onlineWeekly)
  const pageMeta = onlineWeekly.pages.find(p => p.pageId === 'page-online-valid')!
  assert.equal(pageMeta.purpose, '', 'wrong-scope member purpose must not leak into weekly page context')
})

test('deduplicates cited sources before resolving when multiple entries overlap past 6 raw citations', async t => {
  const model: ModelClient = {
    async generate(request: ModelRequest) {
      const input = JSON.parse(request.input) as {
        passages: Array<{ candidateId: string }>
      }
      const cids = input.passages.map(p => p.candidateId)
      assert.equal(cids.length, 6)
      // Two entries overlapping on C1..C2 -> raw concatenation is 8 items (> 6), unique count is 6!
      return {
        topicTitle: '报销规范',
        parentNodeId: null,
        departmentTag: '财务',
        topicSummary: '报销流程与材料要求。',
        entries: [
          {
            purpose: '操作流程',
            pageTitle: '报销审批流程',
            action: 'create_draft',
            existingPageId: null,
            candidateIds: [cids[0], cids[1], cids[2], cids[3]],
            summary: '审批流程说明',
          },
          {
            purpose: '材料清单',
            pageTitle: '报销材料清单',
            action: 'create_draft',
            existingPageId: null,
            candidateIds: [cids[0], cids[1], cids[4], cids[5]],
            summary: '材料清单说明',
          },
        ],
        relations: [],
      }
    },
  }

  const ctx = createHarness(t, { model })
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-six-sections',
    title: '财务报销总则',
    scope: ONLINE_SCOPE,
    sections: [
      { heading: '总则', text: '所有报销须在费用发生后十五个工作日内发起审批申请。' },
      { heading: '审批', text: '单笔金额超过两千元须由部门负责人与财务总监双签审批。' },
      { heading: '打款', text: '财务复核通过后三个工作日内统一打款至本人银行账户。' },
      { heading: '退回', text: '凭证不全的报销单据将在两个工作日内退回申请人补正。' },
      { heading: '发票', text: '纸质与电子发票均须核验真伪并标注对应项目编号。' },
      { heading: '明细', text: '差旅与采购报销须附带完整费用明细清单与支付凭证。' },
    ],
  }))

  const { jobId } = ctx.service.enqueueScan({ mode: 'incremental' }, 'reviewer')
  const job = await waitForServiceJob(ctx.service, jobId)
  assert.equal(job.status, 'done', job.reason ?? '')
  assert.equal(job.counts.proposalsCreated, 1)

  const proposals = ctx.service.store.listProposals('pending')
  assert.equal(proposals.length, 1)
  assert.equal(proposals[0]!.payload.sources?.length, 6)
})

test('async auto-enqueue on notifyChange, independent cursor polling for offline changes, pollIntervalMs=0, chat priority, and no failed retry loops', async t => {
  let callCount = 0
  let shouldFail = false
  const model: ModelClient = {
    async generate(request: ModelRequest) {
      callCount += 1
      if (shouldFail) throw new Error('simulated model error')
      const input = JSON.parse(request.input) as { passages: Array<{ candidateId: string; title: string }> }
      return makeSimpleIncrementalResponse(input.passages, `主题-${callCount}`)
    },
  }

  // 1) pollIntervalMs=0 disables offline polling, while notifyChange still auto-enqueues asynchronously with chat priority.
  const ctx = createHarness(t, {
    model,
    wireNotifyChange: true,
    catalogOptions: { pollIntervalMs: 0, eventPollIntervalMs: 0, maxTransientRetries: 0 },
  })
  ctx.service.recover()

  const activeRunId = ctx.startActiveChatRun()
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-auto-1',
    title: '试听预约规则',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '预约', text: '线上试听课须提前二十四小时完成系统预约登记。' }],
  }))

  // While chat run is active, no model call should happen.
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(callCount, 0, 'background cataloging must yield to active chat runs')

  // Once chat finishes, deferred auto-enqueue wakes and completes automatically.
  ctx.finishChatRun(activeRunId)
  await waitFor(() => callCount === 1 && ctx.getLastEventId() > 0, 3_000, 25, 'auto-enqueued job after chat ends')
  assert.equal(ctx.service.listJobs().length, 1)
  assert.equal(ctx.service.listJobs()[0]!.status, 'done')

  // Verify no failed task retry loop when model fails on a new change.
  shouldFail = true
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-auto-fail',
    title: '退费审批规则',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '退费', text: '退费申请须经班主任与教务主管复核确认。' }],
  }))
  await waitFor(() => ctx.service.listJobs().some(j => j.status === 'failed'), 3_000, 25, 'first failed job')
  const failedCountAfterFirst = ctx.service.listJobs().filter(j => j.status === 'failed').length
  assert.equal(failedCountAfterFirst, 1)

  // Repeated notifyChange calls for the SAME failed state must NOT enqueue retry loops.
  ctx.service.notifyChange()
  ctx.service.notifyChange()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(ctx.service.listJobs().filter(j => j.status === 'failed').length, 1, 'must not loop-retry failed dedup key')

  // 2) Separate instance with injectable eventPollIntervalMs detects offline direct-DB change events independently.
  let pollCalls = 0
  const pollCtx = createHarness(t, {
    model: {
      async generate(request: ModelRequest) {
        pollCalls += 1
        const input = JSON.parse(request.input) as { passages: Array<{ candidateId: string; title: string }> }
        return makeSimpleIncrementalResponse(input.passages, '离线轮询主题')
      },
    },
    catalogOptions: { pollIntervalMs: 0, eventPollIntervalMs: 40 },
  })
  pollCtx.service.recover()

  // Simulate offline separate-process import via a separate KnowledgeStore (does NOT fire in-process notifyChange!).
  const offlineKnowledge = new KnowledgeStore(pollCtx.db)
  offlineKnowledge.importMarkdown(policyMarkdown({
    id: 'doc-offline-poll',
    title: '离线导入制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '正文', text: '离线导入的共享制度应当通过独立事件游标轮询被编目。' }],
  }))

  await waitFor(() => pollCalls === 1 && pollCtx.getLastEventId() > 0, 3_000, 25, 'offline polling pickup')
  assert.equal(pollCtx.service.listJobs()[0]!.status, 'done')
})

test('uses owner w3-catalog with slot.onIdle and releases slot if job claim throws', async t => {
  let called = 0
  const model: ModelClient = {
    async generate(request: ModelRequest) {
      called += 1
      const input = JSON.parse(request.input) as { passages: Array<{ candidateId: string; title: string }> }
      return makeSimpleIncrementalResponse(input.passages, '共享槽位主题')
    },
  }
  const ctx = createHarness(t, { model })

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-slot-1',
    title: '共享槽位测试制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '说明', text: '后台编目与维护共享唯一后台模型槽位。' }],
  }))

  // Hold slot as W2 maintenance -> W3 must wait and wake via onIdle(..., 'w3-catalog') once released.
  assert.equal(ctx.slot.tryAcquire('w2-maintenance'), true)
  const { jobId } = ctx.service.enqueueScan({ mode: 'incremental' }, 'reviewer')
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(called, 0)
  assert.equal(ctx.slot.currentOwner(), 'w2-maintenance')

  ctx.slot.release('w2-maintenance')
  const job = await waitForServiceJob(ctx.service, jobId)
  assert.equal(job.status, 'done')
  assert.equal(called, 1)
  assert.equal(ctx.slot.isBusy(), false)

  // Verify slot is released even if DB claim query throws!
  const origPrepare = ctx.db.prepare.bind(ctx.db)
  let throwOnce = true
  ;(ctx.db as { prepare: typeof ctx.db.prepare }).prepare = ((sql: string) => {
    if (throwOnce && sql.includes('UPDATE wiki_catalog_jobs') && sql.includes("SET status = 'running'")) {
      throwOnce = false
      throw new Error('SQLITE_BUSY simulated on claim')
    }
    return origPrepare(sql)
  }) as typeof ctx.db.prepare

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-slot-2',
    title: '认领异常释放测试',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '说明', text: '数据库认领异常时必须立即释放共享后台槽位。' }],
  }))
  const { jobId: jobId2 } = ctx.service.enqueueScan({ mode: 'incremental' }, 'reviewer')

  // Even after the claim threw once, slot must NOT be stuck and the retry wake should eventually complete or leave slot free.
  await waitFor(() => !throwOnce && !ctx.slot.isBusy(), 2_000, 20, 'slot release after claim throw')
  assert.equal(ctx.slot.currentOwner(), null)
  const job2 = await waitForServiceJob(ctx.service, jobId2)
  assert.equal(job2.status, 'done')
})

test('manual nodeId scan scopes strictly to node subtree without consuming global event cursor', async t => {
  const seenDocIds: string[] = []
  const model: ModelClient = {
    async generate(request: ModelRequest) {
      const input = JSON.parse(request.input) as {
        passages: Array<{ candidateId: string; documentId: string; title: string }>
      }
      seenDocIds.push(...input.passages.map(p => p.documentId))
      return makeSimpleIncrementalResponse(input.passages, '节点定向扫描')
    },
  }
  const ctx = createHarness(t, { model })
  const now = new Date().toISOString()

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-node-a',
    title: '节点A专属制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '规则', text: '节点A专属规则正文，用于验证定向扫描范围。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-node-b',
    title: '节点B其他制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '规则', text: '节点B规则正文，不应出现在节点A定向扫描中。' }],
  }))

  ctx.db.prepare(`
    INSERT INTO wiki_catalog_nodes (id, parent_id, kind, title, scope_json, summary, revision, status, created_by, updated_by, created_at, updated_at)
    VALUES
      ('cat-node-a', NULL, 'topic', '节点A主题', ?, '摘要A', 1, 'active', 'seed', 'seed', ?, ?),
      ('cat-node-b', NULL, 'topic', '节点B主题', ?, '摘要B', 1, 'active', 'seed', 'seed', ?, ?)
  `).run(ONLINE_SCOPE, now, now, ONLINE_SCOPE, now, now)

  ctx.db.prepare(`
    INSERT INTO wiki_catalog_members (id, node_id, member_kind, document_id, document_version, passage_id, purpose, scope_json, status, created_by, created_at, updated_at)
    VALUES
      ('mem-a', 'cat-node-a', 'source_doc', 'doc-node-a', '1', 'p1', '规范A', ?, 'active', 'seed', ?, ?),
      ('mem-b', 'cat-node-b', 'source_doc', 'doc-node-b', '1', 'p1', '规范B', ?, 'active', 'seed', ?, ?)
  `).run(ONLINE_SCOPE, now, now, ONLINE_SCOPE, now, now)

  assert.equal(ctx.getLastEventId(), 0)
  const { jobId } = ctx.service.enqueueScan({ mode: 'incremental', nodeId: 'cat-node-a' }, 'reviewer')
  const job = await waitForServiceJob(ctx.service, jobId)
  assert.equal(job.status, 'done', job.reason ?? '')

  assert.deepEqual(seenDocIds, ['doc-node-a'])
  assert.equal(ctx.getLastEventId(), 0, 'manual nodeId scan must NOT consume global last_event_id cursor')
})

test('weekly pagination visits beyond first 40 pages across multiple scopes without skipping scopes on budget pause', async t => {
  const visitedPages = new Set<string>()
  const model: ModelClient = {
    async generate(request: ModelRequest) {
      const input = JSON.parse(request.input) as { pages?: Array<{ pageId: string }> }
      for (const p of input.pages ?? []) visitedPages.add(p.pageId)
      return { navigationLinks: [], strategicLinks: [], mergeSuggestions: [], summaryUpdates: [] }
    },
  }

  // Use default maxSummaryNodesPerBatch=20 (40 pages per window) with 45 pages across 2 scopes and maxModelCallsPerRun=1!
  const ctx = createHarness(t, {
    model,
    catalogOptions: { maxSummaryNodesPerBatch: 20, maxModelCallsPerRun: 1 },
  })

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-wk-online',
    title: '周度分页线上制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '正文', text: '线上班周度分页验证制度正文内容。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-wk-offline',
    title: '周度分页线下制度',
    scope: OFFLINE_SCOPE,
    sections: [{ heading: '正文', text: '线下班周度分页验证制度正文内容。' }],
  }))

  // Create 45 published pages: 23 online + 22 offline -> exceeds 40-page first window AND spans 2 scopes per window!
  const expectedPages: string[] = []
  for (let i = 1; i <= 45; i += 1) {
    const pageId = `page-wk-${String(i).padStart(2, '0')}`
    const docId = i % 2 === 1 ? 'doc-wk-online' : 'doc-wk-offline'
    ctx.publishPage(pageId, `周度专题页${i}`, docId)
    expectedPages.push(pageId)
  }

  let runs = 0
  let hasMore = true
  while (hasMore && runs < 10) {
    runs += 1
    const scan = ctx.service.enqueueScan({ mode: 'weekly_summary' }, 'reviewer')
    assert.equal(scan.deduplicated, false, `continuation run ${runs} must not be deduplicated`)
    const job = await waitForServiceJob(ctx.service, scan.jobId)
    assert.equal(job.status, 'done', job.reason ?? '')
    hasMore = job.hasMore
  }

  assert.equal(hasMore, false, 'weekly pagination should complete cleanly')
  assert.equal(visitedPages.size, 45, 'all 45 pages beyond first 40 across both scopes must be visited')
  for (const id of expectedPages) {
    assert.ok(visitedPages.has(id), `missing page ${id}`)
  }
})

test('robust revision keys detect lower-revision node and page updates without false deduplication', async t => {
  const model: ModelClient = {
    async generate() {
      return { navigationLinks: [], strategicLinks: [], mergeSuggestions: [], summaryUpdates: [] }
    },
  }
  const ctx = createHarness(t, { model })
  const now = new Date().toISOString()

  ctx.db.prepare(`
    INSERT INTO wiki_catalog_nodes (id, parent_id, kind, title, scope_json, summary, revision, status, created_by, updated_by, created_at, updated_at)
    VALUES
      ('cat-rev-high', NULL, 'directory', '高版本节点', ?, '高版本摘要', 5, 'active', 'seed', 'seed', ?, ?),
      ('cat-rev-low', NULL, 'directory', '低版本节点', ?, '低版本摘要', 1, 'active', 'seed', 'seed', ?, ?)
  `).run(ONLINE_SCOPE, now, now, ONLINE_SCOPE, now, now)

  const first = ctx.service.enqueueScan({ mode: 'weekly_summary' }, 'reviewer')
  await waitForServiceJob(ctx.service, first.jobId)

  // Repeat with no changes -> deduplicated.
  const dup = ctx.service.enqueueScan({ mode: 'weekly_summary' }, 'reviewer')
  assert.equal(dup.deduplicated, true)

  // Bump ONLY lower-revision node (1 -> 2, while MAX(revision) stays 5!).
  ctx.db.prepare(`UPDATE wiki_catalog_nodes SET revision = 2 WHERE id = 'cat-rev-low'`).run()

  const second = ctx.service.enqueueScan({ mode: 'weekly_summary' }, 'reviewer')
  assert.equal(second.deduplicated, false, 'bumping lower-revision node must invalidate weekly dedup key')
  const job2 = await waitForServiceJob(ctx.service, second.jobId)
  assert.equal(job2.status, 'done')
})

test('persists progress and partial event cursor on chat yield and resumes cleanly', async t => {
  let chatRunId: string | null = null
  let calls = 0
  let ctxRef!: ReturnType<typeof createHarness>

  const model: ModelClient = {
    async generate(request: ModelRequest) {
      calls += 1
      const input = JSON.parse(request.input) as { passages: Array<{ candidateId: string; title: string }> }
      // Right after first group completes, simulate an active chat run so loop yields before group 2!
      if (calls === 1) {
        chatRunId = ctxRef.startActiveChatRun()
      }
      return makeSimpleIncrementalResponse(input.passages, `让步主题-${calls}`)
    },
  }

  const ctx = createHarness(t, { model })
  ctxRef = ctx

  // Two unrelated docs (different scopes -> 2 separate groups, 2 distinct change events).
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-yield-1',
    title: '让步测试甲制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '甲', text: '线上班甲制度正文内容，用于验证让步前进度提交。' }],
  }))
  const ev1Id = (ctx.db.prepare(`SELECT MAX(id) AS m FROM knowledge_change_events`).get() as { m: number }).m

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-yield-2',
    title: '让步测试乙制度',
    scope: OFFLINE_SCOPE,
    sections: [{ heading: '乙', text: '线下班乙制度正文内容，用于验证让步后恢复执行。' }],
  }))
  const ev2Id = (ctx.db.prepare(`SELECT MAX(id) AS m FROM knowledge_change_events`).get() as { m: number }).m

  const { jobId } = ctx.service.enqueueScan({ mode: 'incremental' }, 'reviewer')

  // Wait until job yields back to pending with partial progress committed.
  await waitFor(() => {
    const j = ctx.service.getJob(jobId)
    return calls === 1 && j.status === 'pending' && j.counts.proposalsCreated === 1
  }, 3_000, 20, 'job yield after group 1')

  const yielded = ctx.service.getJob(jobId)
  assert.equal(yielded.counts.modelCalls, 1)
  assert.equal(yielded.counts.proposalsCreated, 1)
  assert.equal(ctx.getLastEventId(), ev1Id, 'partial event cursor must advance for completed prefix on yield')

  // Finish chat run -> job resumes and finishes group 2, preserving total counts and advancing cursor to ev2Id!
  assert.ok(chatRunId)
  ctx.finishChatRun(chatRunId)
  const done = await waitForServiceJob(ctx.service, jobId)
  assert.equal(done.status, 'done', done.reason ?? '')
  assert.equal(done.counts.modelCalls, 2)
  assert.equal(done.counts.proposalsCreated, 2)
  assert.equal(ctx.getLastEventId(), ev2Id)
})

test('enforces call limits including retries and persists modelCalls on failure', async t => {
  // 1) Budget = 2, maxTransientRetries = 1: call 1 fails transiently, retry succeeds (2 calls total) -> group 2 pauses by budget!
  let attemptCount = 0
  const retryModel: ModelClient = {
    async generate(request: ModelRequest) {
      attemptCount += 1
      if (attemptCount === 1) throw new Error('transient network blip')
      const input = JSON.parse(request.input) as { passages: Array<{ candidateId: string; title: string }> }
      return makeSimpleIncrementalResponse(input.passages, `重试后主题-${attemptCount}`)
    },
  }
  const ctx1 = createHarness(t, {
    model: retryModel,
    catalogOptions: { maxModelCallsPerRun: 2, maxTransientRetries: 1 },
  })
  ctx1.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-budget-1',
    title: '预算测试甲',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '甲', text: '线上班预算控制测试文档甲正文。' }],
  }))
  ctx1.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-budget-2',
    title: '预算测试乙',
    scope: OFFLINE_SCOPE,
    sections: [{ heading: '乙', text: '线下班预算控制测试文档乙正文。' }],
  }))

  const { jobId: j1 } = ctx1.service.enqueueScan({ mode: 'incremental' }, 'reviewer')
  const res1 = await waitForServiceJob(ctx1.service, j1)
  assert.equal(res1.status, 'done', res1.reason ?? '')
  assert.equal(attemptCount, 2, 'must not exceed maxModelCallsPerRun including retry')
  assert.equal(res1.counts.modelCalls, 2)
  assert.equal(res1.hasMore, true)

  // 2) Always-failing model with maxModelCallsPerRun=2, maxTransientRetries=1 -> fails with modelCalls=2 persisted!
  let failAttempts = 0
  const failingModel: ModelClient = {
    async generate() {
      failAttempts += 1
      throw new Error('persistent failure')
    },
  }
  const ctx2 = createHarness(t, {
    model: failingModel,
    catalogOptions: { maxModelCallsPerRun: 2, maxTransientRetries: 1 },
  })
  ctx2.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-budget-fail',
    title: '失败计数测试',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '正文', text: '验证失败任务依然持久化包含重试在内的模型调用次数。' }],
  }))
  const { jobId: j2 } = ctx2.service.enqueueScan({ mode: 'incremental' }, 'reviewer')
  const res2 = await waitForServiceJob(ctx2.service, j2)
  assert.equal(res2.status, 'failed')
  assert.equal(failAttempts, 2)
  assert.equal(res2.counts.modelCalls, 2, 'failed job must record actual modelCalls including retries')
})

test('does not silently drop docs or passages when clustered docs exceed the 6-passage cap', async t => {
  const seenPassagesByDoc = new Map<string, number>()
  const groupSizes: number[] = []
  const model: ModelClient = {
    async generate(request: ModelRequest) {
      const input = JSON.parse(request.input) as {
        passages: Array<{ candidateId: string; documentId: string; title: string }>
      }
      groupSizes.push(input.passages.length)
      for (const p of input.passages) {
        seenPassagesByDoc.set(p.documentId, (seenPassagesByDoc.get(p.documentId) ?? 0) + 1)
      }
      return makeSimpleIncrementalResponse(input.passages, `报销分册-${groupSizes.length}`)
    },
  }

  const ctx = createHarness(t, { model, catalogOptions: { maxPassagesPerGroup: 6 } })

  // Two docs in same scope sharing keyword '报销', each with 4 usable passages (4 + 4 = 8 > 6).
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-cap-a',
    title: '报销审批流程规范',
    scope: ONLINE_SCOPE,
    sections: [
      { heading: '步骤1', text: '报销流程第一步为线上提交电子申请表并附说明。' },
      { heading: '步骤2', text: '报销流程第二步为直属主管核对业务真实性。' },
      { heading: '步骤3', text: '报销流程第三步为财务复核票据金额与科目。' },
      { heading: '步骤4', text: '报销流程第四步为出纳按批次完成打款并归档。' },
    ],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'doc-cap-b',
    title: '报销材料清单规范',
    scope: ONLINE_SCOPE,
    sections: [
      { heading: '材料1', text: '报销材料清单第一项为合规增值税电子普通发票。' },
      { heading: '材料2', text: '报销材料清单第二项为完整支付流水与对账截图。' },
      { heading: '材料3', text: '报销材料清单第三项为事前审批单与预算编号。' },
      { heading: '材料4', text: '报销材料清单第四项为物品验收单或活动签到记录。' },
    ],
  }))

  const { jobId } = ctx.service.enqueueScan({ mode: 'incremental' }, 'reviewer')
  const job = await waitForServiceJob(ctx.service, jobId)
  assert.equal(job.status, 'done', job.reason ?? '')

  assert.equal(groupSizes.length, 2, 'docs exceeding 6-passage cap must split into separate groups instead of truncating')
  assert.ok(groupSizes.every(sz => sz <= 6))
  assert.equal(seenPassagesByDoc.get('doc-cap-a'), 4)
  assert.equal(seenPassagesByDoc.get('doc-cap-b'), 4)
})

test('closes WikiGapStore on app preClose so closed app stops capturing gaps on shared db', async t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())

  const app = createApp({
    db,
    wikiEnabled: true,
    wikiOrganizationEnabled: true,
    wikiCatalogOptions: { pollIntervalMs: 0, eventPollIntervalMs: 0 },
    wikiMaintenanceEnabled: false,
    wikiMaintenanceOptions: { pollIntervalMs: 0, eventPollIntervalMs: 0 },
    memoryExtractor: async () => [],
  })

  await app.ready()
  await app.close()

  // Seed a minimal conversation/message/run directly on the shared db and invoke recordCompletedRunGap.
  const wb = new WorkbenchStore(db)
  const sessionId = randomUUID()
  wb.createSession(sessionId)
  const convId = randomUUID()
  wb.createConversation(sessionId, convId, false)
  const { submission } = wb.submit(sessionId, convId, randomUUID(), '线上班退费审批制度的统一标准是什么？', {
    resolve: () => 'configured',
  })

  const run: Run = {
    id: submission.runId,
    conversationId: convId,
    messageId: submission.messageId,
    status: 'completed',
    sequence: 1,
    text: '暂无相关共享制度。',
  }
  const answer: Answer = {
    id: randomUUID(),
    kind: 'insufficient',
    title: '缺少现行退费审批制度',
    conclusion: '当前团队知识库中未查到线上班退费审批制度。',
    steps: ['请教务主管补充线上班退费审批口径。'],
    citations: [],
    notices: [],
  }

  recordCompletedRunGap(db, run, answer)
  const row = db.prepare(`SELECT COUNT(*) AS count FROM wiki_gaps`).get() as { count: number }
  assert.equal(Number(row.count), 0, 'wikiGaps.close() on preClose must detach WeakMap registration')
})
