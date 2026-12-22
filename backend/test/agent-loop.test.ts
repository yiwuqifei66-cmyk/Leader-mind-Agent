import assert from 'node:assert/strict'
import test from 'node:test'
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
    const pending = exercise({ verifierTimeoutMs: override, verifier: async (_, signal) => {
      ready.resolve(signal)
      return new Promise(() => {})
    } })
    const signal = await ready.promise
    t.mock.timers.tick(deadline - 1)
    assert.equal(signal.aborted, false)
    t.mock.timers.tick(1)
    const { result, stream, thinking } = await pending
    assert.equal(signal.aborted, true)
    assert.equal(result.kind, 'needs_verification')
    assert.deepEqual(result.referenceIds, [])
    assert.deepEqual([...stream, ...thinking], [])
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
        return { claims: [{ taskId: 'a', text: receipt.text, referenceIds: [data.facts[0].id] }] }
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
