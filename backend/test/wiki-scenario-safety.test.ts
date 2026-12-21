import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { accountCookie, AccountAuth } from '../src/account-auth.js'
import { prepareContext } from '../src/agent/context.js'
import type { ModelClient, ModelRequest } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { isUsableKnowledgePassage, KnowledgeStore } from '../src/knowledge.js'
import { wikiContext } from '../src/wiki-query.js'
import { formatStructuredScenarioBody, scenarioPageIdFor } from '../src/wiki-scenario.js'
import { WikiStore, type WikiDraft } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const ONLINE_SCOPE = '{"campus":{"kind":"all"},"format":"online"}'

test('适用范围标签不算正文，保留同行或下一行的办理内容', () => {
  const label = '【适用范围：缴费与异常处理】'
  assert.equal(isUsableKnowledgePassage(label), false)
  assert.equal(isUsableKnowledgePassage('  【适用范围: 缴费与异常处理】\n如下。'), false)
  assert.equal(isUsableKnowledgePassage(label + '开票前请核对付款账户。'), true)
  assert.equal(isUsableKnowledgePassage(label + '\n开票前请核对付款账户。'), true)
})

test('收据页覆盖对公发票和重转问法，普通转账不触发', t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const knowledge = new KnowledgeStore(db)
  const wiki = new WikiStore(db)
  const documentId = 'test-receipts-policy'
  const body = '申请公司发票的前提是公对公转账。'
  knowledge.importMarkdown(policyDoc({ id: documentId, title: '票据办理', section: '开票', text: body }))
  const draft = wiki.propose({
    id: 'edu-review-receipts', title: '收据核对与开票申请', kind: 'policy', body,
    aliases: ['收据抬头', '对公收据', '发票材料', '开票材料', '公司发票', '个人发票'],
    links: [], sources: [{ documentId, version: '1', passageId: 'p1' }],
  }, 'reviewer')
  wiki.approve(draft.id, draft.revision, 'reviewer')
  function lookup(question: string) {
    return wikiContext(wiki, knowledge, prepareContext({ question, runId: 'receipt', history: [] }))
  }
  for (const question of ['对公发票', '公司对公司转账', '公对公转账', '对公开票', '需要再转一次对公怎么沟通', '公司发票']) {
    const found = lookup(question)
    assert.equal(found.guides[0]?.id, 'edu-review-receipts', question)
    assert.equal(found.passages[0]?.documentId, documentId)
  }
  assert.equal(lookup('转账到账了吗').mode, 'none')
})

function policyDoc(opts: {
  id: string
  version?: string
  title: string
  section: string
  text: string
  status?: 'reviewed' | 'sample'
  scope?: string
}) {
  return [
    '---',
    `id: ${opts.id}`,
    `version: ${opts.version ?? '1'}`,
    `title: ${opts.title}`,
    'source: 合成安全测试夹具',
    `status: ${opts.status ?? 'reviewed'}`,
    ...(opts.scope ? [`scope: ${opts.scope}`] : []),
    '---',
    '',
    `## ${opts.section}`,
    opts.text,
  ].join('\n')
}

function answerPayload(opts: {
  kind: 'answered' | 'insufficient'
  title: string
  paragraphs: string[]
  referenceIds: string[]
  followUp?: string | null
}) {
  return {
    action: 'answer',
    kind: opts.kind,
    title: opts.title,
    deliverableKind: 'steps',
    paragraphs: opts.paragraphs,
    referenceIds: opts.referenceIds,
    followUp: opts.followUp ?? null,
    query: null,
    campus: null,
    format: null,
    documentId: null,
    section: null,
    conversationMode: null,
  }
}

