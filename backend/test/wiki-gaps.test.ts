import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { accountCookie, AccountAuth } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import type { AgentAdapter, Answer, Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { WikiGapStore, type WikiGapItem } from '../src/wiki-gaps.js'
import { WorkbenchStore } from '../src/workbench-store.js'

type AuthHeaders = { cookie: string; 'x-workbench-account': string }

async function setup(
  t: TestContext,
  opts: {
    db?: ReturnType<typeof openDatabase>
    closeDb?: boolean
    wikiEnabled?: boolean
    wikiOrganizationEnabled?: boolean
    agent?: AgentAdapter
  } = {},
) {
  const db = opts.db ?? openDatabase(':memory:')
  new WorkbenchStore(db)
  const accounts = new AccountAuth(db, '', 'leader')

  async function ensureUser(name: string): Promise<AuthHeaders> {
    try {
      const { user, token } = await accounts.register(name, 'synthetic-test-only', false, undefined, undefined)
      return { cookie: `${accountCookie}=${token}`, 'x-workbench-account': user.id }
    } catch {
      const { user, token } = await accounts.login(name, 'synthetic-test-only', undefined)
      return { cookie: `${accountCookie}=${token}`, 'x-workbench-account': user.id }
    }
  }

  const reviewer = await ensureUser('w3-gap-reviewer')
  const teacher = await ensureUser('w3-gap-teacher')

  const app = createApp({
    db,
    agent: opts.agent ?? { async generate() {
      return { kind: 'insufficient', title: '缺少现行依据', steps: ['请核实制度。'], referenceIds: [] }
    } },
    accountLogin: true,
    defaultRole: 'leader',
    chunkDelay: 0,
    wikiEnabled: opts.wikiEnabled ?? true,
    wikiOrganizationEnabled: opts.wikiOrganizationEnabled ?? true,
    wikiReviewerIds: [reviewer['x-workbench-account']],
    memoryExtractor: async () => [],
  })

  t.after(async () => {
    await app.close()
    if (opts.closeDb ?? true) db.close()
  })

  async function waitForRun(runId: string, headers: AuthHeaders = teacher, timeoutMs = 5_000): Promise<Run> {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}`, headers })
      assert.equal(res.statusCode, 200, res.body)
      const run = res.json<Run>()
      if (run.status === 'completed' || run.status === 'failed') return run
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`Timed out waiting for run ${runId}`)
  }

  async function createConversation(headers: AuthHeaders = teacher, temporary?: boolean): Promise<string> {
    const id = randomUUID()
    const res = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers,
      payload: temporary ? { id, temporary: true } : { id },
    })
    assert.equal(res.statusCode, 200, res.body)
    return id
  }

  async function ask(
    conversationId: string,
    question: string,
    headers: AuthHeaders = teacher,
    extra: { requestId?: string; attachmentId?: string } = {},
  ): Promise<{ submission: Submission; run: Run }> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/messages`,
      headers,
      payload: {
        requestId: extra.requestId ?? randomUUID(),
        question,
        ...(extra.attachmentId ? { attachmentId: extra.attachmentId } : {}),
      },
    })
    assert.equal(res.statusCode, 202, res.body)
    const submission = res.json<Submission>()
    const run = await waitForRun(submission.runId, headers)
    return { submission, run }
  }

  async function listGaps(headers: AuthHeaders = reviewer): Promise<WikiGapItem[]> {
    const res = await app.inject({ method: 'GET', url: '/api/wiki/gaps', headers })
    assert.equal(res.statusCode, 200, res.body)
    return res.json<{ items: WikiGapItem[] }>().items
  }

  async function decideGap(
    id: string,
    payload: Record<string, unknown>,
    headers: AuthHeaders = reviewer,
  ) {
    return app.inject({
      method: 'POST',
      url: `/api/wiki/gaps/${encodeURIComponent(id)}/decision`,
      headers,
      payload,
    })
  }

  return { db, app, reviewer, teacher, createConversation, ask, waitForRun, listGaps, decideGap }
}

