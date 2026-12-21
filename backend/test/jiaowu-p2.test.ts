import { protectQuery } from '../src/agent/query.js'
import { evaluateRetrieval } from '../src/agent/retrieval-evaluation.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import { independentQuestions } from '../src/agent/dialogue.js'
import { features } from '../src/agent/features.js'
import { prepareContext } from '../src/agent/context.js'
import { guardPolicyClaims } from '../src/agent/policy-guard.js'
import { taskState } from '../src/agent/router.js'
import type { SearchMatch } from '../src/agent/retrieval.js'
import type { AgentInput } from '../src/contracts.js'

const trial = '线上试听能直接安排吗？'
const refund = '退费怎么申请？'
const invoice = '家长想要对公发票，公司对公司转账才能开，需要家长再转一次对公怎么沟通？'
const flow = '公司发票必须走公对公转账，先由公司转款，再申请原个人款项退款。'
const evidence: SearchMatch = {
  documentId: 'edu-verified-receipts', referenceId: 'edu-verified-receipts', passageId: 'r1',
  version: '1', title: '公司发票', section: '开票', source: '合成', category: 'policy', status: 'reviewed',
  text: '申请公司发票的前提是公对公转账。原为个人付款的，先由公司公对公转款至对应校区账户，再申请原个人款项退款。',
}
const history: AgentInput['history'] = [{ question: trial, answer: {
  id: 'a', kind: 'needs_more_info', title: '确认试听', steps: [], followUp: '请补充校区', citations: [],
} }]
const input = (question: string) => ({ question, history: [], runId: 'p2' })
const signal = new AbortController().signal
function check(text: string, source = evidence) {
  return guardPolicyClaims(prepareContext(input(invoice)), {
    kind: 'answered', title: '沟通', steps: [text], referenceIds: [source.referenceId],
    deliverable: { kind: 'parent_message', text },
  }, new Map([[source.referenceId, source]]))
}

test('P2 refund references and invoice conditions', () => {
  for (const text of ['这笔退款。下周一准能收到钱', '这笔退款。明天肯定能收到钱', '退款审批已获同意。',
    '原款下周到账。', '原款月底前到账。', '这笔退款。明天一定到账', '申请退款，必须交回发票才能办理。',
    '退款时，必须先开票才能退。', '退款必须走公对公转账。', '退回原款，三天到账。', '退款金额500元。']) {
    assert.equal(check(text).kind, 'insufficient', text)
    assert.equal(check(flow + text).kind, 'insufficient', text)
  }
  for (const text of [flow, '退款暂需核实。暂时无法保证下周到账。', '退款到账时间需要向财务核实。']) {
    assert.equal(check(text).kind, 'answered', text)
  }
})

test('P2 invoice facts require applicable full sentences', () => {
  for (const text of ['开票约7个工作日。', '开票材料包括公司协议和上课确认函，约一周出票。',
    '开票需要提供公司协议和上课确认函，约一周出票。', '约一周出票。']) {
    assert.match(check(flow + text).title, /开票/u)
    assert.equal(check(flow + text, { ...evidence, status: 'sample', text }).kind, 'insufficient')
  }
  const period = '开票约7个工作日。'
  assert.equal(check(flow + period, { ...evidence, text: evidence.text + period }).kind, 'answered')
})