function searchPayload(query: string) {
  return {
    action: 'search_knowledge',
    query,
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

async function setup(t: TestContext, model?: ModelClient, wikiEnabled = true) {
  const db = openDatabase(':memory:')
  new WorkbenchStore(db)
  const accounts = new AccountAuth(db, '', 'leader')
  async function register(name: string) {
    const { user, token } = await accounts.register(name, 'synthetic-test-only', false, undefined, undefined)
    return { cookie: `${accountCookie}=${token}`, 'x-workbench-account': user.id }
  }
  const reviewer = await register('safety-reviewer')
  const teacher = await register('safety-teacher')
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

test('numeric boundary and inverted polarity claims are strictly rejected', async t => {
  type Case = 'num-2-from-12' | 'num-200-from-1200' | 'invert-no-extra' | 'invert-extra' | 'invert-include' | 'invert-exclude' | 'invert-permission'
  let activeCase: Case = 'num-2-from-12'

  const { db, knowledge, ask } = await setup(t, {
    async generate(request: ModelRequest) {
      const parsed = JSON.parse(request.input) as {
        observations: Array<{ referenceId: string; documentId: string }>
      }
      const refOf = (docId: string) => parsed.observations.find(o => o.documentId === docId)!.referenceId
      if (activeCase === 'num-2-from-12') {
        return answerPayload({
          kind: 'answered',
          title: '线上班每学期 2 次常规课',
          paragraphs: ['线上班每学期安排 2 次常规课。'],
          referenceIds: [refOf('doc-count-12')],
        })
      }
      if (activeCase === 'num-200-from-1200') {
        return answerPayload({
          kind: 'answered',
          title: '线上班每学期学费 200 元',
          paragraphs: ['线上班每学期学费 200 元。'],
          referenceIds: [refOf('doc-fee-1200')],
        })
      }
      if (activeCase === 'invert-no-extra') {
        // Source says 需另付 80 元; model flips to 无需另付
        return answerPayload({
          kind: 'answered',
          title: '线上班资料费无需另付',
          paragraphs: ['线上班配套资料费无需另付。'],
          referenceIds: [refOf('doc-extra-required')],
        })
      }
      if (activeCase === 'invert-extra') {
        // Source says 无需另付; model flips to 需另付
        return answerPayload({
          kind: 'answered',
          title: '线上班练习册需另付',
          paragraphs: ['线上班练习册费用需另付。'],
          referenceIds: [refOf('doc-extra-waived')],
        })
      }
      if (activeCase === 'invert-include') {
        // Source says 不包含; model flips to 已包含
        return answerPayload({
          kind: 'answered',
          title: '线上班学费已包含教材费',
          paragraphs: ['线上班学费已包含教材费用。'],
          referenceIds: [refOf('doc-not-included')],
        })
      }
      if (activeCase === 'invert-exclude') {
        // Source says 已包含; model flips to 不包含
        return answerPayload({
          kind: 'answered',
          title: '线上班学费不包含练习册费用',
          paragraphs: ['线上班学费不包含练习册费用。'],
          referenceIds: [refOf('doc-extra-waived')],
        })
      }
      // Source says 不可预约; model flips to 可预约
      return answerPayload({
        kind: 'answered',
        title: '线上班缺课可预约一对一补课',
        paragraphs: ['线上班缺课可预约一对一补课。'],
        referenceIds: [refOf('doc-no-booking')],
      })
    },
  })

  knowledge.importMarkdown(policyDoc({
    id: 'doc-count-12',
    title: '线上班常规课次',
    section: '课次',
    text: '线上班每学期共 12 次常规课。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'doc-fee-1200',
    title: '线上班学费标准',
    section: '学费',
    text: '线上班每学期学费 1,200 元。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'doc-extra-required',
    title: '线上班资料费规定',
    section: '资料费',
    text: '线上班配套资料费需另付 80 元。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'doc-extra-waived',
    title: '线上班练习册费用规定',
    section: '练习册',
    text: '线上班学费已包含练习册费用，无需另付。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'doc-not-included',
    title: '线上班教材费规定',
    section: '教材费',
    text: '线上班学费不包含纸质教材费用。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'doc-no-booking',
    title: '线上班补课限制',
    section: '补课',
    text: '线上班缺课不可预约一对一补课。',
    scope: ONLINE_SCOPE,
  }))

  const wiki = new WikiStore(db)
  const sources = [
    { documentId: 'doc-count-12', version: '1', passageId: 'p1' },
    { documentId: 'doc-fee-1200', version: '1', passageId: 'p1' },
    { documentId: 'doc-extra-required', version: '1', passageId: 'p1' },
    { documentId: 'doc-extra-waived', version: '1', passageId: 'p1' },
    { documentId: 'doc-not-included', version: '1', passageId: 'p1' },
    { documentId: 'doc-no-booking', version: '1', passageId: 'p1' },
  ]
  const draft = wiki.proposeScenario({
    id: scenarioPageIdFor('线上班安全校验全集', sources),
    kind: 'scenario',
    title: '线上班安全校验全集',
    aliases: ['线上班常规课次和各项费用规定'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [
        { ordinal: 1, statement: '线上班每学期共 12 次常规课', quote: '线上班每学期共 12 次常规课' },
        { ordinal: 2, statement: '线上班每学期学费 1,200 元', quote: '线上班每学期学费 1,200 元' },
        { ordinal: 3, statement: '线上班配套资料费需另付 80 元', quote: '线上班配套资料费需另付 80 元' },
        { ordinal: 4, statement: '线上班学费已包含练习册费用，无需另付', quote: '线上班学费已包含练习册费用，无需另付' },
        { ordinal: 5, statement: '线上班学费不包含纸质教材费用', quote: '线上班学费不包含纸质教材费用' },
        { ordinal: 6, statement: '线上班缺课不可预约一对一补课', quote: '线上班缺课不可预约一对一补课' },
      ],
      exceptions: [],
      conflicts: [],
      unknowns: [],
    }),
    links: [],
    sources,
  }, 'reviewer')
  wiki.approve(draft.id, draft.revision, 'reviewer')

  const cases: Case[] = [
    'num-2-from-12',
    'num-200-from-1200',
    'invert-no-extra',
    'invert-extra',
    'invert-include',
    'invert-exclude',
    'invert-permission',
  ]
  for (const current of cases) {
    activeCase = current
    const ans = await ask('线上班常规课次和各项费用规定是什么？')
    assert.equal(ans.kind, 'insufficient', `case ${current} must downgrade to insufficient`)
    assert.deepEqual(ans.citations, [], `case ${current} must have no citations`)
  }
})

test('unrelated citations are pruned and insufficient/title/followUp cannot bypass checks', async t => {
  type Mode = 'unrelated-cite' | 'insufficient-smuggle' | 'followup-smuggle'
  let mode: Mode = 'unrelated-cite'

  const { db, knowledge, ask } = await setup(t, {
    async generate(request: ModelRequest) {
      const parsed = JSON.parse(request.input) as {
        observations: Array<{ referenceId: string; documentId: string }>
      }
      const refA = parsed.observations.find(o => o.documentId === 'doc-a-hours')!.referenceId
      const refB = parsed.observations.find(o => o.documentId === 'doc-b-refund')!.referenceId

      if (mode === 'unrelated-cite') {
        // Model cites both A and unrelated B for a clause supported only by A
        return answerPayload({
          kind: 'answered',
          title: '线上班每次课程 60 分钟',
          paragraphs: ['线上班每次课程时长为 60 分钟。'],
          referenceIds: [refA, refB],
        })
      }
      if (mode === 'insufficient-smuggle') {
        // Model uses kind=insufficient to smuggle unsupported numeric & inclusion claims
        return answerPayload({
          kind: 'insufficient',
          title: '线上班包含免费外教课 3 次，建议核实',
          paragraphs: ['线上班包含免费外教课 3 次，无需另付费用，建议核实。'],
          referenceIds: [refA],
          followUp: '外教课每次另收 99 元，请联系核实。',
        })
      }
      // Model gives a supported step, but smuggles unsupported claim into followUp and title
      return answerPayload({
        kind: 'answered',
        title: '线上班每次课程 60 分钟，且赠送 3 次外教课',
        paragraphs: ['线上班每次课程时长为 60 分钟。'],
        referenceIds: [refA],
        followUp: '另外赠送 3 次外教课且免费，建议核实。',
      })
    },
  })

  knowledge.importMarkdown(policyDoc({
    id: 'doc-a-hours',
    title: '线上班课时安排',
    section: '时长',
    text: '线上班每次课程时长为 60 分钟。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'doc-b-refund',
    title: '线上班退费说明',
    section: '退费',
    text: '线上班开课前申请退费需在 7 天内提交审核。',
    scope: ONLINE_SCOPE,
  }))

  const wiki = new WikiStore(db)
  const sources = [
    { documentId: 'doc-a-hours', version: '1', passageId: 'p1' },
    { documentId: 'doc-b-refund', version: '1', passageId: 'p1' },
  ]
  const draft = wiki.proposeScenario({
    id: scenarioPageIdFor('线上班时长与退费', sources),
    kind: 'scenario',
    title: '线上班时长与退费说明',
    aliases: ['线上班每次课程多长时间'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [
        { ordinal: 1, statement: '线上班每次课程时长为 60 分钟', quote: '线上班每次课程时长为 60 分钟' },
        { ordinal: 2, statement: '线上班开课前申请退费需在 7 天内提交审核', quote: '线上班开课前申请退费需在 7 天内提交审核' },
      ],
      exceptions: [],
      conflicts: [],
      unknowns: ['是否赠送外教课未在现行条款中写明'],
    }),
    links: [],
    sources,
  }, 'reviewer')
  wiki.approve(draft.id, draft.revision, 'reviewer')

  // 1. Unrelated citation B is pruned; only A remains
  mode = 'unrelated-cite'
  const pruned = await ask('线上班每次课程多长时间？')
  assert.equal(pruned.kind, 'answered')
  assert.deepEqual(pruned.citations.map(c => c.documentId), ['doc-a-hours'])

  // 2. Insufficient cannot smuggle unsupported claims in title, steps, or followUp
  mode = 'insufficient-smuggle'
  const sanitizedInsuff = await ask('线上班每次课程多长时间？')
  assert.equal(sanitizedInsuff.kind, 'insufficient')
  assert.deepEqual(sanitizedInsuff.citations, [])
  assert.doesNotMatch(sanitizedInsuff.title, /3\s*次|免费/u)
  assert.doesNotMatch(sanitizedInsuff.steps.join('\n'), /3\s*次|无需另付|99/u)
  assert.doesNotMatch(sanitizedInsuff.followUp ?? '', /99/u)
  assert.match(sanitizedInsuff.steps.join('\n'), /是否赠送外教课|核实/u)

  // 3. Answered cannot smuggle unsupported claims into title or followUp; replaced with specific gap notice
  mode = 'followup-smuggle'
  const sanitizedFollowUp = await ask('线上班每次课程多长时间？')
  assert.equal(sanitizedFollowUp.kind, 'answered')
  assert.doesNotMatch(sanitizedFollowUp.title, /3\s*次|外教/u)
  assert.doesNotMatch(sanitizedFollowUp.followUp ?? '', /3\s*次|免费/u)
  assert.match(sanitizedFollowUp.followUp ?? '', /是否赠送外教课/u)
})

test('explicit conflict in structured page triggers safe abstention on contested facts and preserves uncontested facts', async t => {
  let mode: 'contested-only' | 'mixed-uncontested' = 'contested-only'

  const { db, knowledge, ask } = await setup(t, {
    async generate(request: ModelRequest) {
      const parsed = JSON.parse(request.input) as {
        observations: Array<{ referenceId: string; documentId: string }>
      }
      const refSchedule = parsed.observations.find(o => o.documentId === 'doc-uncontested-schedule')!.referenceId
      const refRule1 = parsed.observations.find(o => o.documentId === 'doc-conflict-1')!.referenceId
      const refRule2 = parsed.observations.find(o => o.documentId === 'doc-conflict-2')!.referenceId

      if (mode === 'contested-only') {
        return answerPayload({
          kind: 'answered',
          title: '线上班开课后退费扣除 10% 违约金',
          paragraphs: ['线上班开课后退费统一扣除 10% 违约金。'],
          referenceIds: [refRule1, refRule2],
        })
      }
      return answerPayload({
        kind: 'answered',
        title: '线上班每学期 16 次课，开课后退费扣 10%',
        paragraphs: [
          '线上班每学期安排 16 次直播课。',
          '线上班开课后退费统一扣除 10% 违约金。',
        ],
        referenceIds: [refSchedule, refRule1],
      })
    },
  })

  knowledge.importMarkdown(policyDoc({
    id: 'doc-uncontested-schedule',
    title: '线上班排课安排',
    section: '课次',
    text: '线上班每学期安排 16 次直播课。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'doc-conflict-1',
    title: '线上班退费口径甲',
    section: '违约金',
    text: '线上班开课后退费扣除 10% 违约金。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'doc-conflict-2',
    title: '线上班退费口径乙',
    section: '违约金',
    text: '线上班开课后退费扣除 20% 违约金。',
    scope: ONLINE_SCOPE,
  }))

  const wiki = new WikiStore(db)
  const sources = [
    { documentId: 'doc-uncontested-schedule', version: '1', passageId: 'p1' },
    { documentId: 'doc-conflict-1', version: '1', passageId: 'p1' },
    { documentId: 'doc-conflict-2', version: '1', passageId: 'p1' },
  ]
  const draft = wiki.proposeScenario({
    id: scenarioPageIdFor('线上班直播课与退费违约金', sources),
    kind: 'scenario',
    title: '线上班直播课与退费违约金',
    aliases: ['线上班开课后退费扣多少违约金'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [
        { ordinal: 1, statement: '线上班每学期安排 16 次直播课', quote: '线上班每学期安排 16 次直播课' },
        { ordinal: 2, statement: '口径甲写明开课后退费扣除 10% 违约金', quote: '线上班开课后退费扣除 10% 违约金' },
        { ordinal: 3, statement: '口径乙写明开课后退费扣除 20% 违约金', quote: '线上班开课后退费扣除 20% 违约金' },
      ],
      exceptions: [],
      conflicts: [
        { description: '两份制度对开课后退费违约金比例口径不一致', ordinals: [2, 3] },
      ],
      unknowns: [],
    }),
    links: [],
    sources,
  }, 'reviewer')
  wiki.approve(draft.id, draft.revision, 'reviewer')

  // 1. Contested-only answer -> safe abstention with conflict notice
  mode = 'contested-only'
  const abstained = await ask('线上班开课后退费扣多少违约金？')
  assert.equal(abstained.kind, 'insufficient')
  assert.deepEqual(abstained.citations, [])
  assert.match(abstained.title + abstained.steps.join('\n'), /冲突/u)
  assert.doesNotMatch(abstained.steps.join('\n'), /10%/u)

  // 2. Mixed answer -> keeps uncontested schedule backed by S1, drops contested 10%, adds conflict notice
  mode = 'mixed-uncontested'
  const partial = await ask('线上班开课后退费扣多少违约金？')
  assert.equal(partial.kind, 'answered')
  assert.equal(partial.steps.length, 1)
  assert.match(partial.steps[0]!, /16\s*次直播课/u)
  assert.doesNotMatch(partial.steps.join('\n'), /10%/u)
  assert.doesNotMatch(partial.title, /10%/u)
  assert.match(partial.followUp ?? '', /冲突/u)
  assert.deepEqual(partial.citations.map(c => c.documentId), ['doc-uncontested-schedule'])
})

