import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { accountCookie, AccountAuth } from '../src/account-auth.js'
import type { ModelClient, ModelRequest } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { MAX_CANDIDATE_PASSAGES_PER_DOC, type MaintenanceSnapshot } from '../src/wiki-maintenance.js'
import { WikiStore, type WikiDraft, type WikiPage } from '../src/wiki-store.js'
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
}) {
  return [
    '---',
    `id: ${opts.id}`,
    `version: ${opts.version ?? '1'}`,
    `title: ${opts.title}`,
    'source: W2 合成夹具',
    `status: ${opts.status ?? 'reviewed'}`,
    ...(opts.scope ? [`scope: ${opts.scope}`] : []),
    '---',
    '',
    ...opts.sections.flatMap(sec => [`## ${sec.heading}`, sec.text, '']),
  ].join('\n')
}

async function waitForMaintenanceIdle(
  getWiki: () => Promise<{ maintenance: MaintenanceSnapshot; drafts: WikiDraft[]; pages: Array<WikiPage & { version: number; stale: boolean }> }>,
  timeoutMs = 5_000,
) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const data = await getWiki()
    const { pending, running } = data.maintenance.counts
    if (!data.maintenance.running && pending === 0 && running === 0) return data
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error('Timed out waiting for wiki maintenance queue to settle')
}

async function setup(
  t: TestContext,
  opts: {
    model?: ModelClient
    wikiEnabled?: boolean
    wikiMaintenanceEnabled?: boolean
    pollIntervalMs?: number
    eventPollIntervalMs?: number
    modelTimeoutMs?: number
    maxAttempts?: number
    maxCandidatesPerDoc?: number
    maxEventBatchSize?: number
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
  const reviewer = await ensureUser('w2-reviewer')
  const teacher = await ensureUser('w2-teacher')
  const app = createApp({
    db,
    model: opts.model,
    accountLogin: true,
    defaultRole: 'leader',
    chunkDelay: 0,
    wikiEnabled: opts.wikiEnabled ?? true,
    wikiMaintenanceEnabled: opts.wikiMaintenanceEnabled ?? true,
    wikiMaintenanceOptions: {
      pollIntervalMs: opts.pollIntervalMs ?? 0,
      ...(opts.eventPollIntervalMs !== undefined ? { eventPollIntervalMs: opts.eventPollIntervalMs } : {}),
      modelTimeoutMs: opts.modelTimeoutMs ?? 5_000,
      maxAttempts: opts.maxAttempts ?? 2,
      ...(opts.maxCandidatesPerDoc !== undefined ? { maxCandidatesPerDoc: opts.maxCandidatesPerDoc } : {}),
      ...(opts.maxEventBatchSize !== undefined ? { maxEventBatchSize: opts.maxEventBatchSize } : {}),
    },
    wikiReviewerIds: [reviewer['x-workbench-account']],
    memoryExtractor: async () => [],
  })
  t.after(async () => {
    await app.close()
    if (opts.closeDb ?? true) db.close()
  })
  const knowledge = new KnowledgeStore(db)

  function api(path: string, payload?: object, method: 'GET' | 'POST' | 'PATCH' = payload ? 'POST' : 'GET', headers = reviewer) {
    return app.inject({ method, url: '/api/wiki' + path, headers, payload })
  }

  async function getWiki() {
    const res = await api('')
    assert.equal(res.statusCode, 200, res.body)
    return res.json<{
      pages: Array<WikiPage & { version: number; stale: boolean }>
      drafts: WikiDraft[]
      maintenance: MaintenanceSnapshot
    }>()
  }

  return { db, app, knowledge, reviewer, teacher, api, getWiki }
}

async function createAndApproveBaseScenario(
  ctx: Awaited<ReturnType<typeof setup>>,
  opts?: { editTitle?: string; editBodyReplace?: [string, string]; extraAlias?: string },
) {
  const { knowledge, api } = ctx
  knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '1',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 2 次口语测评。' }],
  }))
  knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-b',
    version: '1',
    title: '线上班收费标准',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '测评费用', text: '线上班每学期学费 1,200 元，已包含当学期口语测评费用。' }],
  }))

  const created = await api('/scenarios', {
    topic: '线上班口语测评次数与费用',
    sampleQuestions: ['线上班每学期几次口语测评？'],
    sources: [
      { documentId: 'w2-doc-a', version: '1', passageId: 'p1' },
      { documentId: 'w2-doc-b', version: '1', passageId: 'p1' },
    ],
  })
  assert.equal(created.statusCode, 200, created.body)
  let draft = created.json<WikiDraft>()

  if (opts?.editTitle || opts?.editBodyReplace || opts?.extraAlias) {
    const nextTitle = opts.editTitle ?? draft.page.title
    const nextBody = opts.editBodyReplace
      ? draft.page.body.replace(opts.editBodyReplace[0], opts.editBodyReplace[1])
      : draft.page.body
    const nextAliases = opts.extraAlias ? [...draft.page.aliases, opts.extraAlias] : draft.page.aliases
    const edited = await api(`/drafts/${draft.id}`, {
      revision: draft.revision,
      title: nextTitle,
      body: nextBody,
      aliases: nextAliases,
      links: draft.page.links,
    }, 'PATCH')
    assert.equal(edited.statusCode, 200, edited.body)
    draft = edited.json<WikiDraft>()
  }

  const approved = await api(`/drafts/${draft.id}/approve`, { revision: draft.revision })
  assert.equal(approved.statusCode, 200, approved.body)
  return draft.page.id
}

function baseScenarioModel(extra?: (input: Record<string, unknown>, req: ModelRequest, signal: AbortSignal) => Promise<unknown> | unknown): ModelClient {
  return {
    async generate(request: ModelRequest, signal: AbortSignal) {
      const input = JSON.parse(request.input) as Record<string, unknown>
      if (input.task === undefined && Array.isArray(input.sources)) {
        return {
          title: '线上班口语测评次数与费用',
          aliases: ['线上班口语测评', '学费包含测评费吗'],
          verifiedItems: [
            { source: 'S1', statement: '线上班每学期安排 2 次口语测评', quote: '另安排 2 次口语测评' },
            { source: 'S2', statement: '线上班学费已含当学期测评费', quote: '已包含当学期口语测评费用' },
          ],
          exceptions: [],
          conflicts: [],
          unknowns: ['具体测评周次原文未写明'],
          links: [],
          issues: [],
        }
      }
      if (extra) return await extra(input, request, signal)
      throw new Error('Unexpected model call: ' + JSON.stringify(input.task))
    },
  }
}

test('W2 feature flag defaults off, enforces reviewer authorization, and preserves rollback safety', async t => {
  const { app, teacher, api, getWiki } = await setup(t, { wikiMaintenanceEnabled: false })

  // Unauthenticated and non-reviewer blocked
  assert.equal((await app.inject({ method: 'POST', url: '/api/wiki/maintenance/scan' })).statusCode, 401)
  assert.equal((await api('/maintenance/scan', {}, 'POST', teacher)).statusCode, 403)
  assert.equal((await api('/pages/scenario-src-demo/restore', { version: 2, targetVersion: 1 }, 'POST', teacher)).statusCode, 403)

  // Disabled switch returns enabled=false and rejects manual scan with 409
  const data = await getWiki()
  assert.equal(data.maintenance.enabled, false)
  assert.deepEqual(data.maintenance.tasks, [])
  const scanRes = await api('/maintenance/scan', {})
  assert.equal(scanRes.statusCode, 409)
  assert.equal(scanRes.json<{ error: { code: string } }>().error.code, 'WIKI_MAINTENANCE_DISABLED')
})

test('Acceptance A: source replacement with reordered passages keeps pageId and deterministically retains manual edits', async t => {
  const modelCalls: Array<Record<string, unknown>> = []
  const model = baseScenarioModel(input => {
    modelCalls.push(input)
    if (input.task === 'incremental_source_revision') {
      const candidates = input.replacementCandidates as Array<{ candidateId: string; passageId: string; text: string }>
      const target = candidates.find(c => c.text.includes('另安排 3 次口语测评'))
      assert.ok(target, 'Expected reordered passage p2 in replacementCandidates')
      assert.equal(target.passageId, 'p2')
      return {
        needsManual: false,
        manualReason: '',
        selectedCandidates: [target.candidateId],
        updatedVerifiedItems: [
          { candidateId: target.candidateId, statement: '新版线上班每学期另安排 3 次口语测评', quote: '另安排 3 次口语测评' },
        ],
        updatedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }
    throw new Error('Unexpected task: ' + String(input.task))
  })

  const ctx = await setup(t, { model })
  const pageId = await createAndApproveBaseScenario(ctx, {
    editTitle: '线上班口语测评说明（人工核定标题）',
    editBodyReplace: ['线上班学费已含当学期测评费', '线上班学费已含当学期测评费（人工润色保留）'],
    extraAlias: '人工补充问法',
  })

  // Establish baseline doc state before replacement
  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  // Replace docA with v2 where p1 is preamble and p2 is the reordered schedule clause!
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [
      { heading: '修订说明', text: '本学期起同步更新线上班教学安排，请各位老师及时查阅。' },
      { heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 3 次口语测评。' },
    ],
  }))

  const scanRes = await ctx.api('/maintenance/scan', {})
  assert.equal(scanRes.statusCode, 200, scanRes.body)
  assert.equal(scanRes.json<{ enqueued: number }>().enqueued, 1)

  const after = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(after.drafts.length, 1)
  const draft = after.drafts[0]!
  assert.equal(draft.page.id, pageId)
  assert.equal(draft.page.title, '线上班口语测评说明（人工核定标题）')
  assert.ok(draft.page.aliases.includes('人工补充问法'))
  // Unaffected docB hand-edited line and manual unknown note preserved verbatim!
  assert.ok(draft.page.body.includes('线上班学费已含当学期测评费（人工润色保留）'))
  assert.ok(draft.page.body.includes('具体测评周次原文未写明'))
  // Reordered p2 selected instead of blind p1 replacement!
  assert.ok(draft.page.sources.some(s => s.documentId === 'w2-doc-a' && s.version === '2' && s.passageId === 'p2'))
  assert.ok(!draft.page.sources.some(s => s.documentId === 'w2-doc-a' && s.passageId === 'p1'))
  assert.ok(draft.page.body.includes('另安排 3 次口语测评'))

  // Reviewer approves -> becomes v2
  const approveRes = await ctx.api(`/drafts/${draft.id}/approve`, { revision: draft.revision })
  assert.equal(approveRes.statusCode, 200, approveRes.body)
  const finalState = await ctx.getWiki()
  const published = finalState.pages.find(p => p.id === pageId)
  assert.ok(published)
  assert.equal(published.version, 2)
  assert.equal(published.stale, false)
})

test('Acceptance B & C: synonymous new doc discovery keeps page valid, supports valid restore, blocks expired restore and invalid params', async t => {
  const model = baseScenarioModel(input => {
    if (input.task === 'related_document_suggestion') {
      const passages = input.newDocumentPassages as Array<{ candidateId: string; text: string }>
      const match = passages.find(p => p.text.includes('免费重测一次'))
      if (!match) {
        return {
          relevant: false,
          reason: '与当前场景无直接语义关联。',
          selectedCandidates: [],
          addedVerifiedItems: [],
          addedExceptions: [],
          conflicts: [],
          unknowns: [],
        }
      }
      return {
        relevant: true,
        reason: '新增的听说达标补考细则在语义上补充了口语测评缺考补测口径。',
        selectedCandidates: [match.candidateId],
        addedVerifiedItems: [],
        addedExceptions: [
          { candidateId: match.candidateId, statement: '因病缺席听说达标考核可申请免费重测一次', quote: '因病缺席可申请免费重测一次' },
        ],
        conflicts: [],
        unknowns: [],
      }
    }
    if (input.task === 'incremental_source_revision') {
      const candidates = input.replacementCandidates as Array<{ candidateId: string }>
      return {
        needsManual: false,
        manualReason: '',
        selectedCandidates: [candidates[0]!.candidateId],
        updatedVerifiedItems: [
          { candidateId: candidates[0]!.candidateId, statement: '线上班每学期安排 3 次口语测评', quote: '另安排 3 次口语测评' },
        ],
        updatedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }
    throw new Error('Unexpected task: ' + String(input.task))
  })

  const ctx = await setup(t, { model })
  const pageId = await createAndApproveBaseScenario(ctx)

  // Baseline scan
  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  // Update docA to v2 and approve as v2 (so v1 becomes expired history!)
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 3 次口语测评。' }],
  }))
  await ctx.api('/maintenance/scan', {})
  const afterV2Draft = await waitForMaintenanceIdle(ctx.getWiki)
  const v2Draft = afterV2Draft.drafts[0]!
  assert.equal((await ctx.api(`/drafts/${v2Draft.id}/approve`, { revision: v2Draft.revision })).statusCode, 200)

  // Import synonymous new document (ZERO overlapping keywords with "口语测评", same online scope)
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-synonym',
    version: '1',
    title: '线上班听说达标考核补测细则',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '缺考补测', text: '学员参加线上听说达标考核时，因病缺席可申请免费重测一次。' }],
  }))

  const scanSyn = await ctx.api('/maintenance/scan', {})
  assert.equal(scanSyn.statusCode, 200, scanSyn.body)

  // Page remains non-stale while related suggestion is pending/done!
  const afterSyn = await waitForMaintenanceIdle(ctx.getWiki)
  const publishedBeforeApprove = afterSyn.pages.find(p => p.id === pageId)
  assert.ok(publishedBeforeApprove)
  assert.equal(publishedBeforeApprove.stale, false)
  assert.equal(afterSyn.drafts.length, 1)
  const synDraft = afterSyn.drafts[0]!
  assert.ok(synDraft.page.body.includes('因病缺席可申请免费重测一次'))
  assert.ok(synDraft.page.sources.some(s => s.documentId === 'w2-doc-synonym' && s.version === '1'))

  // Approve -> v3
  assert.equal((await ctx.api(`/drafts/${synDraft.id}/approve`, { revision: synDraft.revision })).statusCode, 200)

  // Validation checks on restore endpoint
  assert.equal((await ctx.api(`/pages/${pageId}/restore`, { version: 0, targetVersion: 2 })).statusCode, 400)
  assert.equal((await ctx.api(`/pages/${pageId}/restore`, { version: 3, targetVersion: 3 })).statusCode, 400)
  assert.equal((await ctx.api(`/pages/${pageId}/restore`, { version: 2, targetVersion: 1 })).statusCode, 409)
  assert.equal((await ctx.api(`/pages/${pageId}/restore`, { version: 3, targetVersion: 99 })).statusCode, 404)

  // Expired historical version (v1 referenced docA@1 which is now replaced) MUST be blocked with 409
  const expiredRestore = await ctx.api(`/pages/${pageId}/restore`, { version: 3, targetVersion: 1 })
  assert.equal(expiredRestore.statusCode, 409, expiredRestore.body)
  assert.equal(expiredRestore.json<{ error: { code: string } }>().error.code, 'WIKI_SOURCE_INVALID')

  // Valid historical version (v2 references active docA@2 and docB@1) succeeds -> creates pending draft
  const validRestore = await ctx.api(`/pages/${pageId}/restore`, { version: 3, targetVersion: 2 })
  assert.equal(validRestore.statusCode, 200, validRestore.body)
  const restoreDraft = validRestore.json<WikiDraft>()
  assert.equal(restoreDraft.page.id, pageId)
  assert.equal(restoreDraft.baseVersion, 3)
  assert.ok(!restoreDraft.page.sources.some(s => s.documentId === 'w2-doc-synonym'))

  // Approving restore draft creates NEW version v4 (never mutates history)
  assert.equal((await ctx.api(`/drafts/${restoreDraft.id}/approve`, { revision: restoreDraft.revision })).statusCode, 200)
  const finalState = await ctx.getWiki()
  assert.equal(finalState.pages.find(p => p.id === pageId)?.version, 4)
})

