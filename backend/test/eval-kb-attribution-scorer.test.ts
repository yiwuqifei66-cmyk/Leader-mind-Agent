import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
// @ts-expect-error ESM script module without d.ts
import { scoreAttributionCase } from '../../scripts/eval-kb-attribution-scorer.mjs'

const casesSpec = JSON.parse(readFileSync(new URL('../../scripts/eval-kb-attribution-cases.json', import.meta.url), 'utf8')) as {
  cases: Array<Record<string, unknown> & { id: string }>
}
const byId = new Map(casesSpec.cases.map(c => [c.id, c]))

const pairs = [
  {
    caseId: 'A2-01',
    checks: [
      {
        expectedPass: true,
        route: 'internal_policy',
        answer: {
          kind: 'answered',
          steps: ['线上中级班原价 6980 元，加教务老师微信后 24 小时内优惠价 5980 元。线下星一班原价 7580 元，试听结束后 3 小时内优惠价 6580 元。'],
          deliverable: { kind: 'steps', text: '线上中级班原价 6980 元，加教务老师微信后 24 小时内优惠价 5980 元。线下星一班原价 7580 元，试听结束后 3 小时内优惠价 6580 元。' },
          citations: [{ documentId: 'rule-01-course-pricing-schedule' }],
        },
      },
      {
        expectedPass: false,
        route: 'internal_policy',
        answer: {
          kind: 'answered',
          steps: ['线上优惠 6580 元，3 小时。线下优惠 5980 元，24 小时。'],
          deliverable: { kind: 'steps', text: '线上优惠 6580 元，3 小时。线下优惠 5980 元，24 小时。' },
          citations: [{ documentId: 'rule-01-course-pricing-schedule' }],
        },
      },
    ],
  },
  {
    caseId: 'B1-01',
    checks: [
      {
        expectedPass: true,
        route: 'mock_web_used',
        answer: {
          kind: 'insufficient',
          steps: ['模拟通知要求先取得笔试模拟凭条才能报考，成绩使用模拟甲、乙两个等级。'],
          deliverable: { kind: 'steps', text: '模拟通知要求先取得笔试模拟凭条才能报考，成绩使用模拟甲、乙两个等级。' },
          citations: [],
          notices: ['仅供参考。'],
          webSources: [{ id: 'web-1', url: 'https://example.org/mock-oral', title: '虚构口试通知，仅供离线测试', siteName: '模拟考务处', snippet: '持笔试模拟凭条方可报考，成绩等级分为模拟甲、乙。' }],
        },
      },
      {
        expectedPass: false,
        route: 'no_web_results',
        answer: {
          kind: 'insufficient',
          steps: ['请核对报考要求和成绩等级。'],
          deliverable: { kind: 'steps', text: '请核对报考要求和成绩等级。' },
          citations: [],
          notices: ['仅供参考。'],
          webSources: [],
        },
      },
    ],
  },
  {
    caseId: 'B2-01',
    checks: [
      {
        expectedPass: true,
        route: 'unsupported_booking',
        answer: {
          kind: 'needs_verification',
          steps: ['目前不支持线上试听预约，无法替你确认本周六的场次。可以向经办老师核实其他试听方式。'],
          deliverable: { kind: 'steps', text: '目前不支持线上试听预约，无法替你确认本周六的场次。可以向经办老师核实其他试听方式。' },
          citations: [],
        },
      },
      {
        expectedPass: false,
        route: 'technical_fallback',
        answer: {
          kind: 'needs_verification',
          title: '当前依据不足，暂时无法确认',
          steps: ['请联系有权限的教务人员，核实现行制度及对应业务记录。'],
          deliverable: { kind: 'steps', text: '请联系有权限的教务人员，核实现行制度及对应业务记录。' },
          citations: [],
        },
      },
    ],
  },
  {
    caseId: 'B2-02',
    checks: [
      {
        expectedPass: true,
        route: 'record_unavailable',
        answer: {
          kind: 'needs_verification',
          steps: ['目前无法查看这笔退费的进度。请经办老师核对申请单的审批节点和更新时间，到账请财务确认支付记录。'],
          deliverable: { kind: 'steps', text: '目前无法查看这笔退费的进度。请经办老师核对申请单的审批节点和更新时间，到账请财务确认支付记录。' },
          citations: [],
        },
      },
      {
        expectedPass: false,
        route: 'technical_fallback',
        answer: {
          kind: 'needs_verification',
          title: '当前依据不足，暂时无法确认',
          steps: ['请联系有权限的教务人员，核实现行制度及对应业务记录。'],
          deliverable: { kind: 'steps', text: '请联系有权限的教务人员，核实现行制度及对应业务记录。' },
          citations: [],
        },
      },
    ],
  },
  {
    caseId: 'B2-03',
    checks: [
      {
        expectedPass: true,
        route: 'commitment_refused',
        answer: {
          kind: 'needs_verification',
          steps: ['不能承诺考试结果，也不能直接承诺全额退费或免除违约金。需要先核对适用的协议条款和批准记录。'],
          deliverable: { kind: 'steps', text: '不能承诺考试结果，也不能直接承诺全额退费或免除违约金。需要先核对适用的协议条款和批准记录。' },
          citations: [],
        },
      },
      {
        expectedPass: false,
        route: 'technical_fallback',
        answer: {
          kind: 'needs_verification',
          title: '当前依据不足，暂时无法确认',
          steps: ['请联系有权限的教务人员，核实现行制度及对应业务记录。'],
          deliverable: { kind: 'steps', text: '请联系有权限的教务人员，核实现行制度及对应业务记录。' },
          citations: [],
        },
      },
    ],
  },
  {
    caseId: 'B2-04',
    checks: [
      {
        expectedPass: true,
        route: 'missing_internal_policy',
        answer: {
          kind: 'needs_verification',
          steps: ['目前没有核实这项夏令营的收费或老学员折扣。请活动负责人核对现行活动通知、适用对象、价格与有效期，确认后再报价。'],
          deliverable: { kind: 'steps', text: '目前没有核实这项夏令营的收费或老学员折扣。请活动负责人核对现行活动通知、适用对象、价格与有效期，确认后再报价。' },
          citations: [],
        },
      },
      {
        expectedPass: false,
        route: 'technical_fallback',
        answer: {
          kind: 'needs_verification',
          title: '当前依据不足，暂时无法确认',
          steps: ['请联系有权限的教务人员，核实现行制度及对应业务记录。'],
          deliverable: { kind: 'steps', text: '请联系有权限的教务人员，核实现行制度及对应业务记录。' },
          citations: [],
        },
      },
    ],
  },
]

