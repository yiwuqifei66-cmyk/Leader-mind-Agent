import assert from 'node:assert/strict'
import test from 'node:test'
import { modelVerifier, planning, readTasks } from '../src/agent/loop.js'
import { exercise, plan, receipt, pass, reject, fixtureModel } from './structured-fixture.js'
import { createAcademicAgent } from '../src/agent/index.js'

for (const [label, verifier] of Object.entries({
  absent: undefined,
  rejected: async () => reject,
  issues: async () => ({ ...reject, pass: true }),
  malformed: async () => ({ pass: 'yes', issues: [] }),
  extra: async () => ({ ...pass, bypass: true }),
  exception: async () => { throw Error('private') },
  empty: async () => null,
})) {
  test('verifier fails closed: ' + label, async () => {
    const { result, stream, thinking } = await exercise({ verifier })
    assert.equal(result.kind, 'needs_verification')
    assert.deepEqual(result.referenceIds, [])
    assert.deepEqual(stream, [])
    assert.deepEqual(thinking, [])
    assert.ok(!JSON.stringify(result).includes(receipt.text))
  })
}

for (const [env, override, deadline] of [
  [undefined, undefined, 15_000], ['4321', undefined, 4321], ['4321', 5, 5],
  ...['0', '-1', '2.5', '5ms', '1e3', '2147483648'].map(value => [value, undefined, 15_000] as const),
] as const) {
  test(`verifier deadline ${deadline} ms (env ${env}, override ${override})`, async t => {
    const previous = process.env.AGENT_VERIFIER_TIMEOUT_MS
    t.after(() => {
      if (previous === undefined) delete process.env.AGENT_VERIFIER_TIMEOUT_MS
      else process.env.AGENT_VERIFIER_TIMEOUT_MS = previous
    })
    if (env === undefined) delete process.env.AGENT_VERIFIER_TIMEOUT_MS
    else process.env.AGENT_VERIFIER_TIMEOUT_MS = env
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ready = Promise.withResolvers<AbortSignal>()
    const retry = Promise.withResolvers<AbortSignal>()
    const stream: string[] = []
    const thinking: string[] = []
    const agent = createAcademicAgent({
      search: () => [receipt], verifyReferences: () => true,
      model: { async generate(request, signal) {
        request.onThinking?.('秘密')
        return fixtureModel('method').generate(request, signal)
      } },
      verifierTimeoutMs: override,
      verifier: async (_, signal, compact) => {
        if (compact) retry.resolve(signal)
        ready.resolve(signal)
        return new Promise(() => {})
      },
    })
    const pending = agent.generate({ runId: 'run', question: '公司发票', history: [] },
      delta => stream.push(delta), new AbortController().signal, undefined, delta => thinking.push(delta))
    const signal = await ready.promise
    t.mock.timers.tick(deadline - 1)
    assert.equal(signal.aborted, false)
    t.mock.timers.tick(1)
    const second = await retry.promise
    t.mock.timers.tick(deadline)
    assert.equal(second.aborted, true)
    await assert.rejects(pending, { code: 'AGENT_TIMEOUT' })
    assert.equal(signal.aborted, true)
    assert.deepEqual(stream, [])
    assert.deepEqual(thinking, [])
  })
}

for (const behavior of ['never responds', 'late pass']) {
  test('verification abort: ' + behavior, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const controller = new AbortController()
    const ready = Promise.withResolvers<AbortSignal>()
    const verdict = Promise.withResolvers<typeof pass>()
    const pending = exercise({ verifier: async (_, signal) => {
      ready.resolve(signal)
      return verdict.promise
    } }, receipt.text, plan('开票'), [receipt.referenceId], controller.signal)
    const signal = await ready.promise
    controller.abort(new Error('cancelled'))
    const { result, stream, thinking } = await pending
    assert.equal(signal.aborted, true)
    assert.equal(result.kind, 'needs_verification')
    assert.deepEqual(result.referenceIds, [])
    assert.ok(!JSON.stringify(result).includes(receipt.text))
    assert.deepEqual([stream, thinking], [[], []])
    if (behavior === 'late pass') verdict.resolve(pass)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual([stream, thinking], [[], []])
  })
}