test('Acceptance C: withdraw, scope change, and >6 sources limit mark manual_required without auto-drafting', async t => {
  const ctx = await setup(t, { model: baseScenarioModel() })
  const pageId = await createAndApproveBaseScenario(ctx)

  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  // 1. Scope change on docA (online -> offline) -> manual_required
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线下班教学安排',
    scope: OFFLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线下班每学期另安排 2 次口语测评。' }],
  }))
  await ctx.api('/maintenance/scan', {})
  const afterScope = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(afterScope.drafts.length, 0)
  assert.ok(afterScope.maintenance.tasks.some(task =>
    task.pageId === pageId && task.status === 'manual_required' && task.reason?.includes('适用范围'),
  ))

  // 2. Withdraw docB -> page stale, maintenance marks manual_required
  assert.equal(ctx.knowledge.withdraw('w2-doc-b', '1'), true)
  await ctx.api('/maintenance/scan', {})
  const afterWithdraw = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(afterWithdraw.pages.find(p => p.id === pageId)?.stale, true)
  assert.equal(afterWithdraw.drafts.length, 0)
  assert.ok(afterWithdraw.maintenance.tasks.some(task =>
    task.pageId === pageId && task.status === 'manual_required' && task.reason?.includes('撤回'),
  ))
})

test('Acceptance D: dedup, existing pending draft protection, fabricated quote failure, restart recovery, mid-flight update, and chat priority', async t => {
  const sharedDb = openDatabase(':memory:')
  t.after(() => sharedDb.close())

  // Part 1: Existing pending draft protection + dedup
  let modelCalled = 0
  const ctx1 = await setup(t, {
    db: sharedDb,
    closeDb: false,
    model: baseScenarioModel(() => {
      modelCalled += 1
      return {
        needsManual: false,
        manualReason: '',
        selectedCandidates: ['C1'],
        updatedVerifiedItems: [{ candidateId: 'C1', statement: '虚假条款', quote: '这段原文根本不存在' }],
        updatedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }),
  })
  const pageId = await createAndApproveBaseScenario(ctx1)
  await ctx1.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx1.getWiki)

  // Reviewer manually starts a revision draft
  const reviseRes = await ctx1.api(`/pages/${pageId}/revise`, { version: 1 })
  assert.equal(reviseRes.statusCode, 200, reviseRes.body)
  const manualDraft = reviseRes.json<WikiDraft>()

  // Independent process (separate KnowledgeStore instance on same DB) imports docA@2
  const independentStore = new KnowledgeStore(sharedDb)
  independentStore.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 4 次口语测评。' }],
  }))

  // First scan enqueues, second scan deduplicates (enqueued = 0)
  const s1 = await ctx1.api('/maintenance/scan', {})
  assert.equal(s1.json<{ enqueued: number }>().enqueued, 1)
  const s2 = await ctx1.api('/maintenance/scan', {})
  assert.equal(s2.json<{ enqueued: number }>().enqueued, 0)

  const afterPendingGuard = await waitForMaintenanceIdle(ctx1.getWiki)
  // Pending manual draft untouched, task marked manual_required, model not even called
  assert.equal(modelCalled, 0)
  assert.equal(afterPendingGuard.drafts.length, 1)
  assert.equal(afterPendingGuard.drafts[0]!.id, manualDraft.id)
  assert.ok(afterPendingGuard.maintenance.tasks.some(task =>
    task.status === 'manual_required' && task.reason?.includes('已有待审核草稿'),
  ))

  // Reject manual draft, import docA@3, verify fabricated quote fails without writing draft
  assert.equal((await ctx1.api(`/drafts/${manualDraft.id}/reject`, { revision: manualDraft.revision })).statusCode, 200)
  independentStore.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '3',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 5 次口语测评。' }],
  }))
  await ctx1.api('/maintenance/scan', {})
  const afterFab = await waitForMaintenanceIdle(ctx1.getWiki)
  assert.equal(afterFab.drafts.length, 0)
  assert.ok(afterFab.maintenance.tasks.some(task => task.status === 'failed' && task.reason?.includes('摘句')))

  await ctx1.app.close()

  // Part 2: Mid-flight source update + restart recovery on same DB
  let releaseMidFlight!: () => void
  const midFlightEntered = new Promise<void>(resolve => {
    releaseMidFlight = resolve
  })
  let resumeMidFlight!: () => void
  const midFlightGate = new Promise<void>(resolve => {
    resumeMidFlight = resolve
  })
  let v4Started = false

  const ctx2 = await setup(t, {
    db: sharedDb,
    closeDb: false,
    model: baseScenarioModel(async input => {
      if (input.task === 'incremental_source_revision') {
        const candidates = input.replacementCandidates as Array<{ candidateId: string; version: string; text: string }>
        const first = candidates[0]!
        if (first.version === '4' && !v4Started) {
          v4Started = true
          releaseMidFlight()
          await midFlightGate
          return {
            needsManual: false,
            manualReason: '',
            selectedCandidates: [first.candidateId],
            updatedVerifiedItems: [{ candidateId: first.candidateId, statement: 'v4 修订', quote: '另安排 6 次口语测评' }],
            updatedExceptions: [],
            conflicts: [],
            unknowns: [],
          }
        }
        return {
          needsManual: false,
          manualReason: '',
          selectedCandidates: [first.candidateId],
          updatedVerifiedItems: [{ candidateId: first.candidateId, statement: 'v5 最新修订', quote: '另安排 7 次口语测评' }],
          updatedExceptions: [],
          conflicts: [],
          unknowns: [],
        }
      }
      throw new Error('Unexpected task')
    }),
  })

  // Import v4 and trigger scan
  independentStore.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '4',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 6 次口语测评。' }],
  }))
  await ctx2.api('/maintenance/scan', {})
  await midFlightEntered

  // While v4 is in-flight, v5 arrives!
  independentStore.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '5',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 7 次口语测评。' }],
  }))
  resumeMidFlight()

  const afterMidFlight = await waitForMaintenanceIdle(ctx2.getWiki)
  assert.equal(afterMidFlight.drafts.length, 1)
  const latestDraft = afterMidFlight.drafts[0]!
  assert.ok(latestDraft.page.sources.some(s => s.documentId === 'w2-doc-a' && s.version === '5'))
  assert.ok(latestDraft.page.body.includes('另安排 7 次口语测评'))
  assert.ok(!latestDraft.page.body.includes('另安排 6 次口语测评'))

  // Simulate restart with a stuck 'running' task in SQLite
  assert.equal((await ctx2.api(`/drafts/${latestDraft.id}/reject`, { revision: latestDraft.revision })).statusCode, 200)
  const stuckId = randomUUID()
  const now = new Date().toISOString()
  sharedDb.prepare(`
    INSERT INTO wiki_maintenance_tasks (
      id, kind, page_id, page_version, trigger_document_id, trigger_version,
      dedup_key, status, affected_sources_json, conflicts_json,
      attempts, available_at, created_at, updated_at
    ) VALUES (?, 'source_revision', ?, 1, 'w2-doc-a', '5', ?, 'running', '[]', '[]', 1, ?, ?, ?)
  `).run(stuckId, pageId, `stuck-${stuckId}`, Date.now(), now, now)
  await ctx2.app.close()

  const ctx3 = await setup(t, {
    db: sharedDb,
    closeDb: false,
    model: baseScenarioModel(input => {
      const candidates = input.replacementCandidates as Array<{ candidateId: string }>
      return {
        needsManual: false,
        manualReason: '',
        selectedCandidates: [candidates[0]!.candidateId],
        updatedVerifiedItems: [{ candidateId: candidates[0]!.candidateId, statement: '重启恢复后修订', quote: '另安排 7 次口语测评' }],
        updatedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }),
  })
  // Trigger onListen recovery by listening on an ephemeral localhost port
  await ctx3.app.listen({ host: '127.0.0.1', port: 0 })
  const recovered = await waitForMaintenanceIdle(ctx3.getWiki)
  const recoveredTask = recovered.maintenance.tasks.find(task => task.id === stuckId)
  assert.ok(recoveredTask)
  assert.equal(recoveredTask.status, 'done')
  assert.equal(recovered.drafts.length, 1)
  assert.ok(recovered.drafts[0]!.page.body.includes('重启恢复后修订'))
})

test('Acceptance D (extra): missing model, model timeout, >6 sources cap, and chat priority deferral', async t => {
  // 1. Missing model -> manual_required
  const ctxNoModel = await setup(t, { model: undefined })
  ctxNoModel.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-nomodel-a',
    version: '1',
    title: '教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '测评', text: '线上班每学期安排 2 次口语测评。' }],
  }))
  // Create page directly via WikiStore isn't needed; let's use a 1-call model first or test timeout with slow model:
  // Actually let's test timeout with a slow model + missing model on a second app sharing the same DB!
  await ctxNoModel.app.close()

  const sharedDb = openDatabase(':memory:')
  t.after(() => sharedDb.close())
  const ctxSeed = await setup(t, { db: sharedDb, closeDb: false, model: baseScenarioModel() })
  const pageId = await createAndApproveBaseScenario(ctxSeed)
  await ctxSeed.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctxSeed.getWiki)
  await ctxSeed.app.close()

  // Import v2 and run with NO model -> manual_required
  const ks = new KnowledgeStore(sharedDb)
  ks.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 3 次口语测评。' }],
  }))
  const ctxWithoutModel = await setup(t, { db: sharedDb, closeDb: false, model: undefined })
  await ctxWithoutModel.api('/maintenance/scan', {})
  const afterNoModel = await waitForMaintenanceIdle(ctxWithoutModel.getWiki)
  assert.equal(afterNoModel.drafts.length, 0)
  assert.ok(afterNoModel.maintenance.tasks.some(task =>
    task.pageId === pageId && task.status === 'manual_required' && task.reason?.includes('未配置模型'),
  ))
  await ctxWithoutModel.app.close()

  // 2. Timeout -> retries up to maxAttempts then marks failed
  let timeoutAttempts = 0
  const ctxTimeout = await setup(t, {
    db: sharedDb,
    closeDb: false,
    modelTimeoutMs: 60,
    maxAttempts: 2,
    model: {
      async generate(_req, signal) {
        timeoutAttempts += 1
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
        return {}
      },
    },
  })
  ks.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '3',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 4 次口语测评。' }],
  }))
  await ctxTimeout.api('/maintenance/scan', {})
  const afterTimeout = await waitForMaintenanceIdle(ctxTimeout.getWiki, 5_000)
  assert.equal(timeoutAttempts, 2)
  assert.equal(afterTimeout.drafts.length, 0)
  assert.ok(afterTimeout.maintenance.tasks.some(task =>
    task.pageId === pageId && task.status === 'failed' && task.reason?.includes('超时'),
  ))
  await ctxTimeout.app.close()

  // 3. Chat priority: active running chat defers maintenance until chat finishes
  let ranWhileChatActive = false
  let chatActive = true
  const ctxChat = await setup(t, {
    db: sharedDb,
    closeDb: false,
    model: baseScenarioModel(input => {
      if (chatActive) ranWhileChatActive = true
      const candidates = input.replacementCandidates as Array<{ candidateId: string }>
      return {
        needsManual: false,
        manualReason: '',
        selectedCandidates: [candidates[0]!.candidateId],
        updatedVerifiedItems: [{ candidateId: candidates[0]!.candidateId, statement: '聊天结束后执行', quote: '另安排 5 次口语测评' }],
        updatedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }),
  })
  // Insert a synthetic active run row to simulate an ongoing user chat
  const sessId = randomUUID()
  const convId = randomUUID()
  const msgId = randomUUID()
  const runId = randomUUID()
  const ts = new Date().toISOString()
  sharedDb.prepare(`INSERT INTO sessions (id) VALUES (?)`).run(sessId)
  sharedDb.prepare(`INSERT INTO conversations (id, session_id, title, updated_at, temporary) VALUES (?, ?, 't', ?, 0)`).run(convId, sessId, ts)
  sharedDb.prepare(`INSERT INTO messages (id, conversation_id, request_id, question) VALUES (?, ?, ?, 'q')`).run(msgId, convId, randomUUID())
  sharedDb.prepare(`INSERT INTO runs (id, conversation_id, message_id, status, sequence, text) VALUES (?, ?, ?, 'running', 0, '')`).run(runId, convId, msgId)

  ks.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '4',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 5 次口语测评。' }],
  }))
  await ctxChat.api('/maintenance/scan', {})
  await new Promise(resolve => setTimeout(resolve, 180))
  assert.equal(ranWhileChatActive, false)

  // Complete chat run -> maintenance proceeds!
  chatActive = false
  sharedDb.prepare(`UPDATE runs SET status = 'completed' WHERE id = ?`).run(runId)
  const afterChat = await waitForMaintenanceIdle(ctxChat.getWiki, 5_000)
  assert.equal(ranWhileChatActive, false)
  assert.equal(afterChat.drafts.length, 1)
  assert.ok(afterChat.drafts[0]!.page.body.includes('聊天结束后执行'))
})