test('AC-09: 被动缺口聚合计数、同消息重试去重、各类排除与人工状态流转及复现重开', async (t) => {
  let failOnceKey = true
  const syntheticAgent: AgentAdapter = {
    async generate(input) {
      if (input.question.includes('先失败后重试') && failOnceKey) {
        failOnceKey = false
        throw new Error('Simulated transient failure before retry')
      }
      if (input.question === '模拟故障') {
        throw new Error('Simulated technical failure')
      }
      if (input.attachment) {
        return {
          kind: 'insufficient',
          title: '现有资料不足',
          steps: ['已读取附件，但缺少对应制度。'],
          referenceIds: [],
          attachmentEvidence: {
            attachmentId: input.attachment.attachmentId,
            name: input.attachment.name,
            mediaType: input.attachment.mediaType,
            size: input.attachment.size,
            excerpts: [{ text: '附件摘录' }],
          },
        }
      }
      if (input.question.includes('缺少条件')) {
        return {
          kind: 'needs_more_info',
          title: '确认试听适用条件',
          steps: ['请补充校区和试听形式。'],
          followUp: '请补充这次试听是线上还是线下。',
          clarifications: [{ id: 'online', label: '线上试听', fill: '线上试听' }],
          referenceIds: [],
        }
      }
      if (input.question.includes('约上了吗')) {
        return {
          kind: 'needs_verification',
          title: '目前无法确认实际预约状态',
          steps: ['请负责教务查看试听预约记录。'],
          referenceIds: [],
        }
      }
      return {
        kind: 'insufficient',
        title: '现有资料不足',
        steps: ['现有资料无法确认这项教务处理办法。'],
        referenceIds: [],
      }
    },
  }

  const ctx = await setup(t, { agent: syntheticAgent })
  const convA = await ctx.createConversation()
  const convB = await ctx.createConversation()
  const tempConv = await ctx.createConversation(ctx.teacher, true)

  // 1) Two distinct messages in the same controlled bucket (consultation / missing_policy / online)
  const reqId1 = randomUUID()
  const first = await ctx.ask(convA, '线上口语测评怎么安排流程？', ctx.teacher, { requestId: reqId1 })
  assert.equal(first.run.status, 'completed')
  assert.equal(first.run.answer?.kind, 'insufficient')

  // Idempotent resend with same requestId must not double count
  const dup = await ctx.ask(convA, '线上口语测评怎么安排流程？', ctx.teacher, { requestId: reqId1 })
  assert.equal(dup.submission.messageId, first.submission.messageId)

  // Second message fails on first run, then succeeds on retry (same messageId) -> counted once
  const failedAttempt = await ctx.ask(convB, '线上口语测评的先失败后重试口径是什么？')
  assert.equal(failedAttempt.run.status, 'failed')
  assert.equal((await ctx.listGaps()).find((item) => item.topic === 'consultation')?.count, 1)

  const retryRes = await ctx.app.inject({
    method: 'POST',
    url: `/api/runs/${failedAttempt.run.id}/retry`,
    headers: ctx.teacher,
  })
  assert.equal(retryRes.statusCode, 202, retryRes.body)
  const retried = retryRes.json<Submission>()
  assert.equal(retried.messageId, failedAttempt.submission.messageId)
  const retryRun = await ctx.waitForRun(retried.runId)
  assert.equal(retryRun.status, 'completed')

  // 2) Exclusions: temporary, missing user conditions, real-time status, personal material, attachment, technical failure
  await ctx.ask(tempConv, '线上口语测评临时对话怎么安排？')
  await ctx.ask(convA, '线上口语测评缺少条件能直接安排吗？')
  await ctx.ask(convA, '今天试听约上了吗？')
  await ctx.ask(convA, '我自己的个人笔记里写的线上口语测评怎么安排？')

  const uploadRes = await ctx.app.inject({
    method: 'POST',
    url: `/api/conversations/${convA}/attachments?fileName=note.txt`,
    headers: { ...ctx.teacher, 'content-type': 'application/octet-stream' },
    payload: Buffer.from('合成附件内容', 'utf8'),
  })
  assert.equal(uploadRes.statusCode, 201, uploadRes.body)
  const { attachmentId } = uploadRes.json<{ attachmentId: string }>()
  await ctx.ask(convA, '线上口语测评按这个附件怎么安排？', ctx.teacher, { attachmentId })

  const techFail = await ctx.ask(convA, '模拟故障')
  assert.equal(techFail.run.status, 'failed')

  // Verify count is strictly 2 and no excluded items entered
  const gaps = await ctx.listGaps()
  assert.equal(gaps.length, 1)
  const gap = gaps[0]!
  assert.equal(gap.topic, 'consultation')
  assert.equal(gap.gapType, 'missing_policy')
  assert.equal(gap.scope, 'general')
  assert.equal(gap.count, 2)
  assert.equal(gap.status, 'pending')
  assert.equal(gap.revision, 1)

  // 3) Reviewer decisions + version conflict (409)
  const confirmRes = await ctx.decideGap(gap.id, { revision: 1, action: 'confirm' })
  assert.equal(confirmRes.statusCode, 200, confirmRes.body)
  const confirmed = confirmRes.json<WikiGapItem>()
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.revision, 2)

  // Stale revision must return 409 with refresh prompt
  const staleRes = await ctx.decideGap(gap.id, { revision: 1, action: 'resolve' })
  assert.equal(staleRes.statusCode, 409, staleRes.body)
  assert.match(staleRes.json<{ error: { message: string } }>().error.message, /刷新/u)

  const resolveRes = await ctx.decideGap(gap.id, { revision: 2, action: 'resolve' })
  assert.equal(resolveRes.statusCode, 200, resolveRes.body)
  const resolved = resolveRes.json<WikiGapItem>()
  assert.equal(resolved.status, 'resolved')
  assert.equal(resolved.revision, 3)

  // 4) New matching question reopens resolved gap -> pending, count 3, revision bumped
  await ctx.ask(convB, '线上口语测评的标准流程是什么？')
  const reopenedList = await ctx.listGaps()
  assert.equal(reopenedList.length, 1)
  const reopened = reopenedList[0]!
  assert.equal(reopened.status, 'pending')
  assert.equal(reopened.count, 3)
  assert.equal(reopened.revision, 4)

  // Dismiss and verify recurrence also reopens dismissed gap
  const dismissRes = await ctx.decideGap(reopened.id, { revision: 4, action: 'dismiss' })
  assert.equal(dismissRes.statusCode, 200, dismissRes.body)
  assert.equal(dismissRes.json<WikiGapItem>().status, 'dismissed')

  await ctx.ask(convB, '线上口语测评需要提前多久确认？')
  const reopenedAfterDismiss = (await ctx.listGaps())[0]!
  assert.equal(reopenedAfterDismiss.status, 'pending')
  assert.equal(reopenedAfterDismiss.count, 4)
  assert.equal(reopenedAfterDismiss.revision, 6)
})

