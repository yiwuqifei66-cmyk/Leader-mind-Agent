import assert from 'node:assert/strict'
import test from 'node:test'
import { exercise, receipt as evidence, pass, reject } from './structured-fixture.js'
const flow = '公司发票必须走公对公转账，先由公司转款，再申请原个人款项退款。'
test('R2-01 seven supported invoice forms preserve the receipt citation', async () => {
  const denied = await exercise({ verifier: async () => reject }, '再申请原个人款项退款。')
  assert.equal(denied.result.kind, 'needs_verification')
  assert.deepEqual([denied.stream, denied.thinking, denied.result.referenceIds], [[], [], []])
  for (const text of [flow, '公司发票必须走公对公转账。再申请原个人款项退款。',
    '公司发票必须走公对公转账，再申请原个人款项退款。', '申请公司发票的前提是公对公转账。',
    '先转对公，再申请原个人款项退款。开票需要提供的材料请向财务核实。',
    '开票需要转对公，再申请原个人款项退款。', evidence.text]) {
    const { result, stream, thinking, reviews } = await exercise({ verifier: async ({ facts, candidate }) =>
      facts.length === 1 && facts[0]?.text === evidence.text && facts[0]?.id === evidence.referenceId
        && candidate.deliverable?.text === text ? pass : reject }, text)
    assert.equal(reviews.length, 1)
    assert.deepEqual(thinking, [])
    assert.deepEqual(stream, [[result.title, text].join('\n\n')])
    assert.equal(result.kind, 'answered', text)
    assert.deepEqual(result.referenceIds, [evidence.referenceId])
    assert.equal(result.deliverable?.text, text)
  }
})