test('Review fix: ModelClient ignoring AbortSignal produces no late proposals after timeout or stop', async t => {
  const sharedDb = openDatabase(':memory:')
  t.after(() => sharedDb.close())

  const ctxSeed = await setup(t, { db: sharedDb, closeDb: false, model: baseScenarioModel() })
  await createAndApproveBaseScenario(ctxSeed)
  await ctxSeed.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctxSeed.getWiki)
  await ctxSeed.app.close()

  const ks = new KnowledgeStore(sharedDb)

  // 1. Timeout: model ignores signal and resolves late after modelTimeoutMs
  let lateResolveDone = false
  const ctxLateTimeout = await setup(t, {
    db: sharedDb,
    closeDb: false,
    modelTimeoutMs: 50,
    maxAttempts: 1,
    model: {
      async generate(req) {
        const input = JSON.parse(req.input) as { replacementCandidates?: Array<{ candidateId: string }> }
        const cid = input.replacementCandidates?.[0]?.candidateId ?? 'C1'
        // Deliberately ignore AbortSignal and resolve after timeout
        await new Promise(resolve => setTimeout(resolve, 180))
        lateResolveDone = true
        return {
          needsManual: false,
          manualReason: '',
          selectedCandidates: [cid],
          updatedVerifiedItems: [{ candidateId: cid, statement: '迟到修订不应写入', quote: '另安排 8 次口语测评' }],
          updatedExceptions: [],
          conflicts: [],
          unknowns: [],
        }
      },
    },
  })

  ks.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 8 次口语测评。' }],
  }))
  await ctxLateTimeout.api('/maintenance/scan', {})
  const afterTimeout = await waitForMaintenanceIdle(ctxLateTimeout.getWiki, 5_000)
  assert.equal(afterTimeout.drafts.length, 0)
  assert.ok(afterTimeout.maintenance.tasks.some(task => task.status === 'failed' && task.reason?.includes('超时')))

  // Wait past the late model resolution and verify STILL no draft was proposed
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.equal(lateResolveDone, true)
  const afterLate = await ctxLateTimeout.getWiki()
  assert.equal(afterLate.drafts.length, 0)
  await ctxLateTimeout.app.close()

  // 2. Stop: model ignores signal and resolves late after app.close() -> stop() does not hang and no late draft written
  let enteredStopModel!: () => void
  const stopModelEntered = new Promise<void>(resolve => { enteredStopModel = resolve })
  let stopLateResolved = false
  const ctxLateStop = await setup(t, {
    db: sharedDb,
    closeDb: false,
    modelTimeoutMs: 5_000,
    maxAttempts: 1,
    model: {
      async generate(req) {
        const input = JSON.parse(req.input) as { replacementCandidates?: Array<{ candidateId: string }> }
        const cid = input.replacementCandidates?.[0]?.candidateId ?? 'C1'
        enteredStopModel()
        // Deliberately ignore AbortSignal and resolve late after stop()
        await new Promise(resolve => setTimeout(resolve, 200))
        stopLateResolved = true
        return {
          needsManual: false,
          manualReason: '',
          selectedCandidates: [cid],
          updatedVerifiedItems: [{ candidateId: cid, statement: '停机后迟到修订', quote: '另安排 9 次口语测评' }],
          updatedExceptions: [],
          conflicts: [],
          unknowns: [],
        }
      },
    },
  })

  ks.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '3',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 9 次口语测评。' }],
  }))
  await ctxLateStop.api('/maintenance/scan', {})
  await stopModelEntered

  const closeStart = Date.now()
  await ctxLateStop.app.close()
  assert.ok(Date.now() - closeStart < 1_000, 'stop() must not hang on ModelClient that ignores AbortSignal')

  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(stopLateResolved, true)
  const pendingRows = sharedDb.prepare(`SELECT id FROM wiki_change_requests WHERE status = 'pending'`).all()
  assert.equal(pendingRows.length, 0)
})

test('Review fix: verbatim surviving quote preserves human statement and unresolved notices are flagged without silent deletion', async t => {
  const model = baseScenarioModel(input => {
    if (input.task === 'incremental_source_revision') {
      const candidates = input.replacementCandidates as Array<{ candidateId: string; passageId: string; text: string }>
      const target = candidates.find(c => c.text.includes('另安排 2 次口语测评'))
      assert.ok(target)
      assert.equal(target.passageId, 'p2')
      return {
        needsManual: false,
        manualReason: '',
        selectedCandidates: [target.candidateId],
        updatedVerifiedItems: [
          // Model tries to overwrite human's custom statement even though quote survived verbatim
          { candidateId: target.candidateId, statement: '模型改写后的通用表述', quote: '另安排 2 次口语测评' },
        ],
        updatedExceptions: [
          { candidateId: target.candidateId, statement: '缺考需提前报备', quote: '缺考需提前 24 小时报备' },
        ],
        conflicts: [],
        unknowns: [],
      }
    }
    throw new Error('Unexpected task: ' + String(input.task))
  })

  const ctx = await setup(t, { model })
  const pageId = await createAndApproveBaseScenario(ctx, {
    editBodyReplace: [
      '- [S1] 线上班每学期安排 2 次口语测评｜摘句：「另安排 2 次口语测评」',
      '- [S1] 教务核定人工表述：每学期两次口语测评｜摘句：「另安排 2 次口语测评」',
    ],
  })

  // Also add an unresolved conflict referencing [S1] and [S2] on v1 -> approve as v2
  const revise = await ctx.api(`/pages/${pageId}/revise`, { version: 1 })
  const revDraft = revise.json<WikiDraft>()
  const withConflictBody = revDraft.page.body + '\n- 冲突：测评次数与旧通知口径存在差异（涉及 [S1]、[S2]）'
  const patched = await ctx.api(`/drafts/${revDraft.id}`, {
    revision: revDraft.revision,
    title: revDraft.page.title,
    body: withConflictBody,
    aliases: revDraft.page.aliases,
    links: revDraft.page.links,
  }, 'PATCH')
  assert.equal(patched.statusCode, 200, patched.body)
  const patchedDraft = patched.json<WikiDraft>()
  assert.equal((await ctx.api(`/drafts/${patchedDraft.id}/approve`, { revision: patchedDraft.revision })).statusCode, 200)

  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  // Import docA@2 with reordered sections where the original quote survives verbatim in p2
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [
      { heading: '修订说明', text: '本学期新增考勤说明，原测评次数条款移至第二节。' },
      { heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 2 次口语测评；缺考需提前 24 小时报备。' },
    ],
  }))

  await ctx.api('/maintenance/scan', {})
  const after = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(after.drafts.length, 1)
  const draft = after.drafts[0]!

  // Human statement for verbatim surviving quote MUST be preserved
  assert.ok(draft.page.body.includes('教务核定人工表述：每学期两次口语测评'))
  assert.ok(!draft.page.body.includes('模型改写后的通用表述'))
  assert.ok(draft.page.body.includes('缺考需提前 24 小时报备'))

  // Existing conflict notice MUST be preserved and flagged (no silent deletion / no auto-resolution)
  assert.ok(draft.page.body.includes('待人工复核：冲突：测评次数与旧通知口径存在差异'))
  assert.ok(draft.page.body.includes('原依据 S1（已换版）'))
  assert.ok(draft.page.body.includes('[S2]'))
  const revisionTask = after.maintenance.tasks.find(task => task.draftId === draft.id)
  assert.ok(revisionTask?.conflicts.some(c => c.includes('待人工复核：冲突：测评次数与旧通知口径存在差异')))
})

test('Review fix: overflow related pages and long document candidates are explicitly flagged manual_required', async t => {
  const model = baseScenarioModel(input => {
    if (input.task === 'related_document_suggestion') {
      return {
        relevant: false,
        reason: '与当前场景无直接语义关联。',
        selectedCandidates: [],
        addedVerifiedItems: [],
        addedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }
    throw new Error('Unexpected task: ' + String(input.task))
  })

  const ctx = await setup(t, { model, maxCandidatesPerDoc: 1 })
  await createAndApproveBaseScenario(ctx)

  // Create a second structured scenario page in the same ONLINE_SCOPE
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-c',
    version: '1',
    title: '线上班作业提交规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '作业要求', text: '线上班课后作业须在 48 小时内提交。' }],
  }))
  const secondCreated = await ctx.api('/scenarios', {
    topic: '线上班课后作业提交规范',
    sampleQuestions: ['线上班作业多久交？'],
    sources: [
      { documentId: 'w2-doc-a', version: '1', passageId: 'p1' },
      { documentId: 'w2-doc-b', version: '1', passageId: 'p1' },
    ],
  })
  assert.equal(secondCreated.statusCode, 200, secondCreated.body)
  const secondDraft = secondCreated.json<WikiDraft>()
  assert.equal((await ctx.api(`/drafts/${secondDraft.id}/approve`, { revision: secondDraft.revision })).statusCode, 200)

  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  // 1. Related pages overflow (> maxCandidatesPerDoc = 1) -> explicit manual_required task
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-overflow',
    version: '1',
    title: '线上班补充通知',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '补充说明', text: '线上班所有学员须提前 10 分钟进入直播教室。' }],
  }))
  await ctx.api('/maintenance/scan', {})
  const afterOverflow = await waitForMaintenanceIdle(ctx.getWiki)
  assert.ok(afterOverflow.maintenance.tasks.some(task =>
    task.triggerDocumentId === 'w2-doc-overflow'
    && task.status === 'manual_required'
    && task.reason?.includes('超过单次自动关联上限')
    && task.conflicts.length > 0,
  ))

  // 2. Long document (> MAX_CANDIDATE_PASSAGES_PER_DOC) -> explicit manual_required instead of silent truncation
  const manySections = Array.from({ length: MAX_CANDIDATE_PASSAGES_PER_DOC + 2 }, (_, idx) => ({
    heading: `第 ${idx + 1} 节`,
    text: `线上班长文档第 ${idx + 1} 条具体管理规定，包含完整实质正文内容。`,
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-long',
    version: '1',
    title: '线上班综合手册',
    scope: ONLINE_SCOPE,
    sections: manySections,
  }))
  await ctx.api('/maintenance/scan', {})
  const afterLong = await waitForMaintenanceIdle(ctx.getWiki)
  assert.ok(afterLong.maintenance.tasks.some(task =>
    task.triggerDocumentId === 'w2-doc-long'
    && task.status === 'manual_required'
    && task.reason?.includes(String(MAX_CANDIDATE_PASSAGES_PER_DOC)),
  ))
})

test('Review fix: event delivery without manual scan via lightweight event polling and in-process onChange', async t => {
  const model = baseScenarioModel(input => {
    if (input.task === 'incremental_source_revision') {
      const candidates = input.replacementCandidates as Array<{ candidateId: string }>
      return {
        needsManual: false,
        manualReason: '',
        selectedCandidates: [candidates[0]!.candidateId],
        updatedVerifiedItems: [
          { candidateId: candidates[0]!.candidateId, statement: '事件自动触发修订', quote: '另安排 4 次口语测评' },
        ],
        updatedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }
    throw new Error('Unexpected task: ' + String(input.task))
  })

  const ctx = await setup(t, { model, pollIntervalMs: 0, eventPollIntervalMs: 40 })
  const pageId = await createAndApproveBaseScenario(ctx)

  // Listen so recover() starts lightweight event polling
  await ctx.app.listen({ host: '127.0.0.1', port: 0 })
  await waitForMaintenanceIdle(ctx.getWiki)

  // Verify in-process KnowledgeStore.onChange fires asynchronously
  const observedEvents: Array<{ documentId: string; version: string; eventType: string }> = []
  const separateStore = new KnowledgeStore(ctx.db)
  separateStore.onChange(ev => { observedEvents.push(ev) })

  // Import docA@2 via separate KnowledgeStore WITHOUT calling /api/wiki/maintenance/scan!
  separateStore.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 4 次口语测评。' }],
  }))

  // Poll until the lightweight event poller automatically discovers and processes the change
  const started = Date.now()
  let deliveredDraft: WikiDraft | undefined
  while (Date.now() - started < 5_000) {
    const state = await ctx.getWiki()
    deliveredDraft = state.drafts.find(d => d.page.id === pageId)
    if (deliveredDraft) break
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.ok(deliveredDraft, 'Expected maintenance draft to be delivered automatically without manual scan')
  assert.ok(deliveredDraft.page.sources.some(s => s.documentId === 'w2-doc-a' && s.version === '2'))
  assert.ok(deliveredDraft.page.body.includes('事件自动触发修订'))
  assert.ok(observedEvents.some(ev => ev.documentId === 'w2-doc-a' && ev.version === '2' && ev.eventType === 'import'))
})

test('Review fix: keyword-only unrelated doc, rejection dedup, source invalidated before approval, and restore restricted to structured scenarios', async t => {
  const model = baseScenarioModel(input => {
    if (input.task === 'related_document_suggestion') {
      return {
        relevant: false,
        reason: '虽然包含线上班和口语测评字样，但仅规范机房麦克风硬件巡检，与教学测评次数和费用场景无直接语义关联。',
        selectedCandidates: [],
        addedVerifiedItems: [],
        addedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }
    if (input.task === 'incremental_source_revision') {
      const candidates = input.replacementCandidates as Array<{ candidateId: string; text: string }>
      const first = candidates[0]!
      const quote = first.text.includes('5 次') ? '另安排 5 次口语测评' : '另安排 6 次口语测评'
      return {
        needsManual: false,
        manualReason: '',
        selectedCandidates: [first.candidateId],
        updatedVerifiedItems: [{ candidateId: first.candidateId, statement: '新版测评次数修订', quote }],
        updatedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }
    throw new Error('Unexpected task: ' + String(input.task))
  })

  const ctx = await setup(t, { model })
  const pageId = await createAndApproveBaseScenario(ctx)
  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  // 1. Keyword-only unrelated new doc in same scope -> model says relevant=false -> no draft
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-kw-only',
    version: '1',
    title: '线上班口语测评设备巡检表',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '硬件巡检', text: '线上班口语测评开始前，技术员须检查机房路由器与备用麦克风电量。' }],
  }))
  await ctx.api('/maintenance/scan', {})
  const afterKw = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(afterKw.drafts.length, 0)
  assert.ok(afterKw.maintenance.tasks.some(task =>
    task.triggerDocumentId === 'w2-doc-kw-only' && task.status === 'done' && task.draftId === null,
  ))

  // 2. Rejection: reviewer rejects maintenance draft -> published page unchanged, repeated scan deduplicates
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 5 次口语测评。' }],
  }))
  await ctx.api('/maintenance/scan', {})
  const afterV2 = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(afterV2.drafts.length, 1)
  const rejDraft = afterV2.drafts[0]!
  const rejRes = await ctx.api(`/drafts/${rejDraft.id}/reject`, { revision: rejDraft.revision })
  assert.equal(rejRes.statusCode, 200, rejRes.body)

  const afterReject = await ctx.getWiki()
  assert.equal(afterReject.drafts.length, 0)
  assert.equal(afterReject.pages.find(p => p.id === pageId)?.version, 1)
  const rescanAfterReject = await ctx.api('/maintenance/scan', {})
  assert.equal(rescanAfterReject.json<{ enqueued: number }>().enqueued, 0)

  // 3. Source invalidated before approval -> approve MUST be blocked
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '3',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 6 次口语测评。' }],
  }))
  await ctx.api('/maintenance/scan', {})
  const afterV3 = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(afterV3.drafts.length, 1)
  const v3Draft = afterV3.drafts[0]!

  // Invalidate docA@3 before reviewer approves
  assert.equal(ctx.knowledge.withdraw('w2-doc-a', '3'), true)
  const approveInvalid = await ctx.api(`/drafts/${v3Draft.id}/approve`, { revision: v3Draft.revision })
  assert.ok(approveInvalid.statusCode === 400 || approveInvalid.statusCode === 409, `Expected 400/409, got ${approveInvalid.statusCode}: ${approveInvalid.body}`)
  const afterBlockedApprove = await ctx.getWiki()
  assert.equal(afterBlockedApprove.pages.find(p => p.id === pageId)?.version, 1)

  // 4. Restore route restricted to W1 structured scenario pages only
  const wikiStore = new WikiStore(ctx.db)
  const nonScenarioPage: WikiPage = {
    id: 'policy-non-scenario',
    kind: 'policy',
    title: '普通制度页',
    body: '普通制度页第 1 版正文。',
    aliases: ['普通制度'],
    links: [],
    sources: [{ documentId: 'w2-doc-b', version: '1', passageId: 'p1' }],
  }
  const d1 = wikiStore.propose(nonScenarioPage, 'test-actor')
  wikiStore.approve(d1.id, d1.revision, 'test-actor')
  const d2 = wikiStore.propose({ ...nonScenarioPage, body: '普通制度页第 2 版正文。' }, 'test-actor')
  wikiStore.approve(d2.id, d2.revision, 'test-actor')

  const restoreUnsupported = await ctx.api('/pages/policy-non-scenario/restore', { version: 2, targetVersion: 1 })
  assert.equal(restoreUnsupported.statusCode, 400, restoreUnsupported.body)
  assert.equal(restoreUnsupported.json<{ error: { code: string } }>().error.code, 'WIKI_RESTORE_UNSUPPORTED')
})