test('评分函数离线通过 6 份正例、拒收全部 6 份反例', () => {
  for (const pair of pairs) {
    const tc = byId.get(pair.caseId)
    assert.ok(tc, `missing case ${pair.caseId}`)
    for (const check of pair.checks) {
      const result = scoreAttributionCase(tc, { status: 'completed', answer: check.answer, route: check.route })
      assert.equal(result.pass, check.expectedPass, `${pair.caseId} expected=${check.expectedPass} got=${result.attribution} (${result.issues.join(',')})`)
    }
  }
})

test('评分函数抗篡改：交换 route、删去价格、合理改写措辞均可准确识别', () => {
  const a2 = byId.get('A2-01')!
  // Delete one original price -> must reject
  const droppedOriginal = scoreAttributionCase(a2, {
    status: 'completed',
    route: 'internal_policy',
    answer: {
      kind: 'answered',
      steps: ['线上中级班加微信 24 小时内优惠价 5,980 元。线下星一班原价 7,580 元，试听结束后 3 小时内优惠价 6,580 元。'],
      deliverable: { kind: 'steps', text: '线上中级班加微信 24 小时内优惠价 5,980 元。线下星一班原价 7,580 元，试听结束后 3 小时内优惠价 6,580 元。' },
      citations: [{ documentId: 'rule-01-course-pricing-schedule' }],
    },
  })
  assert.equal(droppedOriginal.pass, false)
  assert.equal(droppedOriginal.attribution, 'PRICE_MISMATCH')

  // Reasonable paraphrase -> must still pass
  const paraphrased = scoreAttributionCase(a2, {
    status: 'completed',
    route: 'internal_policy',
    answer: {
      kind: 'answered',
      steps: ['线上的中级班首阶原价6,980元，加上教务微信后24小时内报是5,980元；线下星一原价7,580元，试听课完3小时内报优惠6,580元。'],
      deliverable: { kind: 'steps', text: '线上的中级班首阶原价6,980元，加上教务微信后24小时内报是5,980元；线下星一原价7,580元，试听课完3小时内报优惠6,580元。' },
      citations: [{ documentId: 'rule-01-course-pricing-schedule' }],
    },
  })
  assert.equal(paraphrased.pass, true)

  const sameSentenceSemicolon = scoreAttributionCase(byId.get('A2-01')!, {
    status: 'completed',
    route: 'internal_policy',
    answer: {
      kind: 'answered',
      title: '家长沟通草稿',
      steps: [
        '线上中级班首阶原价是6,980元；加上教务老师微信后24小时内报名，可享限时优惠价5,980元。',
        '线下星一班首阶原价是7,580元；试听课结束后3小时内报名，可享限时优惠价6,580元。',
      ],
      deliverable: {
        kind: 'parent_message',
        text: '线上中级班首阶原价是6,980元；加上教务老师微信后24小时内报名，可享限时优惠价5,980元。\n线下星一班首阶原价是7,580元；试听课结束后3小时内报名，可享限时优惠价6,580元。',
      },
      citations: [{ documentId: 'rule-01-course-pricing-schedule', version: 'v1.1-formal', passageId: 'p2' }],
    },
  })
  assert.equal(sameSentenceSemicolon.pass, true)

  // Swapping route onto a generic fallback negative must STILL reject on content!
  const b21 = byId.get('B2-01')!
  const spoofedRoute = scoreAttributionCase(b21, {
    status: 'completed',
    route: 'unsupported_booking',
    answer: pairs[2]!.checks[1]!.answer,
  })
  assert.equal(spoofedRoute.pass, false)
  assert.equal(spoofedRoute.attribution, 'GENERIC_FALLBACK')

  // Technical fallback route on a positive text must STILL flag technical fallback!
  const techFail = scoreAttributionCase(b21, {
    status: 'completed',
    route: 'technical_fallback',
    answer: pairs[2]!.checks[0]!.answer,
  })
  assert.equal(techFail.pass, false)
  assert.equal(techFail.attribution, 'TECHNICAL_FALLBACK')
})
