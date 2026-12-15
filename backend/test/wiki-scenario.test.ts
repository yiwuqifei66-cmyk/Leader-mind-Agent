import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { accountCookie, AccountAuth } from '../src/account-auth.js'
import type { ModelClient, ModelRequest } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { formatStructuredScenarioBody, scenarioPageIdFor } from '../src/wiki-scenario.js'
import { WikiStore, type WikiDraft } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const ONLINE_SCOPE = '{"campus":{"kind":"all"},"format":"online"}'
const OFFLINE_SCOPE = '{"campus":{"kind":"all"},"format":"offline"}'

function policyDoc(opts: {
  id: string
  version?: string
  title: string
  section: string
  text: string
  status?: 'reviewed' | 'sample'
  scope?: string
}) {
  const header = [
    '---',
    `id: ${opts.id}`,
    `version: ${opts.version ?? '1'}`,
    `title: ${opts.title}`,
    'source: 合成试点夹具',
    `status: ${opts.status ?? 'reviewed'}`,
    ...(opts.scope ? [`scope: ${opts.scope}`] : []),
    '---',
    '',
    `## ${opts.section}`,
    opts.text,
  ]
  return header.join('\n')
}

function seedPilotCorpus(db: ReturnType<typeof openDatabase>, knowledge: KnowledgeStore) {
  // A: reviewed shared online policy (schedule + oral assessment count, no fee conclusion)
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-a-schedule',
    title: '线上班教学安排',
    section: '课程与测评',
    text: '线上班每学期 12 次常规课，另安排 2 次口语测评。',
    scope: ONLINE_SCOPE,
  }))
  // B: reviewed shared online policy (tuition includes oral assessment fee)
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-b-tuition',
    title: '线上班收费标准',
    section: '学费与测评费',
    text: '线上班每学期学费 1,200 元，已包含当学期口语测评费用。',
    scope: ONLINE_SCOPE,
  }))
  // C: historical replaced version (v1 inactive, v2 active neutral note)
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-c-legacy-fee',
    version: '1',
    title: '旧版测评收费说明',
    section: '历史标准',
    text: '每次测评另收 50 元。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-c-legacy-fee',
    version: '2',
    title: '旧版测评收费说明',
    section: '作废声明',
    text: '旧版另收测评费条款已废止，现行费用标准以线上班收费标准为准。',
    scope: ONLINE_SCOPE,
  }))
  // D: experience case (leader_script, must never be treated as policy evidence)
  db.exec('BEGIN IMMEDIATE')
  try {
    knowledge.insertLeaderScript(
      {
        documentId: 'leader-script-pilot-d',
        title: '口语测评沟通案例',
        scope: { campus: { kind: 'all' }, format: 'online' },
      },
      '## 核心话术\n去年有位老师说这次没另收钱。',
      [{ section: '核心话术', text: '去年有位老师说这次没另收钱。' }],
      null,
    )
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  // E: reviewed shared online policy (execution process only, cannot imply tuition includes fee)
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-e-process',
    title: '线上班测评执行流程',
    section: '测评执行',
    text: '线上班由任课老师安排测评，现场不收款。',
    scope: ONLINE_SCOPE,
  }))
}