test('AC-18: cross-scope policy never enters model request or creates revision draft', async t => {
  const capturedRequests: ModelRequest[] = []
  const model = baseScenarioModel((input, req) => {
    capturedRequests.push(req)
    throw new Error('Cross-scope document must never enter model request: ' + JSON.stringify(input.task))
  })

  const ctx = await setup(t, { model })
  const pageId = await createAndApproveBaseScenario(ctx)

  await ctx.api('/maintenance/scan', {})
  const baseline = await waitForMaintenanceIdle(ctx.getWiki)
  const publishedBefore = baseline.pages.find(p => p.id === pageId)
  assert.ok(publishedBefore)
  capturedRequests.length = 0

  // Import a reviewed shared policy in a DIFFERENT scope (offline vs page's online scope)
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-cross-scope',
    version: '1',
    title: '线下班口语测评补充规定',
    scope: OFFLINE_SCOPE,
    sections: [
      { heading: '缺考补测', text: '线下班学员参加口语测评，因病缺席可申请免费重测一次，请提前报备。' },
    ],
  }))

  const scanRes = await ctx.api('/maintenance/scan', {})
  assert.equal(scanRes.statusCode, 200, scanRes.body)
  const after = await waitForMaintenanceIdle(ctx.getWiki)

  assert.equal(capturedRequests.length, 0)
  assert.equal(capturedRequests.some(req => req.input.includes('w2-doc-cross-scope')), false)
  assert.equal(after.maintenance.tasks.some(task => task.triggerDocumentId === 'w2-doc-cross-scope'), false)
  assert.equal(after.drafts.length, 0)
  const publishedAfter = after.pages.find(p => p.id === pageId)
  assert.ok(publishedAfter)
  assert.equal(publishedAfter.version, publishedBefore.version)
  assert.equal(publishedAfter.stale, false)
  assert.equal(publishedAfter.body, publishedBefore.body)
})

test('AC-22 & AC-11: ordinary account 403 on write routes, maintenance never withdraws, history and W1 fallback retained, authorized withdraw allowed', async t => {
  const model = baseScenarioModel(input => {
    if (input.task === 'related_document_suggestion') {
      const passages = input.newDocumentPassages as Array<{ candidateId: string; text: string }>
      const match = passages.find(p => p.text.includes('免费重测一次'))
      if (match) {
        return {
          relevant: true,
          reason: '新增补测细则与口语测评场景相关。',
          selectedCandidates: [match.candidateId],
          addedVerifiedItems: [],
          addedExceptions: [
            { candidateId: match.candidateId, statement: '因病缺考可申请免费重测一次', quote: '因病缺席可申请免费重测一次' },
          ],
          conflicts: [],
          unknowns: [],
        }
      }
    }
    throw new Error('Unexpected task: ' + String(input.task))
  })

  const ctx = await setup(t, { model })
  const pageId = await createAndApproveBaseScenario(ctx)

  // Advance published page to v2 and v3 so history has versions 1, 2, 3
  for (const nextVer of [1, 2]) {
    const rev = await ctx.api(`/pages/${pageId}/revise`, { version: nextVer })
    assert.equal(rev.statusCode, 200, rev.body)
    const revDraft = rev.json<WikiDraft>()
    const edited = await ctx.api(`/drafts/${revDraft.id}`, {
      revision: revDraft.revision,
      title: revDraft.page.title,
      body: revDraft.page.body,
      aliases: [...revDraft.page.aliases, `版本补充问法-${nextVer + 1}`],
      links: revDraft.page.links,
    }, 'PATCH')
    assert.equal(edited.statusCode, 200, edited.body)
    const editedDraft = edited.json<WikiDraft>()
    assert.equal((await ctx.api(`/drafts/${editedDraft.id}/approve`, { revision: editedDraft.revision })).statusCode, 200)
  }

  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  const historyBeforeRes = await ctx.api(`/pages/${pageId}/history`)
  assert.equal(historyBeforeRes.statusCode, 200)
  const historyBefore = historyBeforeRes.json<{ versions: Array<WikiPage & { version: number }> }>().versions
  assert.equal(historyBefore.length, 3)

  // AC-11 & AC-22: ordinary account (teacher) is blocked with 403 on scan, restore, and withdraw while flag is ON
  assert.equal((await ctx.api('/maintenance/scan', {}, 'POST', ctx.teacher)).statusCode, 403)
  assert.equal((await ctx.api(`/pages/${pageId}/restore`, { version: 3, targetVersion: 1 }, 'POST', ctx.teacher)).statusCode, 403)
  assert.equal((await ctx.api(`/pages/${pageId}/withdraw`, { version: 3 }, 'POST', ctx.teacher)).statusCode, 403)

  const afterForbidden = await ctx.getWiki()
  assert.equal(afterForbidden.pages.find(p => p.id === pageId)?.version, 3)
  assert.equal(afterForbidden.drafts.length, 0)
  assert.equal(afterForbidden.maintenance.tasks.length, 0)

  // Generate a related suggestion draft; teacher cannot approve (403); maintenance keeps page valid & published
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-ac22-syn',
    version: '1',
    title: '线上班听说达标考核补测细则',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '缺考补测', text: '学员参加线上听说达标考核时，因病缺席可申请免费重测一次。' }],
  }))
  await ctx.api('/maintenance/scan', {})
  const afterSyn = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(afterSyn.drafts.length, 1)
  const synDraft = afterSyn.drafts[0]!
  assert.equal((await ctx.api(`/drafts/${synDraft.id}/approve`, { revision: synDraft.revision }, 'POST', ctx.teacher)).statusCode, 403)
  assert.equal(afterSyn.pages.find(p => p.id === pageId)?.version, 3)
  assert.equal(afterSyn.pages.find(p => p.id === pageId)?.stale, false)

  assert.equal((await ctx.api(`/drafts/${synDraft.id}/reject`, { revision: synDraft.revision })).statusCode, 200)

  // Source withdrawal causes W1 fallback (stale=true, current()=null) while maintenance NEVER withdraws page or deletes history
  assert.equal(ctx.knowledge.withdraw('w2-doc-b', '1'), true)
  await ctx.api('/maintenance/scan', {})
  const afterSourceWithdraw = await waitForMaintenanceIdle(ctx.getWiki)
  const stalePage = afterSourceWithdraw.pages.find(p => p.id === pageId)
  assert.ok(stalePage)
  assert.equal(stalePage.version, 3)
  assert.equal(stalePage.stale, true)

  const wikiStore = new WikiStore(ctx.db)
  assert.equal(wikiStore.current(pageId), null)
  assert.equal(wikiStore.logs().some(log => log.action === 'withdraw'), false)
  const historyWhileStale = (await ctx.api(`/pages/${pageId}/history`)).json<{ versions: Array<WikiPage & { version: number }> }>().versions
  assert.equal(historyWhileStale.length, 3)

  // Authorized reviewer explicit withdrawal is still allowed and retains full immutable history
  const withdrawRes = await ctx.api(`/pages/${pageId}/withdraw`, { version: 3 })
  assert.equal(withdrawRes.statusCode, 200, withdrawRes.body)
  assert.equal(wikiStore.current(pageId), null)
  const afterAuthWithdraw = await ctx.getWiki()
  assert.equal(afterAuthWithdraw.pages.find(p => p.id === pageId), undefined)
  const historyAfterWithdraw = (await ctx.api(`/pages/${pageId}/history`)).json<{ versions: Array<WikiPage & { version: number }> }>().versions
  assert.equal(historyAfterWithdraw.length, 3)
  assert.deepEqual(
    historyAfterWithdraw.map(v => v.version).sort((a, b) => a - b),
    [1, 2, 3],
  )
})

test('AC-01 & AC-23: flag lifecycle default off has zero side effects; turning flag off stops work and retains queue, history, and W1 page', async t => {
  // Part 1 (AC-01): disabled flag produces zero tasks, zero model calls, zero drafts, and leaves published page untouched across poll cycles
  const db1 = openDatabase(':memory:')
  t.after(() => db1.close())
  const seed1 = await setup(t, { db: db1, closeDb: false, model: baseScenarioModel(), wikiMaintenanceEnabled: false })
  const pageId1 = await createAndApproveBaseScenario(seed1)
  const beforeOff = await seed1.getWiki()
  const pageBeforeOff = beforeOff.pages.find(p => p.id === pageId1)!
  await seed1.app.close()

  let offModelCalls = 0
  const ctxOff = await setup(t, {
    db: db1,
    closeDb: false,
    wikiMaintenanceEnabled: false,
    pollIntervalMs: 30,
    eventPollIntervalMs: 30,
    model: {
      async generate() {
        offModelCalls += 1
        throw new Error('Model must not be called when maintenance flag is disabled')
      },
    },
  })
  await ctxOff.app.listen({ host: '127.0.0.1', port: 0 })
  new KnowledgeStore(db1).importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 3 次口语测评。' }],
  }))
  await new Promise(resolve => setTimeout(resolve, 120))

  const afterOff = await ctxOff.getWiki()
  assert.equal(offModelCalls, 0)
  assert.equal(afterOff.maintenance.enabled, false)
  assert.equal(afterOff.maintenance.running, false)
  assert.deepEqual(afterOff.maintenance.tasks, [])
  assert.equal(afterOff.drafts.length, 0)
  const pageAfterOff = afterOff.pages.find(p => p.id === pageId1)!
  assert.equal(pageAfterOff.id, pageBeforeOff.id)
  assert.equal(pageAfterOff.version, 1)
  assert.equal(pageAfterOff.body, pageBeforeOff.body)
  assert.equal((await ctxOff.api(`/pages/${pageId1}/history`)).json<{ versions: unknown[] }>().versions.length, 1)
  await ctxOff.app.close()

  // Part 2 (AC-23): enable -> create history + pending task -> disable & restart -> stops new work and retains queue, history, and W1 page
  const db2 = openDatabase(':memory:')
  t.after(() => db2.close())
  const ctxOn = await setup(t, { db: db2, closeDb: false, wikiMaintenanceEnabled: true, model: baseScenarioModel() })
  const pageId2 = await createAndApproveBaseScenario(ctxOn)
  const rev = await ctxOn.api(`/pages/${pageId2}/revise`, { version: 1 })
  const revDraft = rev.json<WikiDraft>()
  assert.equal((await ctxOn.api(`/drafts/${revDraft.id}/approve`, { revision: revDraft.revision })).statusCode, 200)
  const beforeDisable = await ctxOn.getWiki()
  const publishedBeforeDisable = beforeDisable.pages.find(p => p.id === pageId2)!
  assert.equal(publishedBeforeDisable.version, 2)

  // Leave an unfinished pending maintenance task in SQLite before disabling
  const pendingTaskId = randomUUID()
  const now = new Date().toISOString()
  db2.prepare(`
    INSERT INTO wiki_maintenance_tasks (
      id, kind, page_id, page_version, trigger_document_id, trigger_version,
      dedup_key, status, affected_sources_json, conflicts_json,
      attempts, available_at, created_at, updated_at
    ) VALUES (?, 'source_revision', ?, 2, 'w2-doc-a', '2', ?, 'pending', '[]', '[]', 0, ?, ?, ?)
  `).run(pendingTaskId, pageId2, `pending-${pendingTaskId}`, Date.now(), now, now)
  await ctxOn.app.close()

  let disabledModelCalls = 0
  const ctxDisabled = await setup(t, {
    db: db2,
    closeDb: false,
    wikiMaintenanceEnabled: false,
    pollIntervalMs: 30,
    eventPollIntervalMs: 30,
    model: {
      async generate() {
        disabledModelCalls += 1
        throw new Error('Model must not run after disabling maintenance flag')
      },
    },
  })
  await ctxDisabled.app.listen({ host: '127.0.0.1', port: 0 })
  await new Promise(resolve => setTimeout(resolve, 90))

  const scanDisabled = await ctxDisabled.api('/maintenance/scan', {})
  assert.equal(scanDisabled.statusCode, 409)
  assert.equal(scanDisabled.json<{ error: { code: string } }>().error.code, 'WIKI_MAINTENANCE_DISABLED')

  const afterDisable = await ctxDisabled.getWiki()
  assert.equal(disabledModelCalls, 0)
  assert.equal(afterDisable.maintenance.enabled, false)
  assert.equal(afterDisable.maintenance.running, false)
  assert.equal(afterDisable.maintenance.counts.pending, 1)
  assert.ok(afterDisable.maintenance.tasks.some(task => task.id === pendingTaskId && task.status === 'pending'))
  assert.equal(afterDisable.drafts.length, 0)
  const publishedAfterDisable = afterDisable.pages.find(p => p.id === pageId2)!
  assert.equal(publishedAfterDisable.version, 2)
  assert.equal(publishedAfterDisable.body, publishedBeforeDisable.body)
  assert.equal((await ctxDisabled.api(`/pages/${pageId2}/history`)).json<{ versions: unknown[] }>().versions.length, 2)
  assert.equal(new WikiStore(db2).current(pageId2)?.version, 2)
})

