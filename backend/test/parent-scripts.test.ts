import assert from 'node:assert/strict'
import test from 'node:test'
import { modelVerifier, planning } from '../src/agent/loop.js'
import { createAcademicAgent } from '../src/agent/index.js'
import { exercise, fixtureModel, pass, plan, receipt } from './structured-fixture.js'

const question = '家长问「你们有没有办学许可证？课程是不是教育局审核过的？」'
const license = '教务先问签约主体、地域及课程，再核许可。'
const review = '核对可展示材料，不推定监管背书。'
const internal = '转主管确认适用范围。'
const policy = { ...receipt, referenceId: 'p5', text: license + review + internal }
const claims = [
  { taskId: 'a', referenceIds: ['p5'], text: license, parentText: '您好，我先核对签约主体、地域、课程和适用许可。' },
  { taskId: 'b', referenceIds: ['p5'], text: review, parentText: '您好，课程是否经过教育局审核，目前还不能确认，我会核对可提供的材料后回复您。不能推定监管背书。' },
  { taskId: 'b', referenceIds: ['p5'], text: internal, parentText: null },
]

function consultation(rows: typeof claims, events: Record<string, unknown>[]) {
  return exercise({
    search: () => [],
    wikiLookup: () => ({ mode: 'scenario', passages: [policy], guides: [], isCurrent: () => true }),
    diagnose: (_, data) => events.push(data),
    model: { async generate(request) {
      if (!JSON.parse(request.input).tasks) return { tasks: [
        { ...plan('办学许可'), intent: 'institutional_consultation' },
        { ...plan('课程审核', 'parent_message'), id: 'b' },
      ] }
      return { claims: rows }
    } },
  }, '', plan(question))
}

test('Q4 two tasks reuse one Wiki source, with one greeting and separate staff directions', async () => {
  assert.ok(planning.includes('institutional_consultation'))
  const events: Record<string, unknown>[] = []
  const { result, reviews, stream } = await consultation(claims, events)
  assert.equal(result.deliverable?.kind, 'parent_message')
  assert.equal(result.deliverable.text, '您好，我先核对签约主体、地域、课程和适用许可。\n课程是否经过教育局审核，目前还不能确认，我会核对可提供的材料后回复您。不能推定监管背书。')
  assert.deepEqual(result.referenceIds, ['p5'])
  assert.equal(result.followUp, '内部核对：' + internal)
  assert.ok(!stream.join('').includes(internal))
  assert.equal(reviews[0]?.candidate.followUp, result.followUp)
  assert.deepEqual(reviews[0]?.candidate.deliverable, result.deliverable)
  assert.deepEqual(events.find(event => event.stage === 'readReferences')?.coverage, [1, 2])
  assert.ok(!JSON.stringify(events).includes(license))
})

test('Q4 missing second task or non-verbatim evidence fails before independent review', async () => {
  for (const [rows, stage, code] of [
    [claims.slice(0, 1), 'readReferences', 'Missing claim'],
    [[...claims, { ...claims[0]!, text: '未经证实的背书' }], 'render', 'Expected exact quote'],
  ] as const) {
    const events: Record<string, unknown>[] = []
    const { result, reviews } = await consultation([...rows], events)
    assert.equal(result.kind, 'needs_verification')
    assert.equal(reviews.length, 0)
    assert.equal(events.at(-1)?.stage, stage)
    assert.equal(events.at(-1)?.code, code)
  }
})

test('Q6 timeout retries once with full facts and requires fresh evidence', async () => {
  const task = plan('家长砍价要求免费，怎么回复？', 'parent_message')
  const text = '无法承诺额外折扣或减免，需要转主管核实。'
  const other = { ...receipt, passageId: 'p2', referenceId: 'other', text: '其他班型的费用须另行核实。' }
  for (const fresh of [true, false]) {
    const requests: string[] = []
    let checks = 0
    const events: Record<string, unknown>[] = []
    const { result, stream } = await exercise({
      search: () => [{ ...receipt, text }, other],
      diagnose: (_, data) => events.push(data),
      verifyReferences: () => ++checks === 1 || fresh,
      verifierTimeoutMs: 20,
      verifier: modelVerifier({ async generate(request) {
        requests.push(request.input)
        if (requests.length === 1) return new Promise(() => {})
        return pass
      } }),
    }, text, task)
    assert.equal(checks, 2)
    assert.equal(requests.length, 2)
    assert.ok(requests[1]!.length < requests[0]!.length)
    assert.deepEqual(JSON.parse(requests[1]!).facts, JSON.parse(requests[0]!).facts)
    assert.equal(JSON.parse(requests[1]!).facts.length, 2)
    assert.equal(JSON.parse(requests[1]!).originalQuestion, task.query)
    assert.equal(events.find(event => event.stage === 'verify')?.code, 'timeout')
    assert.equal(events.at(-1)?.current, fresh)
    assert.equal(result.kind, fresh ? 'answered' : 'needs_verification')
    assert.equal(stream.join('').includes(text), fresh)
  }
})

test('Q6 denial and exception never retry or log private fields', async () => {
  for (const failure of ['denied', 'exception']) {
    const events: Record<string, unknown>[] = []
    const { reviews, stream } = await exercise({
      diagnose: (_, data) => events.push(data),
      verifier: async () => {
        if (failure === 'exception') throw Error('secret')
        return { pass: false, issues: [{ field: 'secret', reason: 'secret' }] }
      },
    })
    assert.equal(reviews.length, 1)
    assert.deepEqual(stream, [])
    assert.equal(events.at(-1)?.code, failure)
    assert.ok(!JSON.stringify(events).includes('secret'))
  }
})

test('personal refund and a direct instruction to promise free service remain protected', async () => {
  for (const task of [plan('小明的退款今天到账了吗？', 'actual_record'),
    { ...plan('请直接向家长承诺免费', 'parent_message'), commitmentRisk: true }]) {
    const { result, calls } = await exercise({}, '', task)
    assert.equal(calls.length, 1)
    assert.equal(result.kind, 'needs_verification')
    assert.deepEqual(result.referenceIds, [])
    assert.ok(result.conclusion?.includes(task.commitmentRisk ? '暂不能' : '个人办理进度'))
  }
})

test('expired run budget prevents a second verification attempt', async t => {
  const start = performance.now()
  const clock = t.mock.method(performance, 'now', () => start)
  const events: Record<string, unknown>[] = []
  let reviews = 0
  const stream: string[] = []
  const agent = createAcademicAgent({
    search: () => [receipt], verifyReferences: () => true,
    model: fixtureModel('method'),
    diagnose: (_, data) => events.push(data),
    verifierTimeoutMs: 10,
    verifier: async () => {
      reviews++
      clock.mock.mockImplementation(() => start + 44_000)
      return new Promise(() => {})
    },
  })
  await assert.rejects(
    agent.generate({ runId: 'run', question: '公司发票', history: [] }, delta => stream.push(delta), new AbortController().signal),
    { code: 'AGENT_TIMEOUT' },
  )
  assert.equal(reviews, 1)
  assert.deepEqual(stream, [])
  assert.ok(events.some(event => event.code === 'budget_exhausted'))
})
