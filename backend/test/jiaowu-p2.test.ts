import assert from 'node:assert/strict'
import test from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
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
    if (!unsafe) assert.ok(streamed.includes(flow))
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