test('AC-10: 隐私隔离（零原文与零标识、哈希去重键）、模糊项入待核查、私人反馈隔离与删除会话重算', async (t) => {
  const ctx = await setup(t)
  const conv1 = await ctx.createConversation()
  const conv2 = await ctx.createConversation()
  const convAmbiguous = await ctx.createConversation()

  // 1) Ambiguous non-temporary question -> pending_review
  const ambiguousQuestion = '公司现行制度对这项新业务怎么落地？'
  const ambiguousResult = await ctx.ask(convAmbiguous, ambiguousQuestion)
  assert.equal(ambiguousResult.run.status, 'completed')
  assert.equal(ambiguousResult.run.answer?.kind, 'insufficient')

  // 2) PII and ambiguous personal contexts must NEVER be recorded
  const sensitiveQuestions = [
    '学员张三的退费审批怎么走？',
    '手机号 13800138000 的公司现行报销制度标准是什么？',
    '订单号 ORD-20261216 的线上试听现行规定是什么？',
    '我昨天跟家长聊的那个退费现行制度怎么处理？',
    '联系邮箱 parent.secret@example.com 的教务现行规定是什么？',
  ]
  for (const question of sensitiveQuestions) {
    const res = await ctx.ask(conv1, question)
    assert.equal(res.run.status, 'completed')
  }

  // 3) Private feedback stays in private feedback scope, never enters gaps
  const feedbackText = '私人反馈：我希望补充报销细则，不要共享给其他人。'
  const fbRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/feedback',
    headers: ctx.teacher,
    payload: { content: feedbackText, category: 'missing_knowledge', conversationId: conv1 },
  })
  assert.equal(fbRes.statusCode, 201, fbRes.body)

  // 4) Two shared finance gap contributions from two different conversations
  const q1 = '公司现行制度里报销流程和审批标准是什么？'
  const q2 = '教务报销审批的现行规定怎么执行？'
  const r1 = await ctx.ask(conv1, q1)
  await new Promise((resolve) => setTimeout(resolve, 15))
  const r2 = await ctx.ask(conv2, q2)
  assert.equal(r1.run.status, 'completed')
  assert.equal(r1.run.answer?.kind, 'insufficient')
  assert.equal(r2.run.status, 'completed')
  assert.equal(r2.run.answer?.kind, 'insufficient')

  // Verify controlled buckets
  const gaps = await ctx.listGaps()
  const pendingReview = gaps.find((item) => item.topic === 'pending_review')
  const financeGap = gaps.find((item) => item.topic === 'finance')
  assert.ok(pendingReview, '模糊非个人问题应归入待核查类别')
  assert.equal(pendingReview.gapType, 'pending_review')
  assert.equal(pendingReview.count, 1)
  assert.ok(financeGap, '共享财务制度缺口应聚合计数')
  assert.equal(financeGap.count, 2)
  assert.equal(gaps.length, 2, 'PII、个人语境与私人反馈不得产生缺口记录')

  // 5) Inspect raw SQLite tables directly: ZERO raw questions, IDs, PII, or feedback text
  const rawGaps = ctx.db.prepare('SELECT * FROM wiki_gaps').all()
  const rawEvents = ctx.db.prepare('SELECT * FROM wiki_gap_events').all() as Array<Record<string, unknown>>
  const serialized = JSON.stringify({ rawGaps, rawEvents, gaps })

  for (const forbidden of [
    ambiguousQuestion,
    q1,
    q2,
    feedbackText,
    conv1,
    conv2,
    convAmbiguous,
    r1.submission.messageId,
    r2.submission.messageId,
    ctx.teacher['x-workbench-account'],
    ctx.reviewer['x-workbench-account'],
    '张三',
    '13800138000',
    'ORD-20261216',
    'parent.secret@example.com',
  ]) {
    assert.ok(!serialized.includes(forbidden), `缺口存储和接口不得包含敏感原文或原始标识: ${forbidden}`)
  }

  for (const event of rawEvents) {
    assert.match(String(event.dedup_key), /^[0-9a-f]{64}$/u)
    assert.match(String(event.source_ref), /^[0-9a-f]{64}$/u)
    assert.match(String(event.gap_id), /^gap_[0-9a-f]{16}$/u)
  }

  // 6) Delete conv2 -> financeGap count drops from 2 to 1 and lastSeenAt recalculates
  const beforeLastSeen = financeGap.lastSeenAt
  const del2 = await ctx.app.inject({
    method: 'DELETE',
    url: `/api/conversations/${conv2}`,
    headers: ctx.teacher,
  })
  assert.equal(del2.statusCode, 200, del2.body)

  const afterDel2 = await ctx.listGaps()
  const financeAfterDel2 = afterDel2.find((item) => item.topic === 'finance')
  assert.ok(financeAfterDel2)
  assert.equal(financeAfterDel2.count, 1)
  assert.ok(financeAfterDel2.lastSeenAt <= beforeLastSeen)

  // Delete conv1 -> financeGap has 0 remaining contributions and is removed
  const del1 = await ctx.app.inject({
    method: 'DELETE',
    url: `/api/conversations/${conv1}`,
    headers: ctx.teacher,
  })
  assert.equal(del1.statusCode, 200, del1.body)

  const afterDel1 = await ctx.listGaps()
  assert.equal(afterDel1.find((item) => item.topic === 'finance'), undefined)
  assert.equal(afterDel1.length, 1)
  assert.equal(afterDel1[0]?.topic, 'pending_review')
})