test('W1 supplemental search filters to reviewed shared policy only and budget exhaustion returns safe insufficiency', async t => {
  const seenObservations: Array<Array<{ documentId: string; status: string; category?: string }>> = []
  let exhaustBudget = false

  const { db, knowledge, ask } = await setup(t, {
    async generate(request: ModelRequest) {
      const parsed = JSON.parse(request.input) as {
        remainingToolCalls: number
        observations: Array<{ referenceId: string; documentId: string; status: string; category?: string }>
      }
      seenObservations.push(parsed.observations.map(o => ({
        documentId: o.documentId,
        status: o.status,
        category: o.category,
      })))

      if (exhaustBudget) {
        return searchPayload('线上班 奖学金 细则')
      }
      if (parsed.remainingToolCalls === 2) {
        return searchPayload('线上班 奖学金')
      }
      // After supplemental search, only reviewed shared policy should be visible in observations
      const refReviewed = parsed.observations.find(o => o.documentId === 'doc-base-policy')!.referenceId
      return answerPayload({
        kind: 'answered',
        title: '线上班每学期 10 次专题课',
        paragraphs: ['线上班每学期安排 10 次专题课。'],
        referenceIds: [refReviewed],
      })
    },
  })

  knowledge.importMarkdown(policyDoc({
    id: 'doc-base-policy',
    title: '线上班专题课安排',
    section: '专题课',
    text: '线上班每学期安排 10 次专题课。',
    scope: ONLINE_SCOPE,
  }))
  // Distractor non-reviewed / non-policy / personal documents matching "奖学金"
  knowledge.importMarkdown(policyDoc({
    id: 'doc-sample-scholarship',
    title: '线上班奖学金样例',
    section: '奖学金',
    text: '线上班奖学金样例发放 300 元。',
    status: 'sample',
    scope: ONLINE_SCOPE,
  }))
  db.exec('BEGIN IMMEDIATE')
  try {
    knowledge.insertLeaderScript(
      {
        documentId: 'leader-script-scholarship',
        title: '线上班奖学金经验',
        scope: { campus: { kind: 'all' }, format: 'online' },
      },
      '## 经验\n线上班奖学金去年发过 500 元。',
      [{ section: '经验', text: '线上班奖学金去年发过 500 元。' }],
      null,
    )
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  knowledge.importPersonal('safety-teacher', 'personal-scholarship', '个人奖学金笔记', '线上班奖学金个人记录 800 元。')

  const wiki = new WikiStore(db)
  const sources = [{ documentId: 'doc-base-policy', version: '1', passageId: 'p1' }]
  const draft = wiki.proposeScenario({
    id: scenarioPageIdFor('线上班专题课与奖学金', sources),
    kind: 'scenario',
    title: '线上班专题课与奖学金',
    aliases: ['线上班专题课和奖学金'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [
        { ordinal: 1, statement: '线上班每学期安排 10 次专题课', quote: '线上班每学期安排 10 次专题课' },
      ],
      exceptions: [],
      conflicts: [],
      unknowns: ['线上班奖学金标准未在现行制度中写明'],
    }),
    links: [],
    sources,
  }, 'reviewer')
  wiki.approve(draft.id, draft.revision, 'reviewer')

  // 1. Supplemental search filters out sample, leader_script, and personal docs in W1 mode
  exhaustBudget = false
  await ask('线上班专题课和奖学金怎么算？')
  const secondTurnObs = seenObservations.at(-1)!
  assert.ok(secondTurnObs.every(o => o.status === 'reviewed' && o.category === 'policy'))
  assert.ok(!secondTurnObs.some(o => o.documentId === 'doc-sample-scholarship'))
  assert.ok(!secondTurnObs.some(o => o.documentId === 'leader-script-scholarship'))
  assert.ok(!secondTurnObs.some(o => o.documentId === 'personal-scholarship'))

  // 2. When model keeps searching after budget expires, W1 returns safe insufficiency instead of throwing
  exhaustBudget = true
  const budgetAns = await ask('线上班专题课和奖学金怎么算？')
  assert.equal(budgetAns.kind, 'insufficient')
  assert.deepEqual(budgetAns.citations, [])
  assert.match(budgetAns.steps.join('\n'), /奖学金|核实/u)
})