async function setup(t: TestContext, model?: ModelClient, wikiEnabled = true) {
  const db = openDatabase(':memory:')
  new WorkbenchStore(db)
  const accounts = new AccountAuth(db, '', 'leader')
  async function register(name: string) {
    const { user, token } = await accounts.register(name, 'synthetic-test-only', false, undefined, undefined)
    return { cookie: `${accountCookie}=${token}`, 'x-workbench-account': user.id }
  }
  const reviewer = await register('scenario-reviewer')
  const teacher = await register('scenario-teacher')
  const app = createApp({
    db,
    model,
    accountLogin: true,
    defaultRole: 'leader',
    chunkDelay: 0,
    wikiEnabled,
    wikiReviewerIds: [reviewer['x-workbench-account']],
    memoryExtractor: async () => [],
  })
  t.after(async () => {
    await app.close()
    db.close()
  })
  const knowledge = new KnowledgeStore(db)

  async function askRun(question: string) {
    const convId = randomUUID()
    const created = await app.inject({ method: 'POST', url: '/api/conversations', headers: teacher, payload: { id: convId } })
    assert.equal(created.statusCode, 200)
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convId}/messages`,
      headers: teacher,
      payload: { requestId: randomUUID(), question },
    })
    assert.equal(res.statusCode, 202, res.body)
    const runUrl = '/api/runs/' + res.json<Submission>().runId
    await app.inject({ url: runUrl + '/events', headers: teacher })
    return (await app.inject({ url: runUrl, headers: teacher })).json<Run>()
  }

  async function ask(question: string) {
    const run = await askRun(question)
    assert.equal(run.status, 'completed', JSON.stringify(run.error))
    assert.ok(run.answer)
    return run.answer
  }

  function api(path: string, payload?: object, method: 'GET' | 'POST' | 'PATCH' = payload ? 'POST' : 'GET', headers = reviewer) {
    return app.inject({ method, url: '/api/wiki' + path, headers, payload })
  }

  return { db, app, knowledge, teacher, reviewer, ask, askRun, api }
}

test('scenario-sources pagination, authorization, and strict reviewed shared policy filtering', async t => {
  const { db, app, knowledge, teacher, api } = await setup(t)
  seedPilotCorpus(db, knowledge)
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-sample-only',
    title: '待核样例制度',
    section: '说明',
    text: '这是一份待核样例，不应出现在场景选段列表中。',
    status: 'sample',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importPersonal('teacher', 'personal-note-1', '个人备忘', '个人私有资料，绝不出现在共享场景选段中。')
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-empty-shell',
    title: '空壳制度',
    section: '空节',
    text: '见下节',
    scope: ONLINE_SCOPE,
  }))

  // Authorization checks: unauthenticated -> 401, non-reviewer leader -> 403
  assert.equal((await app.inject({ url: '/api/wiki/scenario-sources' })).statusCode, 401)
  assert.equal((await api('/scenario-sources', undefined, 'GET', teacher)).statusCode, 403)
  assert.equal((await api('/scenarios', { topic: '测试', sources: [] }, 'POST', teacher)).statusCode, 403)

  // Paginated list returns only active, reviewed, shared, usable policy passages (A, B, C-v2, E)
  const page1 = await api('/scenario-sources?page=1&pageSize=2')
  assert.equal(page1.statusCode, 200, page1.body)
  const data1 = page1.json()
  assert.equal(data1.total, 4)
  assert.equal(data1.items.length, 2)
  assert.equal(data1.hasMore, true)

  const page2 = await api('/scenario-sources?page=2&pageSize=2')
  assert.equal(page2.statusCode, 200)
  const data2 = page2.json()
  assert.equal(data2.items.length, 2)
  assert.equal(data2.hasMore, false)

  const allIds = [...data1.items, ...data2.items].map((item: { documentId: string; version: string }) => `${item.documentId}@${item.version}`)
  assert.ok(allIds.includes('pilot-a-schedule@1'))
  assert.ok(allIds.includes('pilot-b-tuition@1'))
  assert.ok(allIds.includes('pilot-c-legacy-fee@2'))
  assert.ok(allIds.includes('pilot-e-process@1'))
  assert.ok(!allIds.some(id => id.includes('pilot-c-legacy-fee@1')))
  assert.ok(!allIds.some(id => id.includes('leader-script-pilot-d')))
  assert.ok(!allIds.some(id => id.includes('pilot-sample-only')))
  assert.ok(!allIds.some(id => id.includes('personal-note-1')))
  assert.ok(!allIds.some(id => id.includes('pilot-empty-shell')))

  // Keyword search finds matching passages
  const filtered = await api('/scenario-sources?q=' + encodeURIComponent('口语测评'))
  assert.equal(filtered.statusCode, 200)
  assert.ok(filtered.json().items.some((item: { documentId: string }) => item.documentId === 'pilot-a-schedule'))
  assert.ok(filtered.json().items.some((item: { documentId: string }) => item.documentId === 'pilot-b-tuition'))
})

test('positive lifecycle: create A+B scenario, inspect/edit/approve, answer main & synonymous queries with mapped refs', async t => {
  const seenRequests: Array<{ instructions: string; input: Record<string, unknown>; effort?: string }> = []
  const { db, knowledge, api, ask } = await setup(t, {
    async generate(request: ModelRequest) {
      const parsed = JSON.parse(request.input) as Record<string, unknown>
      seenRequests.push({ instructions: request.instructions, input: parsed, effort: request.reasoningEffort })
      // Scenario creation call
      if (Array.isArray(parsed.sources)) {
        assert.equal(request.reasoningEffort, 'medium')
        return {
          title: '线上班口语测评次数与费用',
          aliases: ['线上班口语测评', '口语测评几次', '学费包含测评费吗'],
          verifiedItems: [
            { source: 'S1', statement: '线上班每学期安排 12 次常规课与 2 次口语测评', quote: '线上班每学期 12 次常规课，另安排 2 次口语测评' },
            { source: 'S2', statement: '线上班每学期学费 1,200 元，已包含当学期口语测评费用', quote: '线上班每学期学费 1,200 元，已包含当学期口语测评费用' },
          ],
          exceptions: [],
          conflicts: [],
          unknowns: [],
          links: [],
          issues: [],
        }
      }
      // QA call
      const guides = parsed.wikiGuides as Array<{ id: string; version: number; sourceReferences: Array<{ ordinal: string; referenceId: string }> }>
      assert.ok(Array.isArray(guides) && guides.length === 1)
      const ref1 = guides[0]!.sourceReferences.find(r => r.ordinal === 'S1')!.referenceId
      const ref2 = guides[0]!.sourceReferences.find(r => r.ordinal === 'S2')!.referenceId
      return {
        action: 'answer',
        kind: 'answered',
        title: '线上班每学期 2 次口语测评，学费已包含测评费',
        deliverableKind: 'steps',
        paragraphs: [
          '线上班每学期有 12 次常规课，另安排 2 次口语测评。',
          '线上班每学期学费 1,200 元，已包含当学期口语测评费用。',
        ],
        referenceIds: [ref1, ref2],
        followUp: null,
        query: null,
        campus: null,
        format: null,
        documentId: null,
        section: null,
        conversationMode: null,
      }
    },
  })
  seedPilotCorpus(db, knowledge)

  const createRes = await api('/scenarios', {
    topic: '线上班口语测评与费用说明',
    sampleQuestions: ['线上班每学期几次口语测评，学费包含测评费吗？'],
    sources: [
      { documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' },
      { documentId: 'pilot-b-tuition', version: '1', passageId: 'p1' },
    ],
  })
  assert.equal(createRes.statusCode, 200, createRes.body)
  const draft = createRes.json<WikiDraft>()
  assert.equal(draft.revision, 1)
  assert.equal(draft.page.kind, 'scenario')
  assert.match(draft.page.body, /\[S1\]/u)
  assert.match(draft.page.body, /\[S2\]/u)

  // Sources endpoint returns S1/S2 ordinals & scope
  const sourcesRes = await api(`/drafts/${draft.id}/sources`)
  assert.equal(sourcesRes.statusCode, 200)
  assert.equal(sourcesRes.json().sources[0].ordinal, 'S1')
  assert.equal(sourcesRes.json().sources[1].ordinal, 'S2')

  // Replay of same topic + sources returns existing pending draft without calling model again
  const callsBeforeReplay = seenRequests.length
  const replayRes = await api('/scenarios', {
    topic: '  线上班口语测评与费用说明  ',
    sampleQuestions: ['线上班每学期几次口语测评，学费包含测评费吗？'],
    sources: [
      { documentId: 'pilot-b-tuition', version: '1', passageId: 'p1' },
      { documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' },
    ],
  })
  assert.equal(replayRes.statusCode, 200)
  assert.equal(replayRes.json<WikiDraft>().id, draft.id)
  assert.equal(seenRequests.length, callsBeforeReplay)

  // Invalid edit (broken quote) is rejected with 400
  const badEdit = await api(`/drafts/${draft.id}`, {
    revision: 1,
    title: draft.page.title,
    body: '## 适用范围\n全部校区 · 线上班\n\n## 已核实要点\n- [S1] 编造条款｜摘句：「不存在的摘句」',
    aliases: draft.page.aliases,
    links: [],
  }, 'PATCH')
  assert.equal(badEdit.statusCode, 400)

  // Valid edit increments revision to 2
  const editedBody = draft.page.body.replace('安排 12 次常规课与 2 次口语测评', '常规课 12 次，另设 2 次口语测评')
  const goodEdit = await api(`/drafts/${draft.id}`, {
    revision: 1,
    title: '线上班口语测评与收费口径',
    body: editedBody,
    aliases: [...draft.page.aliases, '线上测评次数费用'],
    links: [],
  }, 'PATCH')
  assert.equal(goodEdit.statusCode, 200, goodEdit.body)
  assert.equal(goodEdit.json<WikiDraft>().revision, 2)

  // Stale revision 1 approve fails with 409; revision 2 succeeds
  assert.equal((await api(`/drafts/${draft.id}/approve`, { revision: 1 })).statusCode, 409)
  assert.equal((await api(`/drafts/${draft.id}/approve`, { revision: 2 })).statusCode, 200)

  // Re-submitting after approval returns 409 (no silent resurrection)
  const postApproveReplay = await api('/scenarios', {
    topic: '线上班口语测评与费用说明',
    sources: [
      { documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' },
      { documentId: 'pilot-b-tuition', version: '1', passageId: 'p1' },
    ],
  })
  assert.equal(postApproveReplay.statusCode, 409)

  // Main question hits published scenario with ordinary wiki prompt (NOT price prompt) and remainingToolCalls === 2
  const ans1 = await ask('线上班每学期几次口语测评，学费包含测评费吗？')
  assert.equal(ans1.kind, 'answered')
  assert.deepEqual(
    ans1.citations.map(c => [c.documentId, c.version, c.passageId]).sort(),
    [['pilot-a-schedule', '1', 'p1'], ['pilot-b-tuition', '1', 'p1']],
  )
  const qaReq = seenRequests.at(-1)!
  assert.equal(qaReq.input.remainingToolCalls, 2)
  assert.equal('priceTopic' in qaReq.input, false)
  assert.doesNotMatch(qaReq.instructions, /priceTopic 是当前用户的价格异议写作需求/u)
  assert.match(qaReq.instructions, /sourceReferences/u)
  const guide = (qaReq.input.wikiGuides as Array<{ id: string; version: number; sourceReferences: unknown[] }>)[0]!
  assert.equal(guide.id, draft.page.id)
  assert.equal(guide.version, 1)
  assert.equal(guide.sourceReferences.length, 2)

  // Unseen synonymous phrasing also matches the scenario without hardcoding
  const ans2 = await ask('线上班一学期安排多少次口语测评，另外学费里含不含测评费？')
  assert.equal(ans2.kind, 'answered')
  assert.equal((seenRequests.at(-1)!.input.wikiGuides as unknown[]).length, 1)
})

test('T02: when assessment count moves from A to E, scenario supplements gap via normal search_knowledge tool', async t => {
  let step = 0
  const { db, knowledge, ask } = await setup(t, {
    async generate(request: ModelRequest) {
      step += 1
      const parsed = JSON.parse(request.input) as {
        remainingToolCalls: number
        observations: Array<{ referenceId: string; documentId: string; text?: string }>
      }
      if (step === 1) {
        assert.equal(parsed.remainingToolCalls, 2)
        // Only B is preloaded; model supplements missing assessment count via normal tool
        return {
          action: 'search_knowledge',
          query: '线上班 口语测评 次数',
          campus: null,
          format: 'online',
          documentId: null,
          section: null,
          kind: null,
          title: null,
          paragraphs: null,
          deliverableKind: null,
          referenceIds: null,
          followUp: null,
          conversationMode: null,
        }
      }
      assert.equal(parsed.remainingToolCalls, 1)
      const refB = parsed.observations.find(o => o.documentId === 'pilot-b-tuition')!.referenceId
      const refE = parsed.observations.find(o => o.documentId === 'pilot-e-process')!.referenceId
      return {
        action: 'answer',
        kind: 'answered',
        title: '线上班每学期 2 次口语测评，学费已含测评费',
        deliverableKind: 'steps',
        paragraphs: [
          '线上班每学期安排 2 次口语测评，由任课老师安排。',
          '线上班每学期学费 1,200 元，已包含当学期口语测评费用。',
        ],
        referenceIds: [refE, refB],
        followUp: null,
        query: null,
        campus: null,
        format: null,
        documentId: null,
        section: null,
        conversationMode: null,
      }
    },
  })

  // T02 fixture: A has only 12 regular classes; E now holds the 2 oral assessments clause
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-a-schedule',
    title: '线上班教学安排',
    section: '课程安排',
    text: '线上班每学期共 12 次常规课。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-b-tuition',
    title: '线上班收费标准',
    section: '学费与测评费',
    text: '线上班每学期学费 1,200 元，已包含当学期口语测评费用。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-e-process',
    title: '线上班测评执行流程',
    section: '测评次数与执行',
    text: '线上班每学期安排 2 次口语测评，由任课老师安排，现场不收款。',
    scope: ONLINE_SCOPE,
  }))

  const wiki = new WikiStore(db)
  const sources = [{ documentId: 'pilot-b-tuition', version: '1', passageId: 'p1' }]
  const pageId = scenarioPageIdFor('线上班口语测评与费用', sources)
  const draft = wiki.proposeScenario({
    id: pageId,
    kind: 'scenario',
    title: '线上班口语测评与费用',
    aliases: ['线上班每学期几次口语测评', '学费包含测评费吗'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [{
        ordinal: 1,
        statement: '线上班每学期学费 1,200 元，已包含当学期口语测评费用',
        quote: '线上班每学期学费 1,200 元，已包含当学期口语测评费用',
      }],
      exceptions: [],
      conflicts: [],
      unknowns: ['线上班每学期口语测评具体次数待查现行教学安排或执行流程'],
    }),
    links: [],
    sources,
  }, 'reviewer')
  wiki.approve(draft.id, draft.revision, 'reviewer')

  const answer = await ask('线上班每学期几次口语测评，学费包含测评费吗？')
  assert.equal(step, 2)
  assert.equal(answer.kind, 'answered')
  assert.deepEqual(
    answer.citations.map(c => c.documentId).sort(),
    ['pilot-b-tuition', 'pilot-e-process'],
  )
})

test('T03 & wrong evidence: drops unsupported fee inclusion claim, preserves supported count, blocks fabricated/case evidence', async t => {
  let mode: 't03-overclaim' | 'wrong-evidence' | 'docid-fallback' = 't03-overclaim'
  const { db, knowledge, ask, askRun } = await setup(t, {
    async generate(request: ModelRequest) {
      const parsed = JSON.parse(request.input) as {
        observations: Array<{ referenceId: string; documentId: string }>
      }
      const refA = parsed.observations.find(o => o.documentId === 'pilot-a-schedule')!.referenceId
      const refB = parsed.observations.find(o => o.documentId === 'pilot-b-tuition')!.referenceId
      const refE = parsed.observations.find(o => o.documentId === 'pilot-e-process')!.referenceId
      if (mode === 't03-overclaim') {
        // Model erroneously claims tuition includes oral assessment fee even though T03 B removed that sentence and E only says 现场不收款
        return {
          action: 'answer',
          kind: 'answered',
          title: '线上班每学期 2 次口语测评，学费已包含测评费',
          deliverableKind: 'steps',
          paragraphs: [
            '线上班每学期安排 2 次口语测评。',
            '线上班学费已包含当学期口语测评费用，现场不另收钱。',
          ],
          referenceIds: [refA, refB, refE],
          followUp: null,
          query: null,
          campus: null,
          format: null,
          documentId: null,
          section: null,
          conversationMode: null,
        }
      }
      if (mode === 'wrong-evidence') {
        // Model hallucinates 50元 from expired C while citing A
        return {
          action: 'answer',
          kind: 'answered',
          title: '每次测评另收 50 元',
          deliverableKind: 'steps',
          paragraphs: ['每次口语测评另收 50 元。'],
          referenceIds: [refA],
          followUp: null,
          query: null,
          campus: null,
          format: null,
          documentId: null,
          section: null,
          conversationMode: null,
        }
      }
      // docid-fallback: model passes documentId instead of run-scoped referenceId
      return {
        action: 'answer',
        kind: 'answered',
        title: '线上班每学期 2 次口语测评',
        deliverableKind: 'steps',
        paragraphs: ['线上班每学期安排 2 次口语测评。'],
        referenceIds: ['pilot-a-schedule'],
        followUp: null,
        query: null,
        campus: null,
        format: null,
        documentId: null,
        section: null,
        conversationMode: null,
      }
    },
  })

  // T03 fixture: B has fee inclusion sentence removed
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-a-schedule',
    title: '线上班教学安排',
    section: '课程与测评',
    text: '线上班每学期 12 次常规课，另安排 2 次口语测评。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-b-tuition',
    title: '线上班收费标准',
    section: '学费标准',
    text: '线上班每学期学费 1,200 元。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-e-process',
    title: '线上班测评执行流程',
    section: '测评执行',
    text: '线上班由任课老师安排测评，现场不收款。',
    scope: ONLINE_SCOPE,
  }))

  const wiki = new WikiStore(db)
  const sources = [
    { documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' },
    { documentId: 'pilot-b-tuition', version: '1', passageId: 'p1' },
    { documentId: 'pilot-e-process', version: '1', passageId: 'p1' },
  ]
  const pageId = scenarioPageIdFor('线上班口语测评T03', sources)
  const draft = wiki.proposeScenario({
    id: pageId,
    kind: 'scenario',
    title: '线上班口语测评与费用说明',
    aliases: ['线上班每学期几次口语测评', '学费包含测评费吗'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [
        { ordinal: 1, statement: '线上班每学期另安排 2 次口语测评', quote: '另安排 2 次口语测评' },
        { ordinal: 2, statement: '线上班每学期学费 1,200 元', quote: '线上班每学期学费 1,200 元' },
        { ordinal: 3, statement: '线上班由任课老师安排测评，现场不收款', quote: '线上班由任课老师安排测评，现场不收款' },
      ],
      exceptions: [],
      conflicts: [],
      unknowns: ['学费是否包含口语测评费用在现行条款中未写明'],
    }),
    links: [],
    sources,
  }, 'reviewer')
  wiki.approve(draft.id, draft.revision, 'reviewer')

  // 1. T03 conservative partial answer: keeps verified 2-assessments sentence, drops unsupported fee inclusion!
  mode = 't03-overclaim'
  const partial = await ask('线上班每学期几次口语测评，学费包含测评费吗？')
  assert.equal(partial.kind, 'answered')
  assert.equal(partial.steps.length, 1)
  assert.match(partial.steps[0]!, /2\s*次口语测评/u)
  assert.doesNotMatch(partial.steps.join('\n'), /已包含.*测评费|不另收钱/u)
  assert.doesNotMatch(partial.title, /已包含.*测评费/u)
  assert.match(partial.followUp ?? '', /核实/u)
  assert.deepEqual(partial.citations.map(c => c.documentId), ['pilot-a-schedule'])

  // 2. Wrong / fabricated evidence (50元 from expired C) -> downgraded to insufficient with no citations
  mode = 'wrong-evidence'
  const wrong = await ask('线上班每学期几次口语测评，学费包含测评费吗？')
  assert.equal(wrong.kind, 'insufficient')
  assert.deepEqual(wrong.citations, [])
  assert.doesNotMatch(wrong.steps.join('\n'), /50/u)

  // 3. Passing documentId instead of run-scoped referenceId is rejected in scenario mode
  mode = 'docid-fallback'
  const badRefRun = await askRun('线上班每学期几次口语测评，学费包含测评费吗？')
  assert.equal(badRefRun.status, 'failed')
})

test('creation guards: no model, fabricated ordinal/quote, mixed/missing scope, source change during generation', async t => {
  // 1. No model configured -> 503
  {
    const { db, knowledge, api } = await setup(t, undefined)
    seedPilotCorpus(db, knowledge)
    const res = await api('/scenarios', {
      topic: '无模型测试',
      sources: [{ documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' }],
    })
    assert.equal(res.statusCode, 503)
  }

  // 2. Fabricated ordinal / quote, mixed scope, missing scope, and mid-generation source replacement
  let modelBehavior: 'bad-ordinal' | 'bad-quote' | 'change-source' = 'bad-ordinal'
  let mutateDuringGen: (() => void) | undefined
  const { db, knowledge, api } = await setup(t, {
    async generate() {
      mutateDuringGen?.()
      mutateDuringGen = undefined
      if (modelBehavior === 'bad-ordinal') {
        return {
          title: '错误编号草稿',
          aliases: ['错误编号'],
          verifiedItems: [{ source: 'S9', statement: '编造编号', quote: '线上班每学期 12 次常规课' }],
          exceptions: [],
          conflicts: [],
          unknowns: [],
          links: [],
          issues: [],
        }
      }
      if (modelBehavior === 'bad-quote') {
        return {
          title: '错误摘句草稿',
          aliases: ['错误摘句'],
          verifiedItems: [{ source: 'S1', statement: '编造摘句', quote: '原文中完全不存在的句子' }],
          exceptions: [],
          conflicts: [],
          unknowns: [],
          links: [],
          issues: [],
        }
      }
      return {
        title: '生成期间换版测试',
        aliases: ['换版测试'],
        verifiedItems: [{ source: 'S1', statement: '常规课 12 次', quote: '线上班每学期 12 次常规课' }],
        exceptions: [],
        conflicts: [],
        unknowns: [],
        links: [],
        issues: [],
      }
    },
  })
  seedPilotCorpus(db, knowledge)
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-offline-doc',
    title: '线下班教学安排',
    section: '课程',
    text: '线下班每学期 24 次面授课。',
    scope: OFFLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-unscoped-doc',
    title: '未标注范围制度',
    section: '说明',
    text: '本制度未标注校区与班型适用范围。',
  }))

  // Mixed scope -> 400
  const mixedRes = await api('/scenarios', {
    topic: '混合范围测试',
    sources: [
      { documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' },
      { documentId: 'pilot-offline-doc', version: '1', passageId: 'p1' },
    ],
  })
  assert.equal(mixedRes.statusCode, 400)
  assert.equal(mixedRes.json().error.code, 'WIKI_MIXED_SCOPE')

  // Missing scope -> 400
  const unscopedRes = await api('/scenarios', {
    topic: '缺失范围测试',
    sources: [{ documentId: 'pilot-unscoped-doc', version: '1', passageId: 'p1' }],
  })
  assert.equal(unscopedRes.statusCode, 400)
  assert.equal(unscopedRes.json().error.code, 'WIKI_SCOPE_REQUIRED')

  // Fabricated ordinal -> 502, no draft written
  modelBehavior = 'bad-ordinal'
  const badOrdRes = await api('/scenarios', {
    topic: '伪造编号测试',
    sources: [{ documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' }],
  })
  assert.equal(badOrdRes.statusCode, 502)

  // Fabricated quote -> 502, no draft written
  modelBehavior = 'bad-quote'
  const badQuoteRes = await api('/scenarios', {
    topic: '伪造摘句测试',
    sources: [{ documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' }],
  })
  assert.equal(badQuoteRes.statusCode, 502)

  // Source replaced during model generation -> 409 WIKI_STALE, nothing written
  modelBehavior = 'change-source'
  mutateDuringGen = () => {
    knowledge.importMarkdown(policyDoc({
      id: 'pilot-a-schedule',
      version: '2',
      title: '线上班教学安排',
      section: '课程与测评',
      text: '线上班每学期 12 次常规课，另安排 3 次口语测评。',
      scope: ONLINE_SCOPE,
    }))
  }
  const staleGenRes = await api('/scenarios', {
    topic: '生成期换版测试',
    sources: [{ documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' }],
  })
  assert.equal(staleGenRes.statusCode, 409)
  assert.equal(staleGenRes.json().error.code, 'WIKI_STALE')
  assert.equal(new WikiStore(db).drafts().length, 0)
})

test('stale replacement, mid-generation withdrawal, empty-wiki parity, >6 distractors specificity, and regression', async t => {
  // Compare wiki disabled vs wiki enabled with no published pages: identical prompt & budget
  const prompts: Array<{ instructions: string; hasWikiGuides: boolean; remaining: number }> = []
  for (const enabled of [false, true]) {
    const { db, knowledge, ask } = await setup(t, {
      async generate(request: ModelRequest) {
        const parsed = JSON.parse(request.input) as Record<string, unknown>
        if (!Array.isArray(parsed.observations) || parsed.observations.length === 0) {
          prompts.push({
            instructions: request.instructions,
            hasWikiGuides: 'wikiGuides' in parsed,
            remaining: Number(parsed.remainingToolCalls),
          })
          return {
            action: 'search_knowledge',
            query: '线上班 口语测评',
            campus: null,
            format: 'online',
            documentId: null,
            section: null,
            kind: null,
            title: null,
            paragraphs: null,
            deliverableKind: null,
            referenceIds: null,
            followUp: null,
            conversationMode: null,
          }
        }
        const obs = parsed.observations as Array<{ referenceId: string }>
        return {
          action: 'answer',
          kind: 'answered',
          title: '线上班每学期 2 次口语测评',
          deliverableKind: 'steps',
          paragraphs: ['线上班每学期安排 2 次口语测评。'],
          referenceIds: [obs[0]!.referenceId],
          followUp: null,
          query: null,
          campus: null,
          format: null,
          documentId: null,
          section: null,
          conversationMode: null,
        }
      },
    }, enabled)
    seedPilotCorpus(db, knowledge)
    await ask('线上班每学期几次口语测评？')
  }
  assert.equal(prompts[0]!.hasWikiGuides, false)
  assert.equal(prompts[1]!.hasWikiGuides, false)
  assert.equal(prompts[0]!.remaining, 3)
  assert.equal(prompts[1]!.remaining, 3)
  assert.equal(prompts[0]!.instructions, prompts[1]!.instructions)

  // Specificity > 6 distractors, wrong format skip, mid-generation withdrawal, source replacement, and regression
  let withdrawDuringAnswer: (() => void) | undefined
  let lastSeenInput: Record<string, unknown> | undefined
  const { db, knowledge, ask, askRun } = await setup(t, {
    async generate(request: ModelRequest) {
      const parsed = JSON.parse(request.input) as Record<string, unknown>
      lastSeenInput = parsed
      withdrawDuringAnswer?.()
      withdrawDuringAnswer = undefined
      const obs = parsed.observations as Array<{ referenceId: string; documentId: string; version: string }>
      if (!obs.length) {
        return {
          action: 'search_knowledge',
          query: '请假 补课',
          campus: null,
          format: 'online',
          documentId: null,
          section: null,
          kind: null,
          title: null,
          paragraphs: null,
          deliverableKind: null,
          referenceIds: null,
          followUp: null,
          conversationMode: null,
        }
      }
      return {
        action: 'answer',
        kind: 'answered',
        title: '线上班请假可预约 1 次录播补课',
        deliverableKind: 'steps',
        paragraphs: ['线上班请假需提前 24 小时报备，可预约 1 次录播补课。'],
        referenceIds: [obs[0]!.referenceId],
        followUp: null,
        query: null,
        campus: null,
        format: null,
        documentId: null,
        section: null,
        conversationMode: null,
      }
    },
  })

  // Second independent topic (leave & makeup class) + 8 broad distractor pages (> 6 cutoff)
  knowledge.importMarkdown(policyDoc({
    id: 'topic2-leave-policy',
    title: '线上班请假与补课规定',
    section: '请假补课',
    text: '线上班请假需提前 24 小时报备，可预约 1 次录播补课。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'topic2-offline-link',
    title: '线下班补课说明',
    section: '线下补课',
    text: '线下班补课需到校区前台登记。',
    scope: OFFLINE_SCOPE,
  }))
  const wiki = new WikiStore(db)
  // Publish 8 broad distractor pages whose IDs sort alphabetically before the specific scenario
  for (let i = 1; i <= 8; i += 1) {
    const d = wiki.propose({
      id: `aaa-broad-0${i}`,
      kind: 'policy',
      title: `线上班通则${i}`,
      aliases: ['线上班'],
      body: '宽泛通则页。',
      links: [],
      sources: [{ documentId: 'topic2-leave-policy', version: '1', passageId: 'p1' }],
    }, 'reviewer')
    wiki.approve(d.id, d.revision, 'reviewer')
  }
  // Publish an inapplicable offline linked page
  const offlineLinkDraft = wiki.propose({
    id: 'policy-offline-makeup',
    kind: 'policy',
    title: '线下补课规则',
    aliases: ['线下补课'],
    body: '线下补课规则正文。',
    links: [],
    sources: [{ documentId: 'topic2-offline-link', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  wiki.approve(offlineLinkDraft.id, offlineLinkDraft.revision, 'reviewer')

  // Publish the specific structured scenario for topic 2, linking to the inapplicable offline page
  const topic2Sources = [{ documentId: 'topic2-leave-policy', version: '1', passageId: 'p1' }]
  const topic2PageId = scenarioPageIdFor('线上班请假与补课', topic2Sources)
  const topic2Draft = wiki.proposeScenario({
    id: topic2PageId,
    kind: 'scenario',
    title: '线上班请假与补课规定',
    aliases: ['线上班请假怎么补课'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [{
        ordinal: 1,
        statement: '线上班请假需提前 24 小时报备，可预约 1 次录播补课',
        quote: '线上班请假需提前 24 小时报备，可预约 1 次录播补课',
      }],
      exceptions: [],
      conflicts: [],
      unknowns: [],
    }),
    links: ['policy-offline-makeup'],
    sources: topic2Sources,
  }, 'reviewer')
  wiki.approve(topic2Draft.id, topic2Draft.revision, 'reviewer')

  // Specific scenario wins despite 8 broad distractors, and skips the inapplicable offline linked page!
  const topic2Ans = await ask('线上班请假怎么补课？')
  assert.equal(topic2Ans.kind, 'answered')
  const matchedGuides = lastSeenInput!.wikiGuides as Array<{ id: string }>
  assert.equal(matchedGuides.length, 1)
  assert.equal(matchedGuides[0]!.id, topic2PageId)

  // Asking about 线下班 skips the 线上班 scenario completely (no wikiGuides injected)
  await ask('线下班请假怎么补课？')
  assert.equal('wikiGuides' in lastSeenInput!, false)

  // Mid-generation withdrawal aborts run with WIKI_CHANGED and publishes no stale answer
  withdrawDuringAnswer = () => {
    wiki.withdraw(topic2PageId, 1, 'reviewer')
  }
  const abortedRun = await askRun('线上班请假怎么补课？')
  assert.equal(abortedRun.status, 'failed')
  assert.equal(abortedRun.error?.code, 'WIKI_CHANGED')
  assert.equal(abortedRun.text, '')

  // After withdrawal, next question falls back cleanly to normal retrieval without wikiGuides
  const afterWithdraw = await ask('线上班请假怎么补课？')
  assert.equal(afterWithdraw.kind, 'answered')
  assert.equal('wikiGuides' in lastSeenInput!, false)

  // Regression: actual_record still routes to deterministic needs_verification
  const record = await ask('这位学员的报名费到账了吗？')
  assert.equal(record.kind, 'needs_verification')
})
