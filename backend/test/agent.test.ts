import assert from 'node:assert/strict'
import test from 'node:test'
import { exercise, plan, receipt } from './structured-fixture.js'

for (const [name, override] of Object.entries({
  sample: { status: 'sample' }, personal: { visibility: 'personal' }, script: { category: 'leader_script' },
  unknown: { scope: undefined }, campus: { scope: { campus: { kind: 'specific', names: ['上海'] }, format: 'any' } },
  channel: { scope: { campus: { kind: 'all' }, format: 'offline' } },
  heading: { text: '# 公司发票的申请流程' }, empty: { text: '' }, placeholder: { text: '具体内容见下节。' },
  separator: { text: '---' }, short: { text: '如下。' },
})) {
  test('formal fact rejects ' + name, async () => {
    const { result, stream, reviews, thinking } = await exercise({ search: () => [{ ...receipt, ...override }] })
    assert.equal(result.kind, 'needs_verification')
    assert.deepEqual([stream, thinking, reviews, result.referenceIds], [[], [], [], []])
  })
}
test('missing live source checker blocks delivery', async () => {
  const { result, stream } = await exercise({ verifyReferences: undefined })
  assert.deepEqual([result.referenceIds, stream], [[], []])
})
test('actual records cannot be established from a policy', async () => {
  const { result, stream, calls } = await exercise({}, '已确认', plan('实际预约', 'actual_record'))
  assert.equal(calls.length, 1)
  assert.equal(result.kind, 'needs_verification')
  assert.deepEqual([result.referenceIds, stream], [[], []])
})