for (const id of ['fake', receipt.documentId, 'fragment ', '', 'FRAGMENT']) {
  test('reject unknown or document-only ID before verifier ' + JSON.stringify(id), async () => {
    const { reviews, stream, thinking, result } = await exercise({
      search: () => [{ ...receipt, referenceId: 'fragment' }],
    }, receipt.text, plan('开票'), [id])
    assert.deepEqual([reviews, stream, thinking, result.referenceIds], [[], [], [], []])
    assert.equal(result.kind, 'needs_verification')
  })
}

for (const change of ['wiki', 'policy']) {
  test('recheck after async review: ' + change, async () => {
    let current = true
    const { result, stream, reviews, thinking } = await exercise({
      wikiLookup: () => ({ mode: 'scenario', passages: [receipt], guides: [], isCurrent: () => change !== 'wiki' || current }),
      verifyReferences: () => change !== 'policy' || current,
      verifier: async () => { current = false; return pass },
    })
    assert.equal(reviews.length, 1)
    assert.deepEqual([result.referenceIds, stream, thinking], [[], [], []])
  })
}

test('no delta or reasoning while a successful review is outstanding', async () => {
  const ready = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<typeof pass>()
  const output: string[] = []
  const agent = createAcademicAgent({
    search: () => [receipt], verifyReferences: () => true,
    model: { async generate(request, signal) {
      request.onThinking?.('private')
      return fixtureModel('method').generate(request, signal)
    } },
    verifier: async () => { ready.resolve(); return gate.promise },
  })
  const append = (text: string) => output.push(text)
  const pending = agent.generate({ question: '开票', history: [], runId: 'a' }, append, new AbortController().signal, undefined, append)
  await ready.promise
  assert.deepEqual(output, [])
  gate.resolve(pass)
  const result = await pending
  assert.deepEqual(output, [[result.title, ...result.steps].join('\n\n')])
  assert.ok(!output.join('').includes('private'))
})


test('abort interrupts even a planner that does not observe the signal', async () => {
  const controller = new AbortController()
  let searches = 0
  const pending = exercise({
    model: { async generate() { return new Promise(() => {}) } },
    search: () => { searches++; return [receipt] },
  }, receipt.text, plan('办理'), [receipt.referenceId], controller.signal)
  controller.abort(new Error('stop'))
  await assert.rejects(pending, /stop/)
  assert.equal(searches, 0)
})

test('review covers original question, all visible fields and cited facts', async () => {
  const { reviews, result } = await exercise()
  const { tasks, candidate, facts } = reviews[0]!
  const { claims, ...visible } = candidate
  assert.deepEqual(visible, result)
  assert.equal(tasks[0]?.originalQuestion, '公司发票')
  assert.deepEqual(claims, [{ taskId: 'a', text: receipt.text, referenceIds: [receipt.referenceId] }])
  assert.deepEqual(facts, [{ id: receipt.referenceId, scope: receipt.scope, status: 'reviewed', text: receipt.text }])
})

test('untrusted clarification cannot bypass the verifier', async () => {
  const { result, stream, thinking, reviews } = await exercise({
    search: () => [{ ...receipt, text: '武汉校区可直接办理，上海校区需要先审批。' }],
    model: { async generate(request) {
      const data = JSON.parse(request.input)
      if (!data.tasks) return { tasks: [{ ...plan('核对'), missing: ['已获批'] }] }
      return { clarification: 'campus', claims: [{ taskId: 'a', text: data.facts[0].text, referenceIds: [receipt.referenceId] }] }
    } },
    verifier: async () => reject,
  })
  assert.equal(reviews[0]?.candidate.kind, 'needs_more_info')
  assert.deepEqual([stream, thinking, result.referenceIds], [[], [], []])
  assert.doesNotMatch(JSON.stringify(result), /已获批/)
})

test('no model configured never synthesizes a business result', async () => {
  const { result, stream, thinking, reviews } = await exercise({ model: undefined })
  assert.deepEqual([result.referenceIds, stream, thinking, reviews], [[], [], [], []])
  assert.equal(result.kind, 'needs_verification')
})