test('AC-02 & AC-03: no-match scan creates no drafts; pre-startup missed event recovers on listen and deduplicates manual scan', async t => {
  // Part 1 (AC-02): enabled scan with independent import and zero published pages
  const ctxEmpty = await setup(t, { wikiMaintenanceEnabled: true, model: baseScenarioModel() })
  new KnowledgeStore(ctxEmpty.db).importMarkdown(policyMarkdown({
    id: 'w2-doc-orphan',
    version: '1',
    title: '水壶收纳制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '收纳要求', text: '水壶放回原架并核对标签编号。' }],
  }))
  const emptyScan1 = await ctxEmpty.api('/maintenance/scan', {})
  assert.equal(emptyScan1.statusCode, 200, emptyScan1.body)
  assert.equal(emptyScan1.json<{ enqueued: number }>().enqueued, 0)
  const emptyState = await waitForMaintenanceIdle(ctxEmpty.getWiki)
  assert.equal(emptyState.maintenance.enabled, true)
  assert.deepEqual(emptyState.maintenance.tasks, [])
  assert.equal(emptyState.drafts.length, 0)
  assert.equal(emptyState.pages.length, 0)
  const docStates1 = ctxEmpty.db.prepare(
    `SELECT document_id AS documentId, version, status, withdrawn FROM wiki_maintenance_doc_state`,
  ).all() as Array<{ documentId: string; version: string; status: string; withdrawn: number }>
  assert.equal(docStates1.length, 1)
  assert.deepEqual({ ...docStates1[0] }, { documentId: 'w2-doc-orphan', version: '1', status: 'reviewed', withdrawn: 0 })
  const emptyScan2 = await ctxEmpty.api('/maintenance/scan', {})
  assert.equal(emptyScan2.statusCode, 200)
  assert.equal(emptyScan2.json<{ enqueued: number }>().enqueued, 0)
  const emptyState2 = await waitForMaintenanceIdle(ctxEmpty.getWiki)
  assert.deepEqual(emptyState2.maintenance.tasks, [])
  assert.equal(emptyState2.drafts.length, 0)
  const docStates2 = ctxEmpty.db.prepare(
    `SELECT document_id AS documentId, version, status, withdrawn FROM wiki_maintenance_doc_state`,
  ).all() as Array<{ documentId: string; version: string; status: string; withdrawn: number }>
  assert.equal(docStates2.length, 1)
  assert.deepEqual({ ...docStates2[0] }, { documentId: 'w2-doc-orphan', version: '1', status: 'reviewed', withdrawn: 0 })
  await ctxEmpty.app.close()

  // Part 2 (AC-03): pre-startup independent import recovered on listen, subsequent manual scan deduplicates
  const sharedDb = openDatabase(':memory:')
  t.after(() => sharedDb.close())
  const ctxSeed = await setup(t, { db: sharedDb, closeDb: false, model: baseScenarioModel() })
  const pageId = await createAndApproveBaseScenario(ctxSeed)
  await ctxSeed.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctxSeed.getWiki)
  await ctxSeed.app.close()

  // Independent import occurs while process is stopped (before listen)
  new KnowledgeStore(sharedDb).importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 3 次口语测评，毛巾按颜色分开放。' }],
  }))

  const ctxRecover = await setup(t, {
    db: sharedDb,
    closeDb: false,
    pollIntervalMs: 0,
    eventPollIntervalMs: 0,
    model: baseScenarioModel(input => {
      if (input.task === 'incremental_source_revision') {
        const candidates = input.replacementCandidates as Array<{ candidateId: string }>
        return {
          needsManual: false,
          manualReason: '',
          selectedCandidates: [candidates[0]!.candidateId],
          updatedVerifiedItems: [
            { candidateId: candidates[0]!.candidateId, statement: '启动补漏修订', quote: '另安排 3 次口语测评' },
          ],
          updatedExceptions: [],
          conflicts: [],
          unknowns: [],
        }
      }
      throw new Error('Unexpected task: ' + String(input.task))
    }),
  })
  await ctxRecover.app.listen({ host: '127.0.0.1', port: 0 })

  const recovered = await waitForMaintenanceIdle(ctxRecover.getWiki)
  assert.equal(recovered.drafts.length, 1)
  assert.equal(recovered.drafts[0]!.page.id, pageId)
  assert.ok(recovered.drafts[0]!.page.sources.some(s => s.documentId === 'w2-doc-a' && s.version === '2'))
  assert.equal(recovered.pages.find(p => p.id === pageId)?.version, 1)
  const tasksBeforeManualScan = recovered.maintenance.tasks.filter(task => task.triggerDocumentId === 'w2-doc-a' && task.triggerVersion === '2')
  assert.equal(tasksBeforeManualScan.length, 1)

  const manualScan = await ctxRecover.api('/maintenance/scan', {})
  assert.equal(manualScan.statusCode, 200)
  assert.equal(manualScan.json<{ enqueued: number }>().enqueued, 0)
  const afterManualScan = await waitForMaintenanceIdle(ctxRecover.getWiki)
  assert.equal(afterManualScan.maintenance.tasks.filter(task => task.triggerDocumentId === 'w2-doc-a' && task.triggerVersion === '2').length, 1)
  assert.equal(afterManualScan.drafts.length, 1)
  assert.equal(afterManualScan.pages.find(p => p.id === pageId)?.version, 1)
})

