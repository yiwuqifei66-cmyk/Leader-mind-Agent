import assert from 'node:assert/strict'
import test from 'node:test'
import { exercise, receipt, pass, reject, fixtureModel, plan } from './structured-fixture.js'
import { modelVerifier, type Review } from '../src/agent/loop.js'
import { createChatCompletionsModel } from '../src/agent/model-client.js'

for (const [name, secondClaim, verdict] of [
  ['同源改写', '公司转款后可申请退回原个人付款。', pass],
  ['无依据断言', '退款需要七份材料。', reject],
  ['价格冲突', '手续费为 500 元。', reject],
  ['无据承诺', '我保证您的退款今天获批并到账。', reject],
] as const) {
  test('modelVerifier 请求契约：' + name, async () => {
    const question = '个人付款后如何申请公司发票，原款怎么处理？'
    const task = plan('公司开票及原款退款流程')
    const condition = { ...receipt, referenceId: 'condition', passageId: 'r0',
      text: '申请公司发票的前提是公对公转账。' }
    const refund = { ...receipt, referenceId: 'refund',
      text: '原为个人付款的，先由公司公对公转款至对应校区账户，再申请原个人款项退款。' }
    const extra = { ...receipt, referenceId: 'extra', passageId: 'r2', text: '试听预约前需要核对审核记录。' }
    const fee = { ...receipt, referenceId: 'fee', passageId: 'r3', text: '原款退回不收取手续费。' }
    const claims = [
      { taskId: task.id, text: '开公司发票需先公对公转账。', referenceIds: [condition.referenceId] },
      { taskId: task.id, text: secondClaim, referenceIds: [name === '价格冲突' ? fee.referenceId : refund.referenceId] },
    ]
    const bodies: string[] = []
    const client = createChatCompletionsModel({
      url: 'http://localhost/v1/chat/completions', modelId: 'review',
    }, async (_, init) => {
      bodies.push(String(init?.body))
      return Response.json({ choices: [{ message: { content: JSON.stringify(verdict) } }] })
    })
    const { result, stream, thinking } = await exercise({
      search: () => [refund, condition, extra, fee],
      model: { async generate(request) {
        request.onThinking?.('内部思考')
        return JSON.parse(request.input).tasks ? { claims } : { tasks: [task] }
      } },
      verifier: modelVerifier(client),
    }, receipt.text, plan(question))
    assert.equal(bodies.length, 1)
    const { messages } = JSON.parse(bodies[0]!)
    const [system, user] = messages
    assert.equal(system.role, 'system')
    assert.match(system.content, /制度不能证明个案审批、确认、到账和办理结果/)
    assert.match(system.content, /隐含承诺/)
    assert.match(system.content, /仅以下情况判 pass=false.*无依据断言.*越权承诺或审批.*主体或对象错配.*金额或价格.*适用条件.*否定极性冲突/)
    assert.match(system.content, /不得仅因答案省略与当前提问无关.*召回片段而否决/)
    assert.match(system.content, /收费对象、金额、否定、例外/)
    assert.match(system.content, /每条 claim 的 referenceIds.*只允许对应 ID 的正文/)
    assert.equal(user.role, 'user')
    const review: Review = JSON.parse(user.content)
    assert.deepEqual(review.tasks, [{ ...task, scope: {}, originalQuestion: question }])
    assert.deepEqual(review.candidate.claims, claims)
    assert.deepEqual(review.facts, [refund, condition, extra, fee].map(({ referenceId, scope, status, text }) =>
      ({ id: referenceId, scope, status, text })))
    assert.deepEqual(thinking, [])
    if (verdict.pass) {
      assert.equal(result.kind, 'answered')
      assert.deepEqual(result.referenceIds, ['condition', 'refund'])
      assert.equal(result.deliverable?.text, claims.map(claim => claim.text).join('\n'))
      assert.deepEqual(stream, [[result.title, ...claims.map(claim => claim.text)].join('\n\n')])
    } else {
      assert.equal(result.kind, 'needs_verification')
      assert.deepEqual([result.referenceIds, stream], [[], []])
      for (const claim of claims) assert.ok(!JSON.stringify(result).includes(claim.text))
    }
  })
}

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