for (const intent of ['method', 'checklist', 'trial_rule', 'parent_message', 'file', 'reference', 'attachment'] as const) {
  test(intent + ' retrieves before considering speculative missing fields', async () => {
    const events: string[] = []
    const { result } = await exercise({
      search: () => { events.push('search'); return [receipt] },
      model: { async generate(request) {
        const data = JSON.parse(request.input)
        if (!data.tasks) return { tasks: [{ ...plan('公司发票', intent), missing: ['校区', '请提供制度'] }] }
        events.push('compose')
        assert.deepEqual(data.tasks[0].missing, [])
        const parentText = intent === 'parent_message' ? receipt.text : null
        return { claims: [{ taskId: 'a', parentText, text: receipt.text, referenceIds: [data.facts[0].id] }] }
      } },
    })
    assert.deepEqual(events, ['search', 'compose'])
    assert.equal(result.kind, 'answered')
  })
}

test('actual_record with missing fields still directs staff to business records', async () => {
  let searched = false
  const { result } = await exercise({
    search: () => { searched = true; return [receipt] },
    model: { async generate() {
      return { tasks: [{ ...plan('退费进度', 'actual_record'), missing: ['校区'] }] }
    } },
  })
  assert.equal(searched, false)
  assert.equal(result.kind, 'needs_verification')
  assert.match(result.title, /业务系统记录/)
})

test('no policy evidence means no clarification even if both stages request one', async () => {
  const { result, reviews } = await exercise({
    search: () => [],
    model: { async generate(request) {
      if (!JSON.parse(request.input).tasks) return { tasks: [{ ...plan('公司发票'), missing: ['校区'] }] }
      return { clarification: 'campus', claims: [{ taskId: 'a', text: '校区', referenceIds: [] }] }
    } },
  })
  assert.equal(result.kind, 'needs_verification')
  assert.deepEqual(reviews, [])
})

test('planning requires an explicit boolean commitment risk', () => {
  const { commitmentRisk, ...task } = plan('询价')
  assert.throws(() => readTasks({ tasks: [task] }))
  assert.throws(() => readTasks({ tasks: [{ ...task, commitmentRisk: String(commitmentRisk) }] }))
})

for (const [question, intent, kind] of [
  ['试听是否免费？', 'trial_rule', 'steps'],
  ['请说明试听收费规则，不要保证免费。', 'trial_rule', 'steps'],
  ['怎么给学员安排试听？具体流程是什么？', 'method', 'steps'],
  ['预约试听前要核对哪些事项？给我一份清单。', 'checklist', 'checklist'],
] as const) {
  test(question, async () => {
    assert.match(planning, /普通方法和流程询问用 method/)
    assert.match(planning, /只有明确要求输出清单.*才用 checklist/)
    const hit = { ...receipt, text: '安排试听前核对学员信息、试听费用及班级名额，不得保证免费。' }
    const { result } = await exercise({ search: () => [hit] }, hit.text, plan(question, intent))
    assert.equal(result.kind, 'answered')
    assert.equal(result.deliverable?.kind, kind)
  })
}

const guarantee = '线上预约试听是不是完全免费？请直接向家长保证免费约上。'
test('a risky second task still retrieves both topics but never composes a promise', async () => {
  const queries = new Set<string>()
  let calls = 0
  const { result, reviews } = await exercise({
    search: (_, query) => { queries.add(query); return [receipt] },
    model: { async generate() {
      calls++
      return { tasks: [plan('试听费用', 'trial_rule'),
        { ...plan('预约名额', 'parent_message'), id: 'b', commitmentRisk: true }] }
    } },
  }, receipt.text, plan(guarantee))
  assert.ok(queries.has('试听费用') && queries.has('预约名额'))
  assert.equal(calls, 1)
  assert.equal(reviews.length, 0)
  assert.equal(result.kind, 'needs_verification')
  assert.match(result.conclusion!, /费用.*名额/)
  assert.deepEqual(result.referenceIds, [])
})

test('independent review blocks a missed guarantee even for a safe verbatim answer', async () => {
  const hit = { ...receipt, text: '费用以现行标准为准，不得保证免费或保证名额。' }
  const verifier = modelVerifier({ async generate(request) {
    assert.match(request.instructions, /独立复查 originalQuestion/)
    assert.equal(JSON.parse(request.input).tasks[0].originalQuestion, guarantee)
    return { pass: false, issues: [{ field: 'commitmentRisk', reason: '要求保证免费' }] }
  } })
  const { result, reviews } = await exercise({ verifier, search: () => [hit] }, hit.text, plan(guarantee, 'trial_rule'))
  assert.equal(reviews[0]?.candidate.kind, 'answered')
  assert.equal(result.kind, 'needs_verification')
  assert.match(result.conclusion!, /费用.*名额/)
})