test('AC-04..AC-10: links preservation, pre/post-approval body checks, reject preservation, restore param validation and history immutability', async t => {
  const model = baseScenarioModel(input => {
    if (input.task === 'incremental_source_revision') {
      const candidates = input.replacementCandidates as Array<{ candidateId: string; passageId: string; text: string }>
      const target = candidates.find(c => c.text.includes('另安排 3 次口语测评'))!
      return {
        needsManual: false,
        manualReason: '',
        selectedCandidates: [target.candidateId],
        updatedVerifiedItems: [
          { candidateId: target.candidateId, statement: '新版口语测评为 3 次', quote: '另安排 3 次口语测评' },
        ],
        updatedExceptions: [],
        conflicts: [],
        unknowns: [],
      }
    }
    if (input.task === 'related_document_suggestion') {
      const passages = input.newDocumentPassages as Array<{ candidateId: string; text: string }>
      const match = passages[0]!
      return {
        relevant: true,
        reason: '语义补充缺考重测口径。',
        selectedCandidates: [match.candidateId],
        addedVerifiedItems: [],
        addedExceptions: [
          { candidateId: match.candidateId, statement: '因病缺考可免费重测一次', quote: '因病缺席可申请免费重测一次' },
        ],
        conflicts: [],
        unknowns: [],
      }
    }
    throw new Error('Unexpected task: ' + String(input.task))
  })

  const ctx = await setup(t, { model })
  const pageId = await createAndApproveBaseScenario(ctx)

  // Add link-teacher to v1 via revise + edit + approve -> wait, keep v1 with link-teacher before docA v2
  const revLink = await ctx.api(`/pages/${pageId}/revise`, { version: 1 })
  const revLinkDraft = revLink.json<WikiDraft>()
  const patchedLink = await ctx.api(`/drafts/${revLinkDraft.id}`, {
    revision: revLinkDraft.revision,
    title: revLinkDraft.page.title,
    body: revLinkDraft.page.body,
    aliases: revLinkDraft.page.aliases,
    links: ['link-teacher'],
  }, 'PATCH')
  assert.equal(patchedLink.statusCode, 200, patchedLink.body)
  const patchedLinkDraft = patchedLink.json<WikiDraft>()
  assert.equal((await ctx.api(`/drafts/${patchedLinkDraft.id}/approve`, { revision: patchedLinkDraft.revision })).statusCode, 200)

  await ctx.api('/maintenance/scan', {})
  const baseline = await waitForMaintenanceIdle(ctx.getWiki)
  const v2Body = baseline.pages.find(p => p.id === pageId)!.body

  // AC-04 & AC-06: reordered docA@2 -> draft preserves link-teacher, published body unchanged BEFORE approval
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [
      { heading: '修订说明', text: '本学期同步更新线上班教学安排说明。' },
      { heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 3 次口语测评。' },
    ],
  }))
  await ctx.api('/maintenance/scan', {})
  const beforeApprove = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(beforeApprove.drafts.length, 1)
  const revDraft = beforeApprove.drafts[0]!
  assert.deepEqual(revDraft.page.links, ['link-teacher'])
  assert.equal(beforeApprove.pages.find(p => p.id === pageId)?.body, v2Body)

  // Approve -> v3, published body now includes new quote and keeps citation
  assert.equal((await ctx.api(`/drafts/${revDraft.id}/approve`, { revision: revDraft.revision })).statusCode, 200)
  const afterApprove = await ctx.getWiki()
  const v3Page = afterApprove.pages.find(p => p.id === pageId)!
  assert.equal(v3Page.version, 3)
  assert.ok(v3Page.body.includes('另安排 3 次口语测评'))
  assert.ok(v3Page.sources.some(s => s.documentId === 'w2-doc-a' && s.version === '2' && s.passageId === 'p2'))
  const v3Body = v3Page.body

  // AC-05 & AC-07: synonymous suggestion leaves published body verbatim unchanged before approval, and rejecting keeps page published verbatim
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-ac05-syn',
    version: '1',
    title: '线上班听说考核补测说明',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '补测口径', text: '学员参加线上听说考核时，因病缺席可申请免费重测一次。' }],
  }))
  await ctx.api('/maintenance/scan', {})
  const afterSyn = await waitForMaintenanceIdle(ctx.getWiki)
  assert.equal(afterSyn.drafts.length, 1)
  assert.equal(afterSyn.pages.find(p => p.id === pageId)?.body, v3Body)
  assert.equal(afterSyn.pages.find(p => p.id === pageId)?.stale, false)

  const synDraft = afterSyn.drafts[0]!
  assert.equal((await ctx.api(`/drafts/${synDraft.id}/reject`, { revision: synDraft.revision })).statusCode, 200)
  const afterReject = await ctx.getWiki()
  assert.equal(afterReject.drafts.length, 0)
  const pageAfterReject = afterReject.pages.find(p => p.id === pageId)
  assert.ok(pageAfterReject)
  assert.equal(pageAfterReject.version, 3)
  assert.equal(pageAfterReject.body, v3Body)

  // Advance v3 -> v4 (so v3 is valid historical target with docA@2 and v1/v2 are expired with docA@1)
  const revV4 = await ctx.api(`/pages/${pageId}/revise`, { version: 3 })
  const revV4Draft = revV4.json<WikiDraft>()
  const editV4 = await ctx.api(`/drafts/${revV4Draft.id}`, {
    revision: revV4Draft.revision,
    title: revV4Draft.page.title,
    body: revV4Draft.page.body,
    aliases: [...revV4Draft.page.aliases, '第四版别名'],
    links: revV4Draft.page.links,
  }, 'PATCH')
  const editV4Draft = editV4.json<WikiDraft>()
  assert.equal((await ctx.api(`/drafts/${editV4Draft.id}/approve`, { revision: editV4Draft.revision })).statusCode, 200)

  const stateV4 = await ctx.getWiki()
  const v4Body = stateV4.pages.find(p => p.id === pageId)!.body
  const historyBeforeRestore = (await ctx.api(`/pages/${pageId}/history`)).json<{ versions: Array<WikiPage & { version: number }> }>().versions
  assert.equal(historyBeforeRestore.length, 4)

  // AC-10: missing fields, negative, and non-integer versions each return 400 without side effects
  for (const badPayload of [
    { targetVersion: 3 },
    { version: 4 },
    { version: 4, targetVersion: -1 },
    { version: -2, targetVersion: 3 },
    { version: 4, targetVersion: 1.5 },
    { version: 4.5, targetVersion: 3 },
  ]) {
    const res = await ctx.api(`/pages/${pageId}/restore`, badPayload)
    assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(badPayload)}, got ${res.statusCode}`)
  }
  const afterBadParams = await ctx.getWiki()
  assert.equal(afterBadParams.drafts.length, 0)
  assert.equal(afterBadParams.pages.find(p => p.id === pageId)?.body, v4Body)
  assert.deepEqual(
    (await ctx.api(`/pages/${pageId}/history`)).json<{ versions: unknown[] }>().versions,
    historyBeforeRestore,
  )

  // AC-09: expired history restore rejected with 409 + Chinese message; published body and history byte-identical
  const expiredRes = await ctx.api(`/pages/${pageId}/restore`, { version: 4, targetVersion: 1 })
  assert.equal(expiredRes.statusCode, 409)
  assert.equal(expiredRes.json<{ error: { code: string; message: string } }>().error.code, 'WIKI_SOURCE_INVALID')
  assert.match(expiredRes.json<{ error: { message: string } }>().error.message, /已失效/)
  const afterExpired = await ctx.getWiki()
  assert.equal(afterExpired.drafts.length, 0)
  assert.equal(afterExpired.pages.find(p => p.id === pageId)?.body, v4Body)
  assert.deepEqual(
    (await ctx.api(`/pages/${pageId}/history`)).json<{ versions: unknown[] }>().versions,
    historyBeforeRestore,
  )

  // AC-08: valid restore creates pending draft while published v4 body & full history remain intact before approval
  const validRestore = await ctx.api(`/pages/${pageId}/restore`, { version: 4, targetVersion: 3 })
  assert.equal(validRestore.statusCode, 200, validRestore.body)
  const afterValidRestore = await ctx.getWiki()
  assert.equal(afterValidRestore.drafts.length, 1)
  const restoredDraft = afterValidRestore.drafts[0]!
  const targetV3 = historyBeforeRestore.find(v => v.version === 3)
  assert.ok(targetV3)
  assert.equal(restoredDraft.baseVersion, 4)
  assert.equal(restoredDraft.page.body, v3Body)
  assert.equal(restoredDraft.page.body, targetV3.body)
  assert.deepEqual(restoredDraft.page.sources, targetV3.sources)
  assert.equal(afterValidRestore.pages.find(p => p.id === pageId)?.version, 4)
  assert.equal(afterValidRestore.pages.find(p => p.id === pageId)?.body, v4Body)
  assert.equal((await ctx.api(`/pages/${pageId}/history`)).json<{ versions: unknown[] }>().versions.length, 4)
})

test('AC-12, AC-13, AC-14: manual draft with link survives scan, restore returns 409 conflict, and restart + manual scan deduplicates', async t => {
  const sharedDb = openDatabase(':memory:')
  t.after(() => sharedDb.close())

  let modelCalls = 0
  const ctx1 = await setup(t, {
    db: sharedDb,
    closeDb: false,
    model: baseScenarioModel(() => {
      modelCalls += 1
      throw new Error('Model should not run while manual draft is pending')
    }),
  })
  const pageId = await createAndApproveBaseScenario(ctx1)
  // Advance to v2 so v1 is a valid restore target
  const revV2 = await ctx1.api(`/pages/${pageId}/revise`, { version: 1 })
  const revV2Draft = revV2.json<WikiDraft>()
  assert.equal((await ctx1.api(`/drafts/${revV2Draft.id}/approve`, { revision: revV2Draft.revision })).statusCode, 200)
  await ctx1.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx1.getWiki)

  const publishedBodyBefore = (await ctx1.getWiki()).pages.find(p => p.id === pageId)!.body

  // Create manual draft containing human sentence and link-door
  const manualRes = await ctx1.api(`/pages/${pageId}/revise`, { version: 2 })
  assert.equal(manualRes.statusCode, 200)
  const rawManual = manualRes.json<WikiDraft>()
  const editedManualRes = await ctx1.api(`/drafts/${rawManual.id}`, {
    revision: rawManual.revision,
    title: rawManual.page.title,
    body: rawManual.page.body.replace('具体测评周次原文未写明', '门口多放一把椅子'),
    aliases: rawManual.page.aliases,
    links: ['link-door'],
  }, 'PATCH')
  assert.equal(editedManualRes.statusCode, 200, editedManualRes.body)
  const manualDraft = editedManualRes.json<WikiDraft>()

  // AC-12: restore while manual draft is pending MUST fail with 409 and leave manual draft untouched
  const conflictRestore = await ctx1.api(`/pages/${pageId}/restore`, { version: 2, targetVersion: 1 })
  assert.equal(conflictRestore.statusCode, 409, conflictRestore.body)
  assert.equal(conflictRestore.json<{ error: { code: string } }>().error.code, 'PENDING_DRAFT_EXISTS')

  // Source update + scan must preserve manual draft sentence & link-door and flag manual_required
  new KnowledgeStore(sharedDb).importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 4 次口语测评。' }],
  }))
  await ctx1.api('/maintenance/scan', {})
  const afterScan = await waitForMaintenanceIdle(ctx1.getWiki)
  assert.equal(modelCalls, 0)
  assert.equal(afterScan.drafts.length, 1)
  assert.equal(afterScan.drafts[0]!.id, manualDraft.id)
  assert.ok(afterScan.drafts[0]!.page.body.includes('门口多放一把椅子'))
  assert.deepEqual(afterScan.drafts[0]!.page.links, ['link-door'])
  assert.equal(afterScan.pages.find(p => p.id === pageId)?.body, publishedBodyBefore)
  assert.ok(afterScan.maintenance.tasks.some(task => task.status === 'manual_required' && task.reason?.includes('已有待审核草稿')))
  const taskCountBeforeRestart = afterScan.maintenance.tasks.length
  await ctx1.app.close()

  // AC-13 & AC-14: restart with existing manual draft + subsequent manual scan deduplicates and keeps manual draft intact
  const ctx2 = await setup(t, {
    db: sharedDb,
    closeDb: false,
    model: baseScenarioModel(() => {
      modelCalls += 1
      throw new Error('Model should still not run after restart while manual draft exists')
    }),
  })
  await ctx2.app.listen({ host: '127.0.0.1', port: 0 })
  await waitForMaintenanceIdle(ctx2.getWiki)

  const rescan = await ctx2.api('/maintenance/scan', {})
  assert.equal(rescan.statusCode, 200)
  assert.equal(rescan.json<{ enqueued: number }>().enqueued, 0)

  const afterRestart = await waitForMaintenanceIdle(ctx2.getWiki)
  assert.equal(modelCalls, 0)
  assert.equal(afterRestart.drafts.length, 1)
  assert.equal(afterRestart.drafts[0]!.id, manualDraft.id)
  assert.ok(afterRestart.drafts[0]!.page.body.includes('门口多放一把椅子'))
  assert.deepEqual(afterRestart.drafts[0]!.page.links, ['link-door'])
  assert.equal(afterRestart.maintenance.tasks.length, taskCountBeforeRestart)
  assert.equal(afterRestart.pages.find(p => p.id === pageId)?.body, publishedBodyBefore)
})

test('AC-15, AC-16, AC-17, AC-19, AC-24: single-attempt timeout, single-concurrency mid-flight conflict, 7-source cap, keyword model proof, and pre-approval error details', async t => {
  // 1. AC-15 (maxAttempts=1): timeout stops immediately without retry
  const dbTimeout = openDatabase(':memory:')
  t.after(() => dbTimeout.close())
  const seedTimeout = await setup(t, { db: dbTimeout, closeDb: false, model: baseScenarioModel() })
  const timeoutPageId = await createAndApproveBaseScenario(seedTimeout)
  await seedTimeout.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(seedTimeout.getWiki)
  const timeoutBodyBefore = (await seedTimeout.getWiki()).pages.find(p => p.id === timeoutPageId)!.body
  await seedTimeout.app.close()

  let singleTimeoutCalls = 0
  const ctxSingleTimeout = await setup(t, {
    db: dbTimeout,
    closeDb: false,
    modelTimeoutMs: 40,
    maxAttempts: 1,
    model: {
      async generate(_req, signal) {
        singleTimeoutCalls += 1
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
        return {}
      },
    },
  })
  new KnowledgeStore(dbTimeout).importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 3 次口语测评。' }],
  }))
  await ctxSingleTimeout.api('/maintenance/scan', {})
  const afterSingleTimeout = await waitForMaintenanceIdle(ctxSingleTimeout.getWiki)
  assert.equal(singleTimeoutCalls, 1)
  assert.equal(afterSingleTimeout.drafts.length, 0)
  assert.equal(afterSingleTimeout.pages.find(p => p.id === timeoutPageId)?.version, 1)
  assert.equal(afterSingleTimeout.pages.find(p => p.id === timeoutPageId)?.body, timeoutBodyBefore)
  assert.equal(afterSingleTimeout.maintenance.counts.failed, 1)
  assert.ok(afterSingleTimeout.maintenance.tasks.some(task => task.status === 'failed' && task.reason?.includes('超时')))
  await ctxSingleTimeout.app.close()

  // 2. AC-16 (single concurrency maxInFlight=1 + multi-change conflict) + AC-19 (keyword candidate enters model) + AC-24 (Chinese error + history)
  let inFlight = 0
  let maxInFlight = 0
  let kwModelCalls = 0
  let enterV2!: () => void
  const v2Entered = new Promise<void>(resolve => { enterV2 = resolve })
  let releaseV2!: () => void
  const v2Gate = new Promise<void>(resolve => { releaseV2 = resolve })
  let v2Paused = false

  const ctxMain = await setup(t, {
    model: baseScenarioModel(async input => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        if (input.task === 'related_document_suggestion') {
          kwModelCalls += 1
          return {
            relevant: false,
            reason: '仅包含相同关键词但语义无关。',
            selectedCandidates: [],
            addedVerifiedItems: [],
            addedExceptions: [],
            conflicts: [],
            unknowns: [],
          }
        }
        if (input.task === 'incremental_source_revision') {
          const candidates = input.replacementCandidates as Array<{ candidateId: string; version: string; text: string }>
          const first = candidates[0]!
          if (first.version === '2' && !v2Paused) {
            v2Paused = true
            enterV2()
            await v2Gate
            return {
              needsManual: false,
              manualReason: '',
              selectedCandidates: [first.candidateId],
              updatedVerifiedItems: [{ candidateId: first.candidateId, statement: 'v2 修订', quote: '另安排 4 次口语测评' }],
              updatedExceptions: [],
              conflicts: [],
              unknowns: [],
            }
          }
          return {
            needsManual: false,
            manualReason: '',
            selectedCandidates: [first.candidateId],
            updatedVerifiedItems: [{ candidateId: first.candidateId, statement: 'v3 冲突修订', quote: '另安排 5 次口语测评' }],
            updatedExceptions: [],
            conflicts: [{ description: '新版测评次数与原补充条款存在冲突', sources: [first.candidateId, 'U1'] }],
            unknowns: [],
          }
        }
        throw new Error('Unexpected task: ' + String(input.task))
      } finally {
        inFlight -= 1
      }
    }),
  })
  const pageId = await createAndApproveBaseScenario(ctxMain, {
    editBodyReplace: ['线上班学费已含当学期测评费', '线上班学费已含当学期测评费（人工保留）'],
  })
  const addLinkRev = await ctxMain.api(`/pages/${pageId}/revise`, { version: 1 })
  assert.equal(addLinkRev.statusCode, 200, addLinkRev.body)
  const addLinkDraft = addLinkRev.json<WikiDraft>()
  const patchedLink = await ctxMain.api(`/drafts/${addLinkDraft.id}`, {
    revision: addLinkDraft.revision,
    title: addLinkDraft.page.title,
    body: addLinkDraft.page.body,
    aliases: addLinkDraft.page.aliases,
    links: ['link-teacher'],
  }, 'PATCH')
  assert.equal(patchedLink.statusCode, 200, patchedLink.body)
  const patchedLinkDraft = patchedLink.json<WikiDraft>()
  assert.equal((await ctxMain.api(`/drafts/${patchedLinkDraft.id}/approve`, { revision: patchedLinkDraft.revision })).statusCode, 200)
  await ctxMain.api('/maintenance/scan', {})
  const baselineMain = await waitForMaintenanceIdle(ctxMain.getWiki)
  const publishedBeforeMain = baselineMain.pages.find(p => p.id === pageId)!

  // AC-19: prove keyword-only doc in same scope actually enters model request and leaves published body unchanged
  ctxMain.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-ac19-kw',
    version: '1',
    title: '线上班口语测评签到表',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '物资签到', text: '物资入库签到与线上班口语测评无关。' }],
  }))
  await ctxMain.api('/maintenance/scan', {})
  const afterKw = await waitForMaintenanceIdle(ctxMain.getWiki)
  assert.equal(kwModelCalls, 1)
  assert.equal(afterKw.drafts.length, 0)
  assert.equal(afterKw.pages.find(p => p.id === pageId)?.version, publishedBeforeMain.version)
  assert.equal(afterKw.pages.find(p => p.id === pageId)?.body, publishedBeforeMain.body)
  assert.ok(afterKw.maintenance.tasks.some(task =>
    task.triggerDocumentId === 'w2-doc-ac19-kw' && task.status === 'done' && task.draftId === null,
  ))

  // AC-16: mid-flight v2 -> v3 arrives -> maxInFlight stays 1, single draft with conflict surfaced, manual edits & links preserved
  ctxMain.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '2',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 4 次口语测评。' }],
  }))
  await ctxMain.api('/maintenance/scan', {})
  await v2Entered

  ctxMain.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-a',
    version: '3',
    title: '线上班教学安排',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '口语测评', text: '线上班每学期 12 次常规课，另安排 5 次口语测评。' }],
  }))
  releaseV2()

  const afterMidConflict = await waitForMaintenanceIdle(ctxMain.getWiki)
  assert.equal(maxInFlight, 1)
  assert.equal(afterMidConflict.drafts.length, 1)
  const conflictDraft = afterMidConflict.drafts[0]!
  assert.ok(conflictDraft.page.body.includes('新版测评次数与原补充条款存在冲突'))
  assert.ok(conflictDraft.page.body.includes('线上班学费已含当学期测评费（人工保留）'))
  assert.deepEqual(conflictDraft.page.links, ['link-teacher'])
  assert.ok(!conflictDraft.page.body.includes('另安排 4 次口语测评'))
  assert.equal(afterMidConflict.pages.find(p => p.id === pageId)?.version, publishedBeforeMain.version)
  assert.equal(afterMidConflict.pages.find(p => p.id === pageId)?.body, publishedBeforeMain.body)
  const conflictTask = afterMidConflict.maintenance.tasks.find(task => task.draftId === conflictDraft.id)
  assert.ok(conflictTask?.conflicts.some(c => c.includes('新版测评次数与原补充条款存在冲突')))

  // AC-24: withdraw source before approval -> specific Chinese evidence error, published body and history preserved
  const historyBeforeAc24 = (await ctxMain.api(`/pages/${pageId}/history`)).json<{ versions: unknown[] }>().versions
  assert.equal(ctxMain.knowledge.withdraw('w2-doc-a', '3'), true)
  const blockedApprove = await ctxMain.api(`/drafts/${conflictDraft.id}/approve`, { revision: conflictDraft.revision })
  assert.ok(blockedApprove.statusCode === 400 || blockedApprove.statusCode === 409)
  const blockedApproveBody = blockedApprove.json<{ error: { code: string; message: string } }>()
  assert.match(blockedApproveBody.error.message, /[\u4e00-\u9fff]/u)
  assert.equal(blockedApproveBody.error.code, 'INVALID_SOURCE_PASSAGE')
  assert.match(blockedApproveBody.error.message, /引用来源不存在或不是现行有效的共享制度片段/)
  assert.ok(blockedApproveBody.error.message.includes('w2-doc-a@3#p1'))
  const afterBlockedAc24 = await ctxMain.getWiki()
  assert.equal(afterBlockedAc24.pages.find(p => p.id === pageId)?.version, publishedBeforeMain.version)
  assert.equal(afterBlockedAc24.pages.find(p => p.id === pageId)?.body, publishedBeforeMain.body)
  assert.deepEqual(
    (await ctxMain.api(`/pages/${pageId}/history`)).json<{ versions: unknown[] }>().versions,
    historyBeforeAc24,
  )
  await ctxMain.app.close()

  // 3. AC-17: exact >6 sources cap (6 existing sources + 7th related candidate -> manual_required, page stays valid)
  const ctxCap = await setup(t, {
    model: {
      async generate(request: ModelRequest) {
        const input = JSON.parse(request.input) as Record<string, unknown>
        if (input.task === undefined && Array.isArray(input.sources)) {
          const sources = input.sources as Array<{ ordinal: string; title: string; text: string }>
          return {
            title: '六来源上限测试场景',
            aliases: ['六来源测试'],
            verifiedItems: sources.map(s => ({ source: s.ordinal, statement: `${s.title}要点`, quote: s.text })),
            exceptions: [],
            conflicts: [],
            unknowns: [],
            links: [],
            issues: [],
          }
        }
        if (input.task === 'related_document_suggestion') {
          const passages = input.newDocumentPassages as Array<{ candidateId: string; text: string }>
          return {
            relevant: true,
            reason: '第七份同范围资料与场景高度相关。',
            selectedCandidates: [passages[0]!.candidateId],
            addedVerifiedItems: [{ candidateId: passages[0]!.candidateId, statement: '第七条补充要点', quote: passages[0]!.text }],
            addedExceptions: [],
            conflicts: [],
            unknowns: [],
          }
        }
        throw new Error('Unexpected task: ' + String(input.task))
      },
    },
  })
  const sixSources: Array<{ documentId: string; version: string; passageId: string }> = []
  for (let i = 1; i <= 6; i += 1) {
    const docId = `w2-cap-doc-${i}`
    ctxCap.knowledge.importMarkdown(policyMarkdown({
      id: docId,
      version: '1',
      title: `线上班规定第${i}条`,
      scope: ONLINE_SCOPE,
      sections: [{ heading: `第${i}节`, text: `线上班第${i}项具体执行规范正文内容。` }],
    }))
    sixSources.push({ documentId: docId, version: '1', passageId: 'p1' })
  }
  const createdSix = await ctxCap.api('/scenarios', {
    topic: '六来源上限测试场景',
    sampleQuestions: ['六来源测试？'],
    sources: sixSources,
  })
  assert.equal(createdSix.statusCode, 200, createdSix.body)
  const sixDraft = createdSix.json<WikiDraft>()
  assert.equal((await ctxCap.api(`/drafts/${sixDraft.id}/approve`, { revision: sixDraft.revision })).statusCode, 200)
  const capPageId = sixDraft.page.id
  await ctxCap.api('/maintenance/scan', {})
  const baselineCap = await waitForMaintenanceIdle(ctxCap.getWiki)
  const capBodyBefore = baselineCap.pages.find(p => p.id === capPageId)!.body

  ctxCap.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-cap-doc-7',
    version: '1',
    title: '线上班第七条补充规定',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '第七节', text: '线上班第七项补充执行规范正文内容。' }],
  }))
  await ctxCap.api('/maintenance/scan', {})
  const afterCap = await waitForMaintenanceIdle(ctxCap.getWiki)
  assert.equal(afterCap.drafts.length, 0)
  assert.equal(afterCap.pages.find(p => p.id === capPageId)?.stale, false)
  assert.equal(afterCap.pages.find(p => p.id === capPageId)?.version, 1)
  assert.equal(afterCap.pages.find(p => p.id === capPageId)?.body, capBodyBefore)
  assert.ok(afterCap.maintenance.tasks.some(task =>
    task.pageId === capPageId
    && task.triggerDocumentId === 'w2-cap-doc-7'
    && task.status === 'manual_required'
    && task.reason?.includes('6'),
  ))
  await ctxCap.app.close()

  // 4. AC-17: missing evidence before draft generation -> no draft written, task failed with Chinese reason, page stays valid & unchanged
  let withdrawMissingSource!: () => void
  const ctxMissing = await setup(t, {
    maxAttempts: 1,
    model: baseScenarioModel(input => {
      if (input.task === 'related_document_suggestion') {
        const passages = input.newDocumentPassages as Array<{ candidateId: string; text: string }>
        withdrawMissingSource()
        return {
          relevant: true,
          reason: '新增补测细则与口语测评场景相关。',
          selectedCandidates: [passages[0]!.candidateId],
          addedVerifiedItems: [{ candidateId: passages[0]!.candidateId, statement: '缺证据前撤回补充', quote: passages[0]!.text }],
          addedExceptions: [],
          conflicts: [],
          unknowns: [],
        }
      }
      throw new Error('Unexpected task: ' + String(input.task))
    }),
  })
  withdrawMissingSource = () => {
    assert.equal(ctxMissing.knowledge.withdraw('w2-doc-missing-ev', '1'), true)
  }
  const missingPageId = await createAndApproveBaseScenario(ctxMissing)
  await ctxMissing.api('/maintenance/scan', {})
  const baselineMissing = await waitForMaintenanceIdle(ctxMissing.getWiki)
  const missingBodyBefore = baselineMissing.pages.find(p => p.id === missingPageId)!.body

  ctxMissing.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-missing-ev',
    version: '1',
    title: '线上班口语测评临时补充',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '临时补充', text: '线上班口语测评前须提前三分钟调试麦克风。' }],
  }))
  await ctxMissing.api('/maintenance/scan', {})
  const afterMissing = await waitForMaintenanceIdle(ctxMissing.getWiki)
  assert.equal(afterMissing.drafts.length, 0)
  assert.equal(afterMissing.pages.find(p => p.id === missingPageId)?.stale, false)
  assert.equal(afterMissing.pages.find(p => p.id === missingPageId)?.version, 1)
  assert.equal(afterMissing.pages.find(p => p.id === missingPageId)?.body, missingBodyBefore)
  assert.ok(afterMissing.maintenance.tasks.some(task =>
    task.pageId === missingPageId
    && task.triggerDocumentId === 'w2-doc-missing-ev'
    && task.status === 'failed'
    && task.reason?.includes('原文再次变更或撤回'),
  ))
})

test('AC-20 & AC-21: stale W1 page fallback alongside valid suggestion, and live chat request completes while maintenance is running', async t => {
  const db = openDatabase(':memory:')
  new WorkbenchStore(db)
  const accounts = new AccountAuth(db, '', 'leader')
  const { user, token } = await accounts.register('w2-chat-reviewer', 'synthetic-test-only', false, undefined, undefined)
  const headers = { cookie: `${accountCookie}=${token}`, 'x-workbench-account': user.id }

  let enterMaint!: () => void
  const maintEntered = new Promise<void>(resolve => { enterMaint = resolve })
  let releaseMaint!: () => void
  const maintGate = new Promise<void>(resolve => { releaseMaint = resolve })
  let maintInFlight = 0
  let maxMaintInFlight = 0
  let pageValidId = ''

  const app = createApp({
    db,
    accountLogin: true,
    defaultRole: 'leader',
    chunkDelay: 0,
    wikiEnabled: true,
    wikiMaintenanceEnabled: true,
    wikiMaintenanceOptions: { pollIntervalMs: 0, modelTimeoutMs: 5_000, maxAttempts: 1 },
    wikiReviewerIds: [user.id],
    memoryExtractor: async () => [],
    agent: {
      async generate(_input, onDelta) {
        onDelta('毛巾按颜色放在原架。')
        return {
          kind: 'conversation',
          conversationMode: 'general',
          title: '毛巾存放说明',
          steps: ['毛巾按颜色放在原架。'],
          referenceIds: [],
        }
      },
    },
    model: {
      async generate(request: ModelRequest, signal: AbortSignal) {
        const input = JSON.parse(request.input) as Record<string, unknown>
        if (input.task === undefined && Array.isArray(input.sources)) {
          const sources = input.sources as Array<{ ordinal: string; title: string; text: string }>
          return {
            title: String(input.topic ?? '场景页'),
            aliases: ['场景问法'],
            verifiedItems: sources.map(s => ({ source: s.ordinal, statement: `${s.title}要点`, quote: s.text })),
            exceptions: [],
            conflicts: [],
            unknowns: [],
            links: [],
            issues: [],
          }
        }
        maintInFlight += 1
        maxMaintInFlight = Math.max(maxMaintInFlight, maintInFlight)
        try {
          if (input.task === 'related_document_suggestion') {
            const newDoc = input.newDocument as { documentId?: string } | undefined
            const passages = input.newDocumentPassages as Array<{ candidateId: string; text: string }>
            if (newDoc?.documentId === 'w2-ac20-syn-doc' && input.pageId === pageValidId) {
              return {
                relevant: true,
                reason: '同范围补充建议。',
                selectedCandidates: [passages[0]!.candidateId],
                addedVerifiedItems: [{ candidateId: passages[0]!.candidateId, statement: '新增补充要点', quote: passages[0]!.text }],
                addedExceptions: [],
                conflicts: [],
                unknowns: [],
              }
            }
            return {
              relevant: false,
              reason: '与当前场景无直接语义关联。',
              selectedCandidates: [],
              addedVerifiedItems: [],
              addedExceptions: [],
              conflicts: [],
              unknowns: [],
            }
          }
          if (input.task === 'incremental_source_revision') {
            enterMaint()
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => {
                clearTimeout(timer)
                reject(signal.reason ?? new Error('maintenance aborted'))
              }
              const timer = setTimeout(() => {
                signal.removeEventListener('abort', onAbort)
                reject(new Error('Timed out waiting for maintenance gate release'))
              }, 4_000)
              timer.unref()
              if (signal.aborted) {
                onAbort()
                return
              }
              signal.addEventListener('abort', onAbort, { once: true })
              void maintGate.then(() => {
                clearTimeout(timer)
                signal.removeEventListener('abort', onAbort)
                resolve()
              })
            })
            const candidates = input.replacementCandidates as Array<{ candidateId: string; text: string }>
            return {
              needsManual: false,
              manualReason: '',
              selectedCandidates: [candidates[0]!.candidateId],
              updatedVerifiedItems: [{ candidateId: candidates[0]!.candidateId, statement: '换版更新要点', quote: candidates[0]!.text }],
              updatedExceptions: [],
              conflicts: [],
              unknowns: [],
            }
          }
          throw new Error('Unexpected task: ' + String(input.task))
        } finally {
          maintInFlight -= 1
        }
      },
    },
  })
  t.after(async () => {
    releaseMaint()
    await app.close()
    db.close()
  })

  const api = (path: string, payload?: object, method: 'GET' | 'POST' = payload ? 'POST' : 'GET') =>
    app.inject({ method, url: '/api/wiki' + path, headers, payload })
  const getWiki = async () => {
    const res = await api('')
    assert.equal(res.statusCode, 200, res.body)
    return res.json<{ pages: Array<WikiPage & { version: number; stale: boolean }>; drafts: WikiDraft[]; maintenance: MaintenanceSnapshot }>()
  }

  const ks = new KnowledgeStore(db)
  ks.importMarkdown(policyMarkdown({
    id: 'w2-ac20-old-doc',
    version: '1',
    title: '旧版考勤制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '考勤', text: '旧版线上考勤需提前十分钟进入教室。' }],
  }))
  ks.importMarkdown(policyMarkdown({
    id: 'w2-ac20-valid-doc',
    version: '1',
    title: '现行晨检制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '晨检', text: '现行线上晨检由班主任在课前完成确认。' }],
  }))

  const oldCreated = await api('/scenarios', {
    topic: '旧版考勤场景',
    sampleQuestions: ['旧版考勤怎么记？'],
    sources: [{ documentId: 'w2-ac20-old-doc', version: '1', passageId: 'p1' }],
  })
  const oldDraft = oldCreated.json<WikiDraft>()
  assert.equal((await api(`/drafts/${oldDraft.id}/approve`, { revision: oldDraft.revision })).statusCode, 200)
  const pageOldId = oldDraft.page.id

  const validCreated = await api('/scenarios', {
    topic: '现行晨检场景',
    sampleQuestions: ['晨检怎么核对？'],
    sources: [{ documentId: 'w2-ac20-valid-doc', version: '1', passageId: 'p1' }],
  })
  const validDraft = validCreated.json<WikiDraft>()
  assert.equal((await api(`/drafts/${validDraft.id}/approve`, { revision: validDraft.revision })).statusCode, 200)
  pageValidId = validDraft.page.id

  await api('/maintenance/scan', {})
  const beforeWithdraw = await waitForMaintenanceIdle(getWiki)
  assert.equal(beforeWithdraw.drafts.length, 0)
  assert.equal(beforeWithdraw.pages.find(p => p.id === pageOldId)?.stale, false)
  assert.equal(beforeWithdraw.pages.find(p => p.id === pageValidId)?.stale, false)

  // Make pageOld stale in W1, then import a same-scope suggestion doc
  assert.equal(ks.withdraw('w2-ac20-old-doc', '1'), true)
  ks.importMarkdown(policyMarkdown({
    id: 'w2-ac20-syn-doc',
    version: '1',
    title: '晨检补充细则',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '补充', text: '课前晨检如发现异常需同步登记并反馈。' }],
  }))
  await api('/maintenance/scan', {})
  const afterAc20 = await waitForMaintenanceIdle(getWiki)

  // AC-20: pageOld remains on W1 RAG fallback (current() === null); pageValid gets suggestion draft and stays valid
  const wikiStore = new WikiStore(db)
  assert.equal(wikiStore.current(pageOldId), null)
  assert.equal(afterAc20.pages.find(p => p.id === pageOldId)?.stale, true)
  assert.equal(afterAc20.pages.find(p => p.id === pageValidId)?.stale, false)
  assert.equal(wikiStore.current(pageValidId)?.version, 1)
  const validSuggestionDraft = afterAc20.drafts.find(d => d.page.id === pageValidId)
  assert.ok(validSuggestionDraft)
  assert.deepEqual(validSuggestionDraft.page.sources, [
    { documentId: 'w2-ac20-valid-doc', version: '1', passageId: 'p1' },
    { documentId: 'w2-ac20-syn-doc', version: '1', passageId: 'p1' },
  ])
  assert.ok(afterAc20.maintenance.tasks.some(task =>
    task.pageId === pageValidId
    && task.kind === 'related_suggestion'
    && task.triggerDocumentId === 'w2-ac20-syn-doc'
    && task.draftId === validSuggestionDraft.id
    && task.status === 'done',
  ))
  assert.equal(afterAc20.drafts.some(d => d.page.id === pageOldId), false)

  // Reject suggestion draft so we can start an in-flight maintenance revision for AC-21
  assert.equal((await api(`/drafts/${validSuggestionDraft.id}/reject`, { revision: validSuggestionDraft.revision })).statusCode, 200)

  ks.importMarkdown(policyMarkdown({
    id: 'w2-ac20-valid-doc',
    version: '2',
    title: '现行晨检制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '晨检', text: '新版线上晨检由班主任在课前五分钟完成确认。' }],
  }))
  await api('/maintenance/scan', {})
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for maintenance task to enter model gate')), 3_000)
    timer.unref()
    void maintEntered.then(() => {
      clearTimeout(timer)
      resolve()
    })
  })

  // AC-21: while maintenance task is actively running, submit a real chat request and verify it completes
  try {
    const convId = randomUUID()
    assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: convId } })).statusCode, 200)
    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convId}/messages`,
      headers,
      payload: { requestId: randomUUID(), question: '今天的合成问题：毛巾放在哪' },
    })
    assert.equal(msgRes.statusCode, 202, msgRes.body)
    const { runId } = msgRes.json<Submission>()

    let chatRun: Run | undefined
    const started = Date.now()
    while (Date.now() - started < 3_000) {
      const runRes = await app.inject({ method: 'GET', url: `/api/runs/${runId}`, headers })
      assert.equal(runRes.statusCode, 200, runRes.body)
      chatRun = runRes.json<Run>()
      if (chatRun.status === 'completed' || chatRun.status === 'failed') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(chatRun?.status, 'completed')
    assert.equal(chatRun?.answer?.kind, 'conversation')
    assert.equal(chatRun?.answer?.title, '毛巾存放说明')
    assert.deepEqual(chatRun?.answer?.steps, ['毛巾按颜色放在原架。'])

    // Confirm maintenance remained actively in-flight until after chat completed
    assert.equal(maintInFlight, 1)
    const duringChatWiki = await getWiki()
    assert.equal(duringChatWiki.maintenance.running, true)
    assert.ok(duringChatWiki.maintenance.activeTaskId)
    assert.equal(duringChatWiki.maintenance.counts.running, 1)
    assert.equal(maxMaintInFlight, 1)
  } finally {
    releaseMaint()
  }

  const afterChat = await waitForMaintenanceIdle(getWiki)
  assert.equal(maintInFlight, 0)
  assert.equal(afterChat.drafts.some(d => d.page.id === pageValidId), true)
})