test('审核员权限校验、非法参数校验与本人反馈接口不受影响', async (t) => {
  const ctx = await setup(t)
  const conv = await ctx.createConversation()
  const askRes = await ctx.ask(conv, '线上口语测评的现行流程怎么安排？')
  assert.equal(askRes.run.answer?.kind, 'insufficient')

  const [gap] = await ctx.listGaps()
  assert.ok(gap)

  // Unauthenticated -> 401
  const noAuth = await ctx.app.inject({ method: 'GET', url: '/api/wiki/gaps' })
  assert.equal(noAuth.statusCode, 401)

  // Non-reviewer -> 403 on GET and POST
  const teacherGet = await ctx.app.inject({ method: 'GET', url: '/api/wiki/gaps', headers: ctx.teacher })
  assert.equal(teacherGet.statusCode, 403)

  const teacherDecide = await ctx.decideGap(gap.id, { revision: 1, action: 'confirm' }, ctx.teacher)
  assert.equal(teacherDecide.statusCode, 403)

  // Reviewer invalid params -> 400
  const badRev = await ctx.decideGap(gap.id, { revision: 0, action: 'confirm' })
  assert.equal(badRev.statusCode, 400)

  const badAction = await ctx.decideGap(gap.id, { revision: 1, action: 'delete' })
  assert.equal(badAction.statusCode, 400)

  // Unknown id -> 404
  const notFound = await ctx.decideGap('gap_0000000000000000', { revision: 1, action: 'confirm' })
  assert.equal(notFound.statusCode, 404)

  // Non-reviewer's own feedback API remains unaffected
  const fbCreate = await ctx.app.inject({
    method: 'POST',
    url: '/api/feedback',
    headers: ctx.teacher,
    payload: { content: '本人反馈正常写入', category: 'other' },
  })
  assert.equal(fbCreate.statusCode, 201)
  const fbList = await ctx.app.inject({ method: 'GET', url: '/api/feedback', headers: ctx.teacher })
  assert.equal(fbList.statusCode, 200)
  assert.equal(fbList.json<{ items: unknown[] }>().items.length, 1)
})