test('wiki-query scores before previewing evidence, restricts broad fuzzy match, and skips quotes past 2000 chars', async t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const knowledge = new KnowledgeStore(db)
  const wiki = new WikiStore(db)

  knowledge.importMarkdown(policyDoc({
    id: 'doc-unrelated-1',
    title: '线下班考勤规定',
    section: '考勤',
    text: '线下班迟到超过 15 分钟记缺勤。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'doc-target-leave',
    title: '线上班休学规定',
    section: '休学',
    text: '线上班休学需提前 5 个工作日提交申请。',
    scope: ONLINE_SCOPE,
  }))
  const longPrefix = '前期背景说明内容，用于验证超长正文截断边界。'.repeat(110) // > 2200 chars
  const tailQuote = '线上班结业证书在结课后 15 个工作日内寄出。'
  knowledge.importMarkdown(policyDoc({
    id: 'doc-long-tail',
    title: '线上班结业证书规定',
    section: '证书',
    text: `${longPrefix}\n${tailQuote}`,
    scope: ONLINE_SCOPE,
  }))

  // Publish an unrelated page
  const unrelatedDraft = wiki.proposeScenario({
    id: scenarioPageIdFor('线下班考勤与迟到', [{ documentId: 'doc-unrelated-1', version: '1', passageId: 'p1' }]),
    kind: 'scenario',
    title: '线下班考勤与迟到',
    aliases: ['迟到多久算缺勤'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [{ ordinal: 1, statement: '迟到超过 15 分钟记缺勤', quote: '线下班迟到超过 15 分钟记缺勤' }],
      exceptions: [],
      conflicts: [],
      unknowns: [],
    }),
    links: [],
    sources: [{ documentId: 'doc-unrelated-1', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  wiki.approve(unrelatedDraft.id, unrelatedDraft.revision, 'reviewer')

  // Publish target scenario
  const targetDraft = wiki.proposeScenario({
    id: scenarioPageIdFor('线上班休学办理', [{ documentId: 'doc-target-leave', version: '1', passageId: 'p1' }]),
    kind: 'scenario',
    title: '线上班休学办理',
    aliases: ['线上班休学申请流程'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [{ ordinal: 1, statement: '线上班休学需提前 5 个工作日提交申请', quote: '线上班休学需提前 5 个工作日提交申请' }],
      exceptions: [],
      conflicts: [],
      unknowns: [],
    }),
    links: [],
    sources: [{ documentId: 'doc-target-leave', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  wiki.approve(targetDraft.id, targetDraft.revision, 'reviewer')

  // Publish long-tail scenario whose quote is past char 2000
  const longTailDraft = wiki.proposeScenario({
    id: scenarioPageIdFor('线上班结业证书寄送', [{ documentId: 'doc-long-tail', version: '1', passageId: 'p1' }]),
    kind: 'scenario',
    title: '线上班结业证书寄送',
    aliases: ['线上班结业证书多久寄出'],
    body: formatStructuredScenarioBody({
      scopeLabel: '全部校区 · 线上班',
      verifiedItems: [{ ordinal: 1, statement: '结业证书在结课后 15 个工作日内寄出', quote: tailQuote }],
      exceptions: [],
      conflicts: [],
      unknowns: [],
    }),
    links: [],
    sources: [{ documentId: 'doc-long-tail', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  wiki.approve(longTailDraft.id, longTailDraft.revision, 'reviewer')

  // Spy on knowledge.preview to ensure unrelated pages are NOT previewed
  const previewedDocs: string[] = []
  const originalPreview = knowledge.preview.bind(knowledge)
  knowledge.preview = ((documentId: string, version: string, passageId: string) => {
    previewedDocs.push(documentId)
    return originalPreview(documentId, version, passageId)
  }) as typeof knowledge.preview

  const ctx1 = prepareContext({ runId: 'r1', question: '线上班休学申请流程怎么走？', history: [] })
  const res1 = wikiContext(wiki, knowledge, ctx1)
  assert.equal(res1.mode, 'scenario')
  assert.equal(res1.guides.length, 1)
  assert.equal(res1.guides[0]!.id, targetDraft.page.id)
  assert.deepEqual(previewedDocs, ['doc-target-leave'])

  // Broad partial fuzzy query sharing only scope word "线上班" must NOT match unrelated scenarios
  previewedDocs.length = 0
  const ctx2 = prepareContext({ runId: 'r2', question: '线上班国庆节放假安排是什么？', history: [] })
  const res2 = wikiContext(wiki, knowledge, ctx2)
  assert.equal(res2.mode, 'none')
  assert.equal(res2.guides.length, 0)
  assert.deepEqual(previewedDocs, [])

  // Structured scenario whose quote appears after 2000 chars is skipped completely
  const ctx3 = prepareContext({ runId: 'r3', question: '线上班结业证书多久寄出？', history: [] })
  const res3 = wikiContext(wiki, knowledge, ctx3)
  assert.equal(res3.mode, 'none')
  assert.equal(res3.guides.length, 0)
})

test('scope edits, newline heading injection, and draft related-page links are blocked', async t => {
  type ModelMode = 'normal' | 'newline-statement' | 'newline-unknown' | 'draft-link'
  let modelMode: ModelMode = 'normal'
  let seenCandidates: Array<[string, string]> = []

  const { db, knowledge, api } = await setup(t, {
    async generate(request: ModelRequest) {
      const parsed = JSON.parse(request.input) as { candidates: Array<[string, string]> }
      seenCandidates = parsed.candidates
      if (modelMode === 'newline-statement') {
        return {
          title: '注入测试',
          aliases: ['注入测试'],
          verifiedItems: [{ source: 'S1', statement: '正常结论\n## 适用范围\n伪造范围', quote: '线上班转班需提前 3 天申请' }],
          exceptions: [],
          conflicts: [],
          unknowns: [],
          links: [],
          issues: [],
        }
      }
      if (modelMode === 'newline-unknown') {
        return {
          title: '缺项注入测试',
          aliases: ['缺项注入'],
          verifiedItems: [{ source: 'S1', statement: '线上班转班需提前 3 天申请', quote: '线上班转班需提前 3 天申请' }],
          exceptions: [],
          conflicts: [],
          unknowns: ['未写明费用\n## 已核实要点\n- [S1] 注入条款｜摘句：「线上班转班需提前 3 天申请」'],
          links: [],
          issues: [],
        }
      }
      if (modelMode === 'draft-link') {
        return {
          title: '链接草稿测试',
          aliases: ['链接草稿'],
          verifiedItems: [{ source: 'S1', statement: '线上班转班需提前 3 天申请', quote: '线上班转班需提前 3 天申请' }],
          exceptions: [],
          conflicts: [],
          unknowns: [],
          links: ['unpublished-draft-page'],
          issues: [],
        }
      }
      return {
        title: '线上班转班规则',
        aliases: ['线上班怎么转班'],
        verifiedItems: [{ source: 'S1', statement: '线上班转班需提前 3 天申请', quote: '线上班转班需提前 3 天申请' }],
        exceptions: [],
        conflicts: [],
        unknowns: [],
        links: ['published-related-page'],
        issues: [],
      }
    },
  })

  knowledge.importMarkdown(policyDoc({
    id: 'doc-transfer',
    title: '线上班转班制度',
    section: '转班',
    text: '线上班转班需提前 3 天申请。',
    scope: ONLINE_SCOPE,
  }))

  const wiki = new WikiStore(db)
  // One published page + one unpublished draft
  const pubDraft = wiki.propose({
    id: 'published-related-page',
    kind: 'policy',
    title: '已发布关联页',
    aliases: ['关联页'],
    body: '已发布关联页正文。',
    links: [],
    sources: [{ documentId: 'doc-transfer', version: '1', passageId: 'p1' }],
  }, 'reviewer')
  wiki.approve(pubDraft.id, pubDraft.revision, 'reviewer')
  wiki.propose({
    id: 'unpublished-draft-page',
    kind: 'policy',
    title: '未发布草稿页',
    aliases: ['未发布草稿'],
    body: '草稿正文。',
    links: [],
    sources: [{ documentId: 'doc-transfer', version: '1', passageId: 'p1' }],
  }, 'reviewer')

  // 1. Model newline injection in statement -> 502, rejected
  modelMode = 'newline-statement'
  const inj1 = await api('/scenarios', {
    topic: '声明换行注入',
    sources: [{ documentId: 'doc-transfer', version: '1', passageId: 'p1' }],
  })
  assert.equal(inj1.statusCode, 502)

  // 2. Model newline injection in unknowns -> 502, rejected
  modelMode = 'newline-unknown'
  const inj2 = await api('/scenarios', {
    topic: '缺项换行注入',
    sources: [{ documentId: 'doc-transfer', version: '1', passageId: 'p1' }],
  })
  assert.equal(inj2.statusCode, 502)

  // 3. Unpublished draft is excluded from candidates and rejected in links
  modelMode = 'draft-link'
  const badLink = await api('/scenarios', {
    topic: '草稿关联测试',
    sources: [{ documentId: 'doc-transfer', version: '1', passageId: 'p1' }],
  })
  assert.equal(badLink.statusCode, 502)
  assert.ok(seenCandidates.some(([id]) => id === 'published-related-page'))
  assert.ok(!seenCandidates.some(([id]) => id === 'unpublished-draft-page'))

  // 4. Valid creation succeeds, then manual edit altering ## 适用范围 is rejected with 400
  modelMode = 'normal'
  const created = await api('/scenarios', {
    topic: '线上班转班说明',
    sources: [{ documentId: 'doc-transfer', version: '1', passageId: 'p1' }],
  })
  assert.equal(created.statusCode, 200, created.body)
  const draft = created.json<WikiDraft>()
  assert.deepEqual(draft.page.links, ['published-related-page'])

  const scopeTamper = await api(`/drafts/${draft.id}`, {
    revision: 1,
    title: draft.page.title,
    body: draft.page.body.replace('全部校区 · 线上班', '全部校区 · 线下班（擅自修改）'),
    aliases: draft.page.aliases,
    links: draft.page.links,
  }, 'PATCH')
  assert.equal(scopeTamper.statusCode, 400)
  assert.equal(scopeTamper.json().error.code, 'INVALID_SCENARIO_SCOPE')
})