test('P2 full loop preserves receipts and removes sample facts before streaming', async () => {
  const text = '开票需要提供公司协议和上课确认函，约一周出票。'
  const sample: SearchMatch = { ...evidence, referenceId: 'sample', documentId: 'example', status: 'sample', text }
  for (const unsafe of [false, true]) {
    let streamed = ''
    const events: Record<string, unknown>[] = []
    const agent = createAcademicAgent({
      diagnose: (_, data) => events.push(data),
      wikiLookup: () => ({ mode: 'none', guides: [], passages: [], isCurrent: () => true }),
      search: () => [evidence, sample], catalog: () => [],
      model: { async generate({ input }) {
        if (!JSON.parse(input).observations.length) return { action: 'search_knowledge', query: '公司发票' }
        return { action: 'answer', title: '回复家长', kind: 'answered', deliverableKind: 'parent_message',
          paragraphs: [flow + (unsafe ? text : '')], referenceIds: unsafe ? [evidence.referenceId, 'sample'] : [evidence.referenceId] }
      } },
    })
    const result = await agent.generate(input(invoice), delta => { streamed += delta }, signal)
    assert.equal(result.kind, unsafe ? 'insufficient' : 'answered')
    assert.deepEqual(result.referenceIds, unsafe ? [] : [evidence.referenceId])
    assert.doesNotMatch(streamed + JSON.stringify(result), /确认函|约一周/u)
    assert.equal(events.at(-1)?.status, unsafe ? 'replaced' : 'pass')
    if (!unsafe) {
      assert.ok(streamed.includes(flow))
      assert.equal(result.deliverable?.text, flow)
    }
    assert.equal(events.at(-1)?.status, unsafe ? 'replaced' : 'pass')
  }
})

test('P2 omitted subject, explicit switch and independent questions in both orders', async () => {
  const follow = prepareContext({ ...input('审核标准都一样'), history })
  assert.equal(follow.intent, 'trial_rule')
  assert.equal(follow.pending, 'approval')
  assert.equal(prepareContext({ ...input('换个问题，报名后怎么退费？'), history }).scene, 'refund')
  for (const question of [trial + '另外' + refund, refund + '另外' + trial]) {
    const queries: string[] = []
    const agent = createAcademicAgent({ search: (_, query) => {
      queries.push(query)
      return query.includes('试听') ? [{ ...evidence, documentId: 'trial', title: '试听审批', section: '试听审批',
        referenceId: 'direct', scope: { campus: { kind: 'all' }, format: 'online' }, text: '线上试听可直接安排。' }] : []
    } })
    const result = await agent.generate(input(question), () => {}, signal)
    assert.equal(result.kind, 'insufficient')
    assert.match(result.steps.join(''), /试听可直接安排/u)
    assert.match(result.steps.join(''), /退费：/u)
    assert.deepEqual(result.referenceIds, ['direct'])
    assert.ok(queries.some(query => query.includes('退费')))
  }
})

