import assert from 'node:assert/strict'
import test from 'node:test'
import { exercise, plan, receipt, pass, reject } from './structured-fixture.js'

for (const outcome of ['valid', 'partial', 'unknown', 'reject']) {
  test('combined tasks: ' + outcome, async () => {
    const tasks = [plan('开票'), { ...plan('付款'), id: 'b' }]
    const claims = tasks.map(task => ({ taskId: task.id, text: receipt.text, referenceIds: [receipt.referenceId] }))
    if (outcome === 'partial') claims.pop()
    if (outcome === 'unknown') claims[1]!.taskId = 'c'
    const { result, stream, reviews, thinking } = await exercise({
      model: { async generate(request) { return JSON.parse(request.input).tasks ? { claims } : { tasks } } },
      verifier: async () => outcome === 'reject' ? reject : pass,
    })
    assert.deepEqual(thinking, [])
    assert.equal(reviews.length, outcome === 'valid' || outcome === 'reject' ? 1 : 0)
    if (outcome === 'valid') {
      assert.equal(reviews[0]?.tasks.length, 2)
      assert.deepEqual(reviews[0]?.candidate.claims, claims)
      assert.equal(stream.length, 1)
      assert.deepEqual(result.referenceIds, [receipt.referenceId])
    } else {
      assert.equal(result.kind, 'needs_verification')
      assert.deepEqual([result.referenceIds, stream], [[], []])
    }
  })
}