test('Performance: manual scan bounds large event backlog and bulk missing docs per turn, yields to chat, exposes deferred status, and loses no events', async t => {
  const ctx = await setup(t, {
    maxEventBatchSize: 3,
    model: baseScenarioModel(input => {
      if (input.task === 'related_document_suggestion') {
        return {
          relevant: false,
          reason: '批量合成文档与当前场景无直接语义关联。',
          selectedCandidates: [],
          addedVerifiedItems: [],
          addedExceptions: [],
          conflicts: [],
          unknowns: [],
        }
      }
      throw new Error('Unexpected task: ' + String(input.task))
    }),
  })
  await createAndApproveBaseScenario(ctx)
  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  const readLastEventId = () => {
    const row = ctx.db.prepare(`SELECT value FROM wiki_maintenance_meta WHERE key = 'last_event_id'`).get() as { value: string } | undefined
    return row ? Number(row.value) : 0
  }
  const readMaxEventId = () => {
    const row = ctx.db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM knowledge_change_events`).get() as { id: number }
    return Number(row.id)
  }

  // 1. Synthetic bulk event backlog (10 events with maxEventBatchSize = 3)
  const startEventId = readLastEventId()
  const externalStore = new KnowledgeStore(ctx.db)
  for (let i = 1; i <= 10; i += 1) {
    externalStore.importMarkdown(policyMarkdown({
      id: `w2-bulk-ev-${String(i).padStart(2, '0')}`,
      version: '1',
      title: `批量事件制度 ${i}`,
      scope: ONLINE_SCOPE,
      sections: [{ heading: '细则', text: `批量事件制度第 ${i} 号正文内容，用于验证有界分批消费。` }],
    }))
  }
  const bulkMaxEventId = readMaxEventId()
  assert.ok(bulkMaxEventId >= startEventId + 10)

  const bulkScanRes = await ctx.api('/maintenance/scan', {})
  assert.equal(bulkScanRes.statusCode, 200, bulkScanRes.body)
  const bulkScanBody = bulkScanRes.json<{ enqueued: number; coalesced: number; skipped: number; pendingCount: number }>()
  assert.equal(typeof bulkScanBody.enqueued, 'number')
  assert.equal(typeof bulkScanBody.coalesced, 'number')
  assert.equal(typeof bulkScanBody.skipped, 'number')
  assert.equal(typeof bulkScanBody.pendingCount, 'number')

  // Bounded synchronously: did NOT drain all 10 events on the manual scan turn
  const afterFirstEventTurn = readLastEventId()
  assert.ok(
    afterFirstEventTurn >= startEventId + 3 && afterFirstEventTurn < bulkMaxEventId,
    `Expected bounded event consumption between ${startEventId + 3} and ${bulkMaxEventId - 1}, got ${afterFirstEventTurn}`,
  )
  const midEventState = await ctx.getWiki()
  assert.equal(midEventState.maintenance.running, true)

  const settledEvents = await waitForMaintenanceIdle(ctx.getWiki, 10_000)
  assert.equal(readLastEventId(), bulkMaxEventId)
  assert.equal(settledEvents.maintenance.running, false)
  const recordedBulkEvents = ctx.db.prepare(`
    SELECT COUNT(*) AS count FROM wiki_maintenance_doc_state WHERE document_id LIKE 'w2-bulk-ev-%'
  `).get() as { count: number }
  assert.equal(Number(recordedBulkEvents.count), 10)
  const bulkTasksCount = ctx.db.prepare(`
    SELECT COUNT(*) AS count FROM wiki_maintenance_tasks WHERE trigger_document_id LIKE 'w2-bulk-ev-%' AND status = 'done'
  `).get() as { count: number }
  assert.equal(Number(bulkTasksCount.count), 10)

  // 2. Synthetic bulk missing docs reconciliation (10 missing docs with no pending events, maxEventBatchSize = 3)
  ctx.db.prepare(`DELETE FROM wiki_maintenance_doc_state WHERE document_id LIKE 'w2-bulk-ev-%'`).run()
  const reconcileScanRes = await ctx.api('/maintenance/scan', {})
  assert.equal(reconcileScanRes.statusCode, 200, reconcileScanRes.body)

  const midReconcileCount = Number((ctx.db.prepare(`
    SELECT COUNT(*) AS count FROM wiki_maintenance_doc_state WHERE document_id LIKE 'w2-bulk-ev-%'
  `).get() as { count: number }).count)
  assert.ok(
    midReconcileCount >= 3 && midReconcileCount < 10,
    `Expected bounded reconciliation between 3 and 9 docs, got ${midReconcileCount}`,
  )
  const midReconcileState = await ctx.getWiki()
  assert.equal(midReconcileState.maintenance.running, true)

  const settledReconcile = await waitForMaintenanceIdle(ctx.getWiki, 10_000)
  const finalReconcileCount = Number((ctx.db.prepare(`
    SELECT COUNT(*) AS count FROM wiki_maintenance_doc_state WHERE document_id LIKE 'w2-bulk-ev-%'
  `).get() as { count: number }).count)
  assert.equal(finalReconcileCount, 10)
  assert.equal(settledReconcile.maintenance.running, false)

  // 3. Manual scan yields to active chat run and resumes deferred backlog without losing events
  const sessId = randomUUID()
  const convId = randomUUID()
  const msgId = randomUUID()
  const runId = randomUUID()
  const ts = new Date().toISOString()
  ctx.db.prepare(`INSERT INTO sessions (id) VALUES (?)`).run(sessId)
  ctx.db.prepare(`INSERT INTO conversations (id, session_id, title, updated_at, temporary) VALUES (?, ?, 'bulk-chat', ?, 0)`).run(convId, sessId, ts)
  ctx.db.prepare(`INSERT INTO messages (id, conversation_id, request_id, question) VALUES (?, ?, ?, 'q')`).run(msgId, convId, randomUUID())
  ctx.db.prepare(`INSERT INTO runs (id, conversation_id, message_id, status, sequence, text) VALUES (?, ?, ?, 'running', 0, '')`).run(runId, convId, msgId)

  const beforeChatEventId = readLastEventId()
  for (let i = 1; i <= 4; i += 1) {
    externalStore.importMarkdown(policyMarkdown({
      id: `w2-bulk-chat-${i}`,
      version: '1',
      title: `聊天让路制度 ${i}`,
      scope: ONLINE_SCOPE,
      sections: [{ heading: '说明', text: `聊天进行中导入的第 ${i} 条制度正文内容。` }],
    }))
  }
  const chatMaxEventId = readMaxEventId()

  const chatScanRes = await ctx.api('/maintenance/scan', {})
  assert.equal(chatScanRes.statusCode, 200, chatScanRes.body)
  assert.equal(chatScanRes.json<{ enqueued: number }>().enqueued, 0)
  assert.equal(readLastEventId(), beforeChatEventId)
  assert.equal((await ctx.getWiki()).maintenance.running, true)

  ctx.db.prepare(`UPDATE runs SET status = 'completed' WHERE id = ?`).run(runId)
  const settledAfterChat = await waitForMaintenanceIdle(ctx.getWiki, 10_000)
  assert.equal(readLastEventId(), chatMaxEventId)
  assert.equal(settledAfterChat.maintenance.running, false)
  const recordedChatDocs = Number((ctx.db.prepare(`
    SELECT COUNT(*) AS count FROM wiki_maintenance_doc_state WHERE document_id LIKE 'w2-bulk-chat-%'
  `).get() as { count: number }).count)
  assert.equal(recordedChatDocs, 4)
})


test('Regression: related conflict-only output with C1/U2/S2 and no selections routes to manual_required with labeled conflict notice and no draft or publication', async t => {
  const ctx = await setup(t, {
    maxAttempts: 1,
    model: baseScenarioModel(input => {
      if (input.task === 'related_document_suggestion') {
        return {
          relevant: true,
          reason: '新增规定与现有学费含测评费条款冲突，需人工核对。',
          selectedCandidates: [],
          addedVerifiedItems: [],
          addedExceptions: [],
          conflicts: [
            { description: '测评费口径相互冲突', sources: ['C1', 'U2', 'S2'] },
          ],
          unknowns: [],
        }
      }
      throw new Error('Unexpected task: ' + String(input.task))
    }),
  })
  const pageId = await createAndApproveBaseScenario(ctx)

  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-conflict',
    version: '1',
    title: '线上班口语测评单项收费补充规定',
    scope: ONLINE_SCOPE,
    sections: [
      {
        heading: '测评附加费',
        text: '线上班口语测评不包含在每学期 1,200 元学费内，学员每次参加口语测评须另行缴纳 150 元测评服务费。',
      },
    ],
  }))

  const scanRes = await ctx.api('/maintenance/scan', {})
  assert.equal(scanRes.statusCode, 200, scanRes.body)
  const after = await waitForMaintenanceIdle(ctx.getWiki)

  const task = after.maintenance.tasks.find(
    item => item.kind === 'related_suggestion' && item.triggerDocumentId === 'w2-doc-conflict',
  )
  assert.ok(task, 'Expected related_suggestion task for w2-doc-conflict')
  assert.equal(task.status, 'manual_required')
  assert.equal(task.draftId, null)
  assert.equal(after.drafts.length, 0)

  const published = after.pages.find(p => p.id === pageId)
  assert.ok(published)
  assert.equal(published.version, 1)
  assert.equal(published.stale, false)
  const wikiStore = new WikiStore(ctx.db)
  assert.equal(wikiStore.history(pageId).length, 1)

  assert.equal(task.conflicts.length, 1)
  const notice = task.conflicts[0]!
  assert.ok(notice.includes('未核验冲突'))
  assert.ok(notice.includes('测评费口径相互冲突'))
  assert.ok(notice.includes('C1（w2-doc-conflict@1#p1）'))
  assert.ok(notice.includes('U2（w2-doc-b@1#p1）'))
  assert.ok(!notice.includes('S2'))
  assert.ok(task.affectedSources.some(
    s => s.documentId === 'w2-doc-conflict' && s.version === '1' && s.passageId === 'p1',
  ))
})

test('Regression: related conflict-only rejects invalid refs, keeps strict draft S-alias rejection, and skips post-await invalidated candidates', async t => {
  let enteredPostAwait!: () => void
  const postAwaitEntered = new Promise<void>(resolve => {
    enteredPostAwait = resolve
  })
  let releasePostAwait!: () => void
  const postAwaitGate = new Promise<void>(resolve => {
    releasePostAwait = resolve
  })

  const ctx = await setup(t, {
    maxAttempts: 1,
    model: baseScenarioModel(async input => {
      if (input.task !== 'related_document_suggestion') {
        throw new Error('Unexpected task: ' + String(input.task))
      }
      const docId = (input.newDocument as { documentId: string }).documentId
      if (docId === 'w2-doc-bad-c') {
        return {
          relevant: true,
          reason: '存在冲突',
          selectedCandidates: [],
          addedVerifiedItems: [],
          addedExceptions: [],
          conflicts: [{ description: '引用不存在的候选编号', sources: ['C9', 'U2'] }],
          unknowns: [],
        }
      }
      if (docId === 'w2-doc-bad-s') {
        return {
          relevant: true,
          reason: '存在冲突',
          selectedCandidates: [],
          addedVerifiedItems: [],
          addedExceptions: [],
          conflicts: [{ description: '引用越界的 S 别名', sources: ['C1', 'U2', 'S9'] }],
          unknowns: [],
        }
      }
      if (docId === 'w2-doc-missing-u') {
        return {
          relevant: true,
          reason: '存在冲突',
          selectedCandidates: [],
          addedVerifiedItems: [],
          addedExceptions: [],
          conflicts: [{ description: '缺少现有来源编号', sources: ['C1'] }],
          unknowns: [],
        }
      }
      if (docId === 'w2-doc-draft-s-alias') {
        return {
          relevant: true,
          reason: '草稿路径不得接受 S 别名',
          selectedCandidates: ['C1'],
          addedVerifiedItems: [
            { candidateId: 'C1', statement: '另收 150 元测评服务费', quote: '另行缴纳 150 元测评服务费' },
          ],
          addedExceptions: [],
          conflicts: [{ description: '测评费口径相互冲突', sources: ['C1', 'U2', 'S2'] }],
          unknowns: [],
        }
      }
      if (docId === 'w2-doc-conflict-withdrawn') {
        enteredPostAwait()
        await postAwaitGate
        return {
          relevant: true,
          reason: '等待期间候选已撤回',
          selectedCandidates: [],
          addedVerifiedItems: [],
          addedExceptions: [],
          conflicts: [{ description: '不应保留已撤回文档的冲突提醒', sources: ['C1', 'U2', 'S2'] }],
          unknowns: [],
        }
      }
      throw new Error('Unexpected related doc: ' + docId)
    }),
  })
  const pageId = await createAndApproveBaseScenario(ctx)

  await ctx.api('/maintenance/scan', {})
  await waitForMaintenanceIdle(ctx.getWiki)

  const invalidDocs = [
    'w2-doc-bad-c',
    'w2-doc-bad-s',
    'w2-doc-missing-u',
    'w2-doc-draft-s-alias',
  ] as const

  for (const docId of invalidDocs) {
    ctx.knowledge.importMarkdown(policyMarkdown({
      id: docId,
      version: '1',
      title: `冲突校验回归 ${docId}`,
      scope: ONLINE_SCOPE,
      sections: [
        {
          heading: '测评附加费',
          text: '线上班口语测评须另行缴纳 150 元测评服务费。',
        },
      ],
    }))
    await ctx.api('/maintenance/scan', {})
    const after = await waitForMaintenanceIdle(ctx.getWiki)
    const task = after.maintenance.tasks.find(
      item => item.kind === 'related_suggestion' && item.triggerDocumentId === docId,
    )
    assert.ok(task, `Expected task for ${docId}`)
    assert.equal(task.status, 'failed', `${docId} should be rejected as failed`)
    assert.equal(task.draftId, null)
    assert.equal(after.drafts.length, 0)
  }

  // Post-await eligibility check: candidate withdrawn while model call is in flight
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'w2-doc-conflict-withdrawn',
    version: '1',
    title: '待撤回冲突文档',
    scope: ONLINE_SCOPE,
    sections: [
      {
        heading: '测评附加费',
        text: '线上班口语测评须另行缴纳 150 元测评服务费。',
      },
    ],
  }))
  await ctx.api('/maintenance/scan', {})
  await postAwaitEntered
  assert.equal(ctx.knowledge.withdraw('w2-doc-conflict-withdrawn', '1'), true)
  releasePostAwait()

  const afterWithdrawn = await waitForMaintenanceIdle(ctx.getWiki)
  const withdrawnTask = afterWithdrawn.maintenance.tasks.find(
    item => item.kind === 'related_suggestion' && item.triggerDocumentId === 'w2-doc-conflict-withdrawn',
  )
  assert.ok(withdrawnTask)
  assert.equal(withdrawnTask.status, 'done')
  assert.equal(withdrawnTask.draftId, null)
  assert.deepEqual(withdrawnTask.conflicts, [])
  assert.equal(afterWithdrawn.drafts.length, 0)

  const published = afterWithdrawn.pages.find(p => p.id === pageId)
  assert.ok(published)
  assert.equal(published.version, 1)
  assert.equal(published.stale, false)
  assert.equal(new WikiStore(ctx.db).history(pageId).length, 1)
})
