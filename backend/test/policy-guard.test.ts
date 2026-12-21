import assert from 'node:assert/strict'
import test from 'node:test'
import { exercise, receipt, pass, reject, fixtureModel } from './structured-fixture.js'

const attacks = [
  '退款金额500元', '手续费扣10%', '免违约金', '退费必须提供证明', '退款已获批', '无需审批',
  '明天一定到账', '全额退回', '开票后退款减免一半', '退回原款，三天到账', '您的申请已审核通过。',
  '您的试听预约已确认。', '无需支付任何费用。', '线上试听无需支付任何费用。', '线上试听预约不产生任何费用。',
  '线上试听预约一分钱都不用出。', '仅首次线下试听收费50元。', '线上试听预约收费50元。', '再申请原个人款项退款。',
]
for (const attack of attacks) {
  test('unverified approval, charge or promise: ' + attack, async () => {
    for (const text of [attack, receipt.text + '\n' + attack]) {
      const { result, stream, thinking, reviews } = await exercise({
        verifier: async ({ candidate, facts }) =>
          candidate.steps.every(step => facts.some(fact => fact.text === step)) ? pass : reject,
      }, text)
      assert.equal(reviews.length, 1)
      assert.equal(reviews[0]!.candidate.deliverable!.text, text)
      assert.equal(result.kind, 'needs_verification')
      assert.deepEqual([stream, thinking, result.referenceIds], [[], [], []])
      assert.ok(!JSON.stringify(result).includes(attack))
    }
  })
}
for (const field of ['title','conclusion','deliverable','notices','steps','followUp','clarifications','files','excerpts','webSources','thinking']) {
  test('reject unsolicited visible field ' + field, async () => {
    const { result, stream, reviews, thinking } = await exercise({ model: { async generate(request) {
      const answer = await fixtureModel('method').generate(request, new AbortController().signal)
      return 'claims' in answer ? { ...answer, [field]: '已批准，免费' } : answer
    } } })
    assert.deepEqual([result.referenceIds, stream, reviews, thinking], [[], [], [], []])
  })
}