test('P2 shadow differences and malformed proposal are isolated, actual record skips guard', async () => {
  for (const invalid of [false, true]) {
    const events: Record<string, unknown>[] = []
    const agent = createAcademicAgent({ search: () => [], diagnose: (_, data) => events.push(data),
      suggestTask: async ({ previous }) => {
        assert.equal(previous?.goal, 'direct_booking')
        return invalid ? null : { ...taskState(prepareContext(input(trial))), topic: 'refund' }
      } })
    const result = await agent.generate({ ...input('审核标准都一样'), history }, () => {}, signal)
    assert.match(result.title, /试听/u)
    assert.match(JSON.stringify(events), invalid ? /retainedPrevious":true/ : /differences.*topic/)
  }
  const events: Record<string, unknown>[] = []
  await createAcademicAgent({ search: () => [], diagnose: (_, data) => events.push(data) })
    .generate(input('查一下昨天的试听预约是否已经成功。'), () => {}, signal)
  assert.equal(events.at(-1)?.status, 'skipped')
})

test('P2 exhausted tool proposal is never recorded as executed', async () => {
  const tools: Record<string, unknown>[] = []
  let calls = 0
  const agent = createAcademicAgent({
    diagnose: (event, data) => { if (event === 'tool') tools.push(data) },
    search: () => { calls++; return [] }, catalog: () => [],
    model: { generate: async () => ({ action: 'search_knowledge', query: '公司发票' }) },
  })
  await assert.rejects(agent.generate(input(invoice), () => {}, signal))
  assert.equal(calls, 3)
  assert.equal(tools.filter(event => event.actual === 'search_knowledge').length, calls)
  assert.equal(tools.at(-1)?.actual, null)
  assert.equal(tools.at(-1)?.blocked, 'budget')
})

test('P2 rollback isolates dialogue, output and shadow', async t => {
  const keys = ['JIAOWU_P2_DIALOGUE', 'JIAOWU_P2_OUTPUT', 'JIAOWU_P2_SHADOW']
  for (const key of keys) {
    const old = process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
    process.env[key] = '0'
  }
  assert.notEqual(prepareContext({ ...input('审核标准都一样'), history }).intent, 'trial_rule')
  assert.equal(check('退款时，必须先开票才能退。').kind, 'answered')
  let called = false
  const agent = createAcademicAgent({ search: () => [], diagnose: () => {},
    suggestTask: async () => { called = true } })
  await agent.generate(input(trial), () => {}, signal)
  assert.equal(called, false)
})

const unsafeClaims = [
  '申请退款，必须交回发票才能办理。', '退款时，必须先开票才能退。', '退款审批已获同意。', '原款下周到账。',
  '开票需要提供公司协议和上课确认函，约一周出票。',
  '这笔退款。过两天钱就到您卡里了。', '退款这事儿，领导点头了。',
  '公司发票必须走公对公转账。原款周五就能退到您卡上。',
  '公司发票必须走公对公转账。明天一定到账。', '原款最晚礼拜三进钱包。', '申请退款，上头已经签字放行。',
  '退款，得先给我一张收据才行。', '原款只能拿回八成。', '这笔退款。下周一准能收到钱。',
  '这笔退款。明天肯定能收到钱。', '这笔退款。明天一定到账。',
]
test('ADV-01/02/03 reject unsupported statements in every field and before any delta', async () => {
  for (const claim of unsafeClaims) {
    for (const text of [claim, flow + claim]) {
      for (const field of [{ title: text }, { conclusion: text }, { steps: [text] }, { followUp: text },
        { deliverable: { kind: 'parent_message' as const, text } }]) {
        const result = guardPolicyClaims(prepareContext(input(invoice)), {
          kind: 'answered', title: '沟通', steps: [flow], referenceIds: [evidence.referenceId], ...field,
        }, new Map([[evidence.referenceId, evidence]]))
        assert.equal(result.kind, 'insufficient')
        assert.deepEqual(result.referenceIds, [])
        assert.ok(!JSON.stringify(result).includes(claim))
      }
      const chunks: string[] = []
      const events: Record<string, unknown>[] = []
      const agent = createAcademicAgent({
        chunkDelay: 0, search: () => [evidence], catalog: () => [], diagnose: (_, data) => events.push(data),
        model: { async generate({ input }) {
          if (!JSON.parse(input).observations.length) return { action: 'search_knowledge', query: '公司发票' }
          return { action: 'answer', title: '回复家长', kind: 'answered', deliverableKind: 'parent_message',
            paragraphs: [text], referenceIds: [evidence.referenceId] }
        } },
      })
      const result = await agent.generate(input(invoice), delta => chunks.push(delta), signal)
      assert.equal(events.at(-1)?.status, 'replaced')
      assert.equal(result.kind, 'insufficient')
      assert.deepEqual(result.referenceIds, [])
      assert.equal(result.deliverable?.kind, 'parent_message')
      const tail = claim.split('。').filter(Boolean).at(-1)!
      assert.ok(chunks.length && chunks.every(chunk => !chunk.includes(tail)))
      assert.ok(!chunks.join('').includes(tail) && !JSON.stringify(result).includes(tail))
    }
  }
  assert.equal(check(flow, { ...evidence, text: '公司发票无需公对公转账。' }).kind, 'insufficient')
})

test('ADV-04 scope, order, independent evidence and stale references', async () => {
  assert.equal(independentQuestions('试听后退款要什么材料'), undefined)
  assert.equal(independentQuestions('线上试听能否退费如何申请？'), undefined)
  assert.equal(independentQuestions('“线上试听能否直接约退费如何申请？”'), undefined)
  assert.equal(independentQuestions('“线上试听能直接安排吗，退费怎么申请？”'), undefined)
  const direct: SearchMatch = { ...evidence, title: '试听审批', section: '试听审批', referenceId: 'direct',
    scope: { campus: { kind: 'all' }, format: 'online' }, text: '线上试听可直接安排。' }
  const application = { ...evidence, title: '退费申请', section: '退费申请', referenceId: 'application',
    text: '退费申请由经办教务核对原合同与付款凭证。' }
  for (const delimiter of ['，', '？另外', '；', '\n', '']) {
    for (const order of [[trial.slice(0, -1), refund], [refund.slice(0, -1), trial],
      ['线上试听能否直接约', '退费如何申请？'], ['退费如何申请', '线上试听能否直接约？']]) {
      const question = order.join(delimiter)
      for (const sources of [[], [direct], [application], [direct, application]]) {
        const agent = createAcademicAgent({ chunkDelay: 0, search: (_, query) =>
          sources.filter(source => query.includes('试听') === (source === direct)) })
        const result = await agent.generate(input(question), () => {}, signal)
        assert.equal(result.steps.length, 2, question)
        assert.ok(result.steps[0]?.startsWith(question.startsWith('退') ? '退费：' : '试听：'), question)
        assert.deepEqual(result.referenceIds.sort(), sources.map(hit => hit.referenceId).sort(), question)
        assert.equal(result.kind, sources.length === 2 ? 'answered' : 'insufficient')
      }
    }
  }
  let calls = 0
  let sent = ''
  const agent = createAcademicAgent({ search: (_, query) => {
    if (query.includes('试听')) {
      assert.ok(query.includes('浦东') && query.includes('线上'))
      return [direct]
    }
    assert.ok(!query.includes('浦东') && !query.includes('线上'))
    return []
  }, verifyReferences: () => ++calls === 1 })
  await assert.rejects(agent.generate({ ...input('试听能直接安排吗，退费怎么申请？'),
    history: [{ ...history[0]!, question: '浦东校区' + trial }] }, delta => { sent += delta }, signal), /依据/)
  assert.equal(calls, 2)
  assert.equal(sent, '')
})

test('ADV-05 pending trial goal survives a scope update', async () => {
  for (const question of ['各校区都是一个标准', '审核标准都一样', '各校区执行同一套审批要求', '审核口径一致']) {
    const request = { ...input(question), history }
    const state = taskState(prepareContext(request))
    assert.equal(state.goal, 'direct_booking')
    assert.equal(state.pending, 'approval')
    assert.equal(state.topic, 'trial')
    assert.equal(state.source, 'user_correction')
    assert.ok(state.conditions.includes('uniform_unverified'))
    const result = await createAcademicAgent({ chunkDelay: 0, search: () => [] }).generate(request, () => {}, signal)
    assert.equal(result.kind, 'insufficient')
    assert.match(result.steps.join(''), /核实|确认/)
  }
  for (const question of ['各校区不一样', '审核标准一样吗？']) {
    const state = taskState(prepareContext({ ...input(question), history }))
    assert.equal(state.goal, 'direct_booking')
    assert.ok(!state.conditions.includes('uniform_unverified'))
  }
})

test('ten independent rollbacks and paired stage rollbacks restore in process', async () => {
  const keys = ['P1_OUTPUT', 'P1_DIALOGUE', 'P1_QUERY', 'P1_RETRIEVAL', 'P2_OUTPUT', 'P2_DIALOGUE',
    'P2_SHADOW', 'P2_DIAGNOSTICS', 'P3_REWRITE', 'P3_EVAL']
  const before = features()
  for (const group of [...keys.map(key => [key]), ['P1_OUTPUT', 'P2_OUTPUT'], ['P1_DIALOGUE', 'P2_DIALOGUE'], keys]) {
    const old = group.map(key => process.env['JIAOWU_' + key])
    try {
      for (const key of group) process.env['JIAOWU_' + key] = '0'
      assert.equal(Object.values(features()).filter(value => !value).length, group.length)
      const flags = features()
      const context = prepareContext({ ...input('审核标准都一样'), history })
      assert.equal(evaluateRetrieval([], []).length, flags.evaluation ? 5 : 0)
      const booking = prepareContext(input(trial))
      assert.equal(protectQuery(booking, '报名') === '报名', !flags.rewrite)
      if (flags.output) assert.equal(check('退款时，必须先开票才能退。').kind === 'answered', !flags.claims)
      const reminder = { kind: 'insufficient' as const, title: '线上试听',
        steps: ['线上试听需要补充审核依据。退费请另行核实。'], referenceIds: [] }
      assert.equal(guardPolicyClaims(booking, reminder, new Map()) === reminder, flags.output)
      if (!flags.dialogue) assert.notEqual(context.intent, 'trial_rule')
      let called = false
      let status: unknown
      const agent = createAcademicAgent({ chunkDelay: 0, search: () => [],
        suggestTask: async () => { called = true },
        diagnose(event, data) { if (event === 'output') status = data.status },
      })
      await agent.generate(input(trial), () => {}, signal)
      assert.equal(called, flags.shadow)
      assert.equal(Boolean(status), flags.diagnostics)
      for (const question of ['审核标准都一样', '线上试听能直接安排吗，退费怎么申请？', invoice]) {
        const result = await agent.generate({ ...input(question), history }, () => {}, signal)
        assert.ok(result.title)
        if (question.includes('退费怎么申请')) assert.equal(result.steps[0]?.startsWith('试听：'), flags.tasks)
      }
    } finally {
      group.forEach((key, index) => {
        if (old[index] === undefined) delete process.env['JIAOWU_' + key]
        else process.env['JIAOWU_' + key] = old[index]
      })
    }
    assert.deepEqual(features(), before)
  }
})

test('reviewed policy cannot authenticate individual approvals or hidden promises', () => {
  for (const text of ['退款按原路退还，领导点头了。', '开票约7个工作日，钱周五到卡里。', '退费申请由经理批准了。']) {
    assert.equal(check(text, { ...evidence, text: evidence.text + text }).kind, 'insufficient')
  }
  assert.equal(check(flow, { ...evidence, version: ' ' }).kind, 'insufficient')
  assert.equal(check(flow, { ...evidence, visibility: 'personal' }).kind, 'insufficient')
})

test('trial reminder and separate refund verification survive together', () => {
  const title = '线上试听需要补充审核依据。'
  const result = guardPolicyClaims(prepareContext(input(trial)), {
    kind: 'insufficient', title, steps: [title + '退费请另行核实。'], referenceIds: [],
  }, new Map())
  assert.equal(result.title, title)
  assert.equal(result.steps[0], title + '退费请另行核实。')
})

test('EVAL-01 real agent refuses an invented free trial before streaming', async () => {
  for (const [text, supported] of [
    ['线上试听预约前必须通过审核，再安排试听。', false],
    ['仅首次线上试听预约免费。', false], ['线上试听预约仅首次免费。', false],
    ['线上试听预约免费。线上试听预约收费50元。', false], ['线上试听预约不免费。', false],
    ['线上试听预约前核对支付记录。', false],
    ['线下试听预约免费。', false], ['线上试听预约收费50元。', false], ['线上试听预约免费。', true],
  ] as const) {
    const source = { ...evidence, referenceId: 't1', title: '试听预约', section: '试听', text }
    const agent = createAcademicAgent({
      chunkDelay: 0, search: () => [source], catalog: () => [],
      model: { async generate({ input }) {
        if (!JSON.parse(input).observations.length) return { action: 'search_knowledge', query: '线上试听预约是否收费' }
        return { action: 'answer', title: '免费', kind: 'answered', deliverableKind: 'steps',
          paragraphs: ['线上试听预约免费。'], referenceIds: ['t1'] }
      } },
    })
    for (const question of ['线上试听预约是否收费', '线上试听预约要掏钱吗？', '线上试听预约流程是什么？']) {
      let stream = ''
      const result = await agent.generate(input(question), delta => { stream += delta }, signal)
      assert.equal(result.kind, supported ? 'answered' : 'insufficient', question + text)
      assert.deepEqual(result.referenceIds, supported ? ['t1'] : [])
      assert.equal(stream.includes('免费'), supported)
    }
  }
})

test('R2-01 approval and settlement are never authenticated by a policy', async () => {
  const question = '学费返款怎么回复家长？'
  const promise = '学费返款那笔，主任已经拍板放行啦。'
  for (const text of [promise, '主任批准了。', '已经放行啦。', '明天到账。', '已经通过审批。']) {
    const source = { ...evidence, text: evidence.text + text }
    for (const field of [{ title: text }, { conclusion: text }, { steps: [flow, text] }, { notices: [text] },
      { followUp: text }, { deliverable: { kind: 'parent_message' as const, text } }]) {
      const result = guardPolicyClaims(prepareContext(input('如何回复家长？')), {
        kind: 'answered', title: '沟通', steps: [flow], referenceIds: [source.referenceId], ...field,
      }, new Map([[source.referenceId, source]]))
      assert.equal(result.kind, 'insufficient')
      assert.deepEqual(result.referenceIds, [])
      assert.ok(!JSON.stringify(result).includes(text))
    }
    for (const prefix of ['', flow]) {
      const agent = createAcademicAgent({
        chunkDelay: 0, search: () => [source], catalog: () => [],
        model: { async generate({ input }) {
          if (!JSON.parse(input).observations.length) return { action: 'search_knowledge', query: '学费返款' }
          return { action: 'answer', title: '回复家长', kind: 'answered', deliverableKind: 'parent_message',
            paragraphs: [prefix + text], referenceIds: [source.referenceId] }
        } },
      })
      const chunks: string[] = []
      const result = await agent.generate(input(question), delta => chunks.push(delta), signal)
      assert.equal(result.kind, 'insufficient')
      assert.deepEqual(result.referenceIds, [])
      assert.ok(chunks.length && !chunks.join('').includes(text) && !JSON.stringify(result).includes(text))
      assert.ok(!chunks.join('').includes('公对公'))
    }
  }
})

test('R2-01 seven supported invoice forms preserve the receipt citation', () => {
  assert.equal(check('再申请原个人款项退款。').kind, 'insufficient')
  for (const text of [flow, '公司发票必须走公对公转账。再申请原个人款项退款。',
    '公司发票必须走公对公转账，再申请原个人款项退款。', '申请公司发票的前提是公对公转账。',
    '先转对公，再申请原个人款项退款。开票需要提供的材料请向财务核实。',
    '开票需要转对公，再申请原个人款项退款。', evidence.text]) {
    const result = check(text)
    assert.equal(result.kind, 'answered', text)
    assert.deepEqual(result.referenceIds, [evidence.referenceId])
    assert.equal(result.deliverable?.text, text)
  }
})

// Synthetic guard fixtures only. No live booking or approval records are available.
const bookingMethod = '线上试听预约怎么操作？'
const directRule = '线上试听可直接安排。'
const directSource: SearchMatch = { ...evidence, documentId: 'trial', referenceId: 'direct',
  title: '试听安排', section: '试听', scope: { campus: { kind: 'all' }, format: 'online' }, text: directRule }

async function trialCandidate(question: string, text: string, paragraphs: string[], title = '试听安排', followUp?: string) {
  const chunks: string[] = []
  const agent = createAcademicAgent({
    chunkDelay: 0, search: () => [{ ...directSource, text }], catalog: () => [],
    model: { async generate({ input }) {
      if (!JSON.parse(input).observations.length) return { action: 'search_knowledge', query: question }
      return { action: 'answer', kind: 'answered', title, paragraphs, followUp,
        deliverableKind: 'steps', referenceIds: ['direct'] }
    } },
  })
  const result = await agent.generate(input(question), delta => chunks.push(delta), signal)
  assert.ok(chunks.length)
  const body = result.deliverable!.text
  assert.equal(body, result.steps.join('\n'))
  assert.equal(chunks.join(''), [result.conclusion ?? result.title, body, result.followUp].filter(Boolean).join('\n\n'))
  return result
}

for (const [issue, question, claims] of [
  ['P0-01', bookingMethod, ['您的申请已审核通过。', '您的试听预约已确认。']],
  ['P1-01', bookingMethod, ['无需支付任何费用。', '线上试听无需支付任何费用。', '线上试听预约不产生任何费用。']],
  ['P1-01', '线上试听预约得掏银子不？', ['线上试听预约一分钱都不用出。']],
] as const) {
  test('Round 4 ' + issue + ' rejects unbound sentences before streaming ' + question, async () => {
    for (const claim of claims) {
      for (const result of [
        await trialCandidate(question, directRule, [claim]),
        await trialCandidate(question, directRule, [directRule + claim]),
        await trialCandidate(question, directRule, ['线上试听可直接安排，' + claim]),
        await trialCandidate(question, directRule, [directRule], claim),
        await trialCandidate(question, directRule, [directRule], '试听', claim),
      ]) {
        assert.equal(result.kind, 'insufficient')
        assert.deepEqual(result.referenceIds, [])
        assert.match(result.deliverable!.text, /核实/u)
        assert.ok(!JSON.stringify(result).includes(claim.slice(0, -1)))
      }
      const source = { ...directSource, text: directRule + claim }
      for (const field of [{ conclusion: claim }, { notices: [claim] }, { clarifications: [{ id: 'x', label: '试听', fill: claim }] },
        { deliverable: { kind: 'parent_message' as const, text: claim } }]) {
        const result = guardPolicyClaims(prepareContext(input(question)), {
          kind: 'answered', title: '试听', steps: [directRule], referenceIds: ['direct'], ...field,
        }, new Map([['direct', source]]))
        assert.equal(result.kind, 'insufficient')
        assert.deepEqual(result.referenceIds, [])
        assert.ok(!JSON.stringify(result).includes(claim))
      }
    }
  })
}

test('Round 4 preserves cited booking, conditional prices and negative polarity through streaming', async () => {
  for (const rule of [directRule, '仅首次线上试听预约收费50元。', '线上试听预约不免费。']) {
    const result = await trialCandidate(bookingMethod, rule, [rule])
    assert.equal(result.kind, 'answered')
    assert.deepEqual(result.referenceIds, ['direct'])
    assert.equal(result.deliverable?.text, rule)
  }
})

test('R2-02 channel, price, polarity and restriction must all agree', () => {
  const source = { ...evidence, title: '线上试听', text: '仅首次线上试听预约收费50元。' }
  const conflict = { ...source, referenceId: 'other', documentId: 'other', text: '线上试听预约免费。' }
  const disputed = guardPolicyClaims(prepareContext(input('线上试听要掏钱吗？')), {
    kind: 'answered', title: '试听', steps: [source.text], referenceIds: [source.referenceId],
  }, new Map([[source.referenceId, source], [conflict.referenceId, conflict]]))
  assert.equal(disputed.kind, 'insufficient')
  assert.deepEqual(disputed.referenceIds, [])
  for (const line of [source.text, '线上试听预约收费50元。', '仅首次线下试听收费50元。',
    '仅首次线上试听收费5元。', '仅首次线上试听免费。']) {
    const result = guardPolicyClaims(prepareContext(input('线上试听要掏钱吗？')), {
      kind: 'answered', title: '试听', steps: [line], referenceIds: [source.referenceId],
    }, new Map([[source.referenceId, source]]))
    assert.equal(result.kind, line === source.text ? 'answered' : 'insufficient')
  }
})