test('AC-12: 缺口采集失败不阻断答复；关闭开关重启保留历史且删会话仍重算', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wiki-gaps-w3-'))
  const dbPath = join(dir, 'workbench.sqlite')

  try {
    // Phase 1: W3 enabled -> record 2 gaps + verify capture failure does not break answer
    const db1 = openDatabase(dbPath)
    let ctx1: Awaited<ReturnType<typeof setup>> | undefined
    let conv1 = ''
    let conv2 = ''
    let teacherHeaders: AuthHeaders
    try {
      ctx1 = await setup(t, { db: db1, closeDb: false, wikiEnabled: true, wikiOrganizationEnabled: true })
      teacherHeaders = ctx1.teacher
      conv1 = await ctx1.createConversation(teacherHeaders)
      conv2 = await ctx1.createConversation(teacherHeaders)

      const first = await ctx1.ask(conv1, '公司现行制度里报销流程的标准是什么？', teacherHeaders)
      const second = await ctx1.ask(conv2, '教务报销审批的现行规定怎么执行？', teacherHeaders)
      assert.equal(first.run.answer?.kind, 'insufficient')
      assert.equal(second.run.answer?.kind, 'insufficient')
      assert.equal((await ctx1.listGaps()).find((item) => item.topic === 'finance')?.count, 2)

      // Simulate gap capture write failure via SQLite trigger -> answer MUST still complete!
      db1.exec(`
        CREATE TRIGGER fail_gap_capture BEFORE INSERT ON wiki_gap_events
        BEGIN
          SELECT RAISE(ABORT, 'simulated gap capture failure');
        END;
      `)
      const resilient = await ctx1.ask(conv1, '线上口语测评的现行流程怎么安排？', teacherHeaders)
      assert.equal(resilient.run.status, 'completed', '缺口采集异常绝不能导致答复失败')
      assert.equal(resilient.run.answer?.kind, 'insufficient')
      db1.exec('DROP TRIGGER fail_gap_capture')
    } finally {
      await ctx1?.app.close()
      db1.close()
    }

    // Phase 2: Restart with wikiOrganizationEnabled = false -> no new captures, history kept, deletion still recalculates
    const db2 = openDatabase(dbPath)
    let ctx2: Awaited<ReturnType<typeof setup>> | undefined
    try {
      ctx2 = await setup(t, { db: db2, closeDb: false, wikiEnabled: true, wikiOrganizationEnabled: false })
      const conv3 = await ctx2.createConversation(ctx2.teacher)
      const offRun = await ctx2.ask(conv3, '教务报销凭证的现行规定是什么？', ctx2.teacher)
      assert.equal(offRun.run.status, 'completed')
      assert.equal(offRun.run.answer?.kind, 'insufficient')

      // Count must still be 2 (no new capture while disabled)
      const countBeforeDelete = db2.prepare(
        "SELECT occurrence_count AS count FROM wiki_gaps WHERE topic = 'finance'",
      ).get() as { count: number } | undefined
      assert.equal(countBeforeDelete?.count, 2)

      // Delete conv2 while flag is disabled -> contribution MUST still be removed and count recalculated to 1!
      const delRes = await ctx2.app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conv2}`,
        headers: ctx2.teacher,
      })
      assert.equal(delRes.statusCode, 200, delRes.body)

      const countAfterDelete = db2.prepare(
        "SELECT occurrence_count AS count FROM wiki_gaps WHERE topic = 'finance'",
      ).get() as { count: number } | undefined
      assert.equal(countAfterDelete?.count, 1, '关闭 W3 开关后删除会话仍须同步移除贡献并重算')
    } finally {
      await ctx2?.app.close()
      db2.close()
    }

    // Phase 3: Re-enable W3 -> verify recalculated history is cleanly visible via API
    const db3 = openDatabase(dbPath)
    let ctx3: Awaited<ReturnType<typeof setup>> | undefined
    try {
      ctx3 = await setup(t, { db: db3, closeDb: false, wikiEnabled: true, wikiOrganizationEnabled: true })
      const items = await ctx3.listGaps()
      const finance = items.find((item) => item.topic === 'finance')
      assert.ok(finance)
      assert.equal(finance.count, 1)
    } finally {
      await ctx3?.app.close()
      db3.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('W3.3 加固：保守采集排除闲聊跑题、个人材料、leader_script 及含 previousAttachment 的附件追问', async (t) => {
  const syntheticAgent: AgentAdapter = {
    async generate(input) {
      if (input.question.includes('话术引用')) {
        return {
          kind: 'insufficient',
          title: '现有资料不足',
          steps: ['仅找到主管话术，缺少正式制度。'],
          referenceIds: [],
        }
      }
      return {
        kind: 'insufficient',
        title: '现有资料不足',
        steps: ['现有资料无法确认该问题。'],
        referenceIds: [],
      }
    },
  }

  const ctx = await setup(t, { agent: syntheticAgent })
  const convCasual = await ctx.createConversation()
  const convPersonal = await ctx.createConversation()
  const convScript = await ctx.createConversation()
  const convAttach = await ctx.createConversation()
  const convPolicy = await ctx.createConversation()

  // 1) Irrelevant casual queries & ambiguous non-policy digressions must NOT be captured
  for (const question of [
    '今天天气怎么样？',
    '推荐一部周末看的电影',
    '帮我写一首关于春天的诗',
    'Python 怎么写冒泡排序？',
    '这项新东西怎么弄？',
  ]) {
    const res = await ctx.ask(convCasual, question)
    assert.equal(res.run.status, 'completed')
    assert.equal(res.run.answer?.kind, 'insufficient')
  }
  assert.equal((await ctx.listGaps()).length, 0, '闲聊与无共享制度信号的跑题提问不得入缺口')

  // 2) Tightened personal material & private context checks
  for (const question of [
    '我上传的个人资料里关于退费的规定是什么？',
    '我整理的本地文档里口语测评流程怎么走？',
    '个人知识库里有没有报销标准？',
    '我跟家长沟通时退费标准怎么执行？',
  ]) {
    const res = await ctx.ask(convPersonal, question)
    assert.equal(res.run.status, 'completed')
  }
  assert.equal((await ctx.listGaps()).length, 0, '个人材料与私域语境提问不得入缺口')

  // 3) leader_script queries & leader_script citation answers must be excluded
  for (const question of [
    '主管话术库里关于试听异议的口径是什么？',
    '把这段原话提炼话术草稿怎么处理？',
    '线上口语测评话术引用怎么安排？',
  ]) {
    const res = await ctx.ask(convScript, question)
    assert.equal(res.run.status, 'completed')
  }
  assert.equal((await ctx.listGaps()).length, 0, '话术库与话术引用回答不得入缺口')

  // 4) Attachment turn + follow-ups relying on previousAttachment (even if answer omits attachmentEvidence)
  const uploadRes = await ctx.app.inject({
    method: 'POST',
    url: `/api/conversations/${convAttach}/attachments?fileName=case.txt`,
    headers: { ...ctx.teacher, 'content-type': 'application/octet-stream' },
    payload: Buffer.from('线上口语测评申请截图文字', 'utf8'),
  })
  assert.equal(uploadRes.statusCode, 201, uploadRes.body)
  const { attachmentId } = uploadRes.json<{ attachmentId: string }>()
  await ctx.ask(convAttach, '线上口语测评按这个附件怎么安排？', ctx.teacher, { attachmentId })
  assert.equal((await ctx.listGaps()).length, 0, '带附件首轮不得入缺口')

  for (const followUp of [
    '这个附件里的退费流程怎么走？',
    '线上',
    '再详细说说',
    '里面提到的审批标准是什么？',
  ]) {
    const res = await ctx.ask(convAttach, followUp)
    assert.equal(res.run.status, 'completed')
    assert.equal(res.run.answer?.kind, 'insufficient')
    assert.equal((await ctx.listGaps()).length, 0, `附件追问不得入缺口: ${followUp}`)
  }

  assert.equal((await ctx.listGaps()).length, 0, '闲聊、个人材料、话术库及附件追问均不得入缺口')

  // 5) Genuine ambiguous shared policy question enters pending_review
  const ambiguousPolicy = await ctx.ask(convPolicy, '公司现行制度对这项跨部门新业务怎么落地？')
  assert.equal(ambiguousPolicy.run.status, 'completed')
  assert.equal(ambiguousPolicy.run.answer?.kind, 'insufficient')

  const gaps = await ctx.listGaps()
  assert.equal(gaps.length, 1)
  assert.equal(gaps[0]?.topic, 'pending_review')
  assert.equal(gaps[0]?.gapType, 'pending_review')
  assert.equal(gaps[0]?.scope, 'general')
  assert.equal(gaps[0]?.count, 1)

  // 6) Independent new shared policy question in the same attachment conversation MUST still be counted,
  // while a subsequent implicit reference after the disconnected topic must remain excluded.
  const independentShared = await ctx.ask(convAttach, '公司现行制度里报销流程和审批标准是什么？')
  assert.equal(independentShared.run.status, 'completed')
  assert.equal(independentShared.run.answer?.kind, 'insufficient')

  const afterIndependent = await ctx.listGaps()
  assert.equal(afterIndependent.length, 2, '同一会话中的独立新共享制度问题应正常计入缺口')
  const financeGap = afterIndependent.find((item) => item.topic === 'finance')
  assert.ok(financeGap)
  assert.equal(financeGap.gapType, 'missing_policy')
  assert.equal(financeGap.scope, 'general')
  assert.equal(financeGap.count, 1)

  const implicitAfterTopicSwitch = await ctx.ask(convAttach, '其中提到的审批标准是什么？')
  assert.equal(implicitAfterTopicSwitch.run.status, 'completed')
  assert.equal(implicitAfterTopicSwitch.run.answer?.kind, 'insufficient')

  const afterImplicit = await ctx.listGaps()
  assert.equal(afterImplicit.length, 2, '切换主题后仍依赖前序附件上下文的隐式指代不得入缺口')
  assert.equal(afterImplicit.find((item) => item.topic === 'finance')?.count, 1)
  assert.equal(afterImplicit.find((item) => item.topic === 'pending_review')?.count, 1)
})

test('W3.3 加固：WikiGapStore.close() 释放同一 DatabaseSync 实例的 WeakMap 且不影响新实例', (t) => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())

  const workbench = new WorkbenchStore(db)
  const sessionId = randomUUID()
  const convId = randomUUID()
  workbench.createSession(sessionId)
  workbench.createConversation(sessionId, convId)

  const completeInsufficient = (question: string, extraAnswer: Partial<Answer> = {}) => {
    const { submission } = workbench.submit(sessionId, convId, randomUUID(), question)
    const answer: Answer = {
      id: randomUUID(),
      kind: 'insufficient',
      title: '现有资料不足',
      steps: ['现有资料无法确认这项教务处理办法。'],
      citations: [],
      ...extraAnswer,
    }
    return workbench.complete(submission.runId, answer, [])
  }

  const store1 = new WikiGapStore(db)
  completeInsufficient('公司现行制度里报销流程的标准是什么？')
  assert.equal(store1.list().find((item) => item.topic === 'finance')?.count, 1)

  // Close store1 while keeping the same DatabaseSync open (simulating app.close() -> org disabled)
  store1.close()
  completeInsufficient('教务报销审批的现行规定怎么执行？')
  assert.equal(
    store1.list().find((item) => item.topic === 'finance')?.count,
    1,
    'close() 后同一 DatabaseSync 实例不得继续采集缺口',
  )

  // Direct citation with category = leader_script is also excluded when a new store is active
  const store2 = new WikiGapStore(db)
  // Closing stale store1 again must NOT detach active store2
  store1.close()

  completeInsufficient('线上口语测评的现行流程怎么安排？', {
    citations: [
      {
        documentId: 'script-1',
        version: 'v1',
        passageId: 'p1',
        title: '主管话术',
        section: '常见异议',
        status: 'reviewed',
        category: 'leader_script',
        visibility: 'team',
      },
    ],
  })
  assert.equal(store2.list().find((item) => item.topic === 'consultation'), undefined)

  completeInsufficient('教务报销凭证的现行规定是什么？')
  assert.equal(
    store2.list().find((item) => item.topic === 'finance')?.count,
    2,
    '旧实例 close() 不得误解绑新激活的 WikiGapStore',
  )

  store2.close()
})

test('W3.3 加固：明显排除的轮次不触发历史回答 JSON 解析', (t) => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())

  const workbench = new WorkbenchStore(db)
  const gapStore = new WikiGapStore(db)
  t.after(() => gapStore.close())

  const sessionId = randomUUID()
  const convId = randomUUID()
  workbench.createSession(sessionId)
  workbench.createConversation(sessionId, convId)

  // Seed several earlier turns in the conversation
  for (let i = 0; i < 4; i += 1) {
    const { submission } = workbench.submit(sessionId, convId, randomUUID(), `第 ${i + 1} 轮普通问候`)
    workbench.complete(submission.runId, {
      id: randomUUID(),
      kind: 'conversation',
      conversationMode: 'social',
      title: '对话答复',
      steps: ['你好'],
      citations: [],
    }, [])
  }

  const excludedQuestions = [
    '今天天气怎么样？',
    '我上传的个人资料里退费怎么走？',
    '主管话术库里的试听口径是什么？',
    '这个附件里的报销流程怎么走？',
  ]

  const originalParse = JSON.parse
  t.after(() => {
    JSON.parse = originalParse
  })

  for (const question of excludedQuestions) {
    const { submission } = workbench.submit(sessionId, convId, randomUUID(), question)
    const answer: Answer = {
      id: randomUUID(),
      kind: 'insufficient',
      title: '现有资料不足',
      steps: ['现有资料无法确认。'],
      citations: [],
    }
    const run: Run = {
      id: submission.runId,
      conversationId: convId,
      messageId: submission.messageId,
      status: 'completed',
      sequence: 1,
      text: '',
      answer,
    }
    let parseCalls = 0
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls += 1
      return originalParse(...args)
    }) as typeof JSON.parse
    try {
      gapStore.captureCompletedRun(run, answer)
    } finally {
      JSON.parse = originalParse
    }
    assert.equal(parseCalls, 0, `明显排除的提问不应解析历史回答: ${question}`)
    workbench.complete(submission.runId, answer, [])
  }

  assert.equal(gapStore.list().length, 0)
})

test('W3.3 加固：缺口桶删除后重建生成新随机 ID，阻止旧决策误生效', async (t) => {
  const ctx = await setup(t)
  const conv1 = await ctx.createConversation()
  const conv2 = await ctx.createConversation()

  const first = await ctx.ask(conv1, '公司现行制度里报销流程和审批标准是什么？')
  assert.equal(first.run.status, 'completed')
  assert.equal(first.run.answer?.kind, 'insufficient')

  const [oldGap] = await ctx.listGaps()
  assert.ok(oldGap)
  assert.equal(oldGap.topic, 'finance')
  assert.equal(oldGap.revision, 1)

  // Delete conv1 -> bucket count drops to 0 and row is removed
  const delRes = await ctx.app.inject({
    method: 'DELETE',
    url: `/api/conversations/${conv1}`,
    headers: ctx.teacher,
  })
  assert.equal(delRes.statusCode, 200, delRes.body)
  assert.equal((await ctx.listGaps()).length, 0)

  // Recreate the same (finance, missing_policy, general) bucket from conv2
  const second = await ctx.ask(conv2, '教务报销审批的现行规定怎么执行？')
  assert.equal(second.run.status, 'completed')
  assert.equal(second.run.answer?.kind, 'insufficient')

  const [newGap] = await ctx.listGaps()
  assert.ok(newGap)
  assert.equal(newGap.topic, 'finance')
  assert.equal(newGap.revision, 1)
  assert.match(newGap.id, /^gap_[0-9a-f]{16}$/u)
  assert.notEqual(newGap.id, oldGap.id, '删除后重建的缺口桶必须分配新的随机 ID')
  assert.ok(!newGap.id.includes(conv2) && !newGap.id.includes(second.submission.messageId))

  // Stale decision targeting oldGap.id with revision 1 MUST fail with 404
  const staleDecision = await ctx.decideGap(oldGap.id, { revision: 1, action: 'confirm' })
  assert.equal(staleDecision.statusCode, 404, staleDecision.body)

  // Recreated bucket remains untouched (still pending, revision 1)
  const [stillPending] = await ctx.listGaps()
  assert.equal(stillPending?.id, newGap.id)
  assert.equal(stillPending?.status, 'pending')
  assert.equal(stillPending?.revision, 1)

  // Fresh decision with newGap.id succeeds
  const freshDecision = await ctx.decideGap(newGap.id, { revision: 1, action: 'confirm' })
  assert.equal(freshDecision.statusCode, 200, freshDecision.body)
  assert.equal(freshDecision.json<WikiGapItem>().status, 'confirmed')
})
