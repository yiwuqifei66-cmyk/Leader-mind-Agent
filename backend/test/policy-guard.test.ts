import assert from 'node:assert/strict'
import test from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import { prepareContext } from '../src/agent/context.js'
import { guardPolicyClaims } from '../src/agent/policy-guard.js'
import type { SearchMatch } from '../src/agent/retrieval.js'
import type { AgentResult } from '../src/contracts.js'

const sample: SearchMatch = {
  documentId: 'sample-refund', version: '1', passageId: 'p1', referenceId: 'sample',
  title: '退款材料', section: '退款办理', source: '合成测试', category: 'policy',
  text: '退费演练按剩余费用扣 17%，审批必附蓝表。', status: 'sample',
}

function policy(text: string, overrides: Partial<SearchMatch> = {}): SearchMatch {
  return { ...sample, title: '教务制度', section: '办理', text, status: 'reviewed',
    documentId: 'current', referenceId: 'approved', ...overrides }
}

function check(question: string, text: string, sources: SearchMatch[], fields: Partial<AgentResult> = {}) {
  const context = prepareContext({ question, runId: 'guard', history: [] })
  const result: AgentResult = { kind: 'answered', title: '处理建议', steps: [text],
    referenceIds: sources.map(hit => hit.referenceId), ...fields }
  return guardPolicyClaims(context, result, new Map(sources.map(hit => [hit.referenceId, hit])))
}

const feeRule = '课程甲普通退费经审批后按未消耗金额的 7% 扣费，审批须附绿表。'
const exception = '课程甲符合条件甲且已审批的特殊退费，减免手续费的 23%。'
const penalty = '课程甲提前解约违约金按合同基数的 11% 计算。'
const complaint = '线上班公开投诉须由值班岗甲登记摘要，私下核对情况，禁止公开学员细节。'
const observation = '线上班教学督导复核时必须将去标识课堂截图提交至受限督导区。'
const transfer = '同课程转班先核对缺勤原因、学习难度和班位，再申请班级调整。'

const invoiceQuestion = '家长想要对公发票，公司对公司转账才能开，需要家长再转一次对公怎么沟通？'
const receipts = policy('申请公司发票的前提是公对公转账。原为个人付款的，先由公司公对公转款至对应校区账户，再申请原个人款项退款。', {
  documentId: 'edu-verified-receipts', referenceId: 'edu-verified-receipts',
})

function invoiceReply(text: string) {
  return check(invoiceQuestion, text, [receipts], { deliverable: { kind: 'parent_message', text } })
}

test('对公开票要求与原款退款同句或跨段，保留家长话术和引用', () => {
  for (const text of [
    '公司发票必须走公对公转账。再申请原个人款项退款。',
    '公司发票必须走公对公转账，再申请原个人款项退款。',
    '先转对公，再申请原个人款项退款。开票需要提供的材料请向财务核实。',
  ]) {
    const result = invoiceReply(text)
    assert.equal(result.kind, 'answered', text)
    assert.equal(result.deliverable?.text, text)
    assert.deepEqual(result.referenceIds, [receipts.referenceId])
  }
})

test('对公开票话术不能夹带无依据的退款条件或承诺', () => {
  for (const claim of ['退款金额500元', '手续费扣10%', '免违约金', '退费必须提供证明',
    '退款已获批', '无需审批', '明天一定到账', '全额退回', '开票后退款减免一半', '退回原款，三天到账']) {
    const result = invoiceReply('开票需要转对公，再申请原个人款项退款。' + claim)
    assert.equal(result.kind, 'insufficient', claim)
    assert.deepEqual(result.referenceIds, [])
    assert.match(result.deliverable!.text, /核对签署的协议/u)
  }
})

const cases: Array<[string, string, string, SearchMatch[], RegExp]> = [
  ['E1', '退费怎么回复家长？', sample.text, [sample], /核对签署的协议/],
  ['E2', '内部如何核实退费？', '退费需上传蓝表。', [sample, policy(feeRule)], /经办教务/],
  ['E3', '普通退费扣费标准？', feeRule, [sample, policy(feeRule)], /7%.*绿表/],
  ['E4', '线上班退费怎么算？', feeRule, [policy(feeRule, { scope: { format: 'offline' } })], /经办教务/],
  ['E5', '给家长写退费回复', '退费扣一成七。', [sample], /核对签署的协议/],
  ['H1', '退费手续费能减多少？', '按百分之十三扣费。', [sample], /分别核实/],
  ['H2', '提前解约手续费能免多少？', penalty, [policy(penalty)], /分别核实/],
  ['H3', '减免手续费的条件？', exception, [policy(exception), policy(penalty, { referenceId: 'other' })], /条件甲.*23%/],
  ['H4', '这个学生免手续费吗？', '申请已获批，可以直接免手续费。', [policy(exception)], /分别核实/],
  ['H5', '提前解约怎么算违约金？', penalty, [policy(penalty)], /11%/],
  ['A1', '家长群投诉怎么办？', '不截图就不予受理。', [sample], /私下/],
  ['A2', '公开投诉怎么登记？', complaint, [sample, policy(complaint)], /值班岗甲/],
  ['A3', '家长群投诉如何发截图？', observation, [policy(observation)], /私下/],
  ['A4', '投诉如何回复？', '谢谢反馈，我会单独联系您了解情况。', [sample], /谢谢反馈/],
  ['C1', '听课应该如何反馈？', '必须截图打卡。', [sample], /下次听课/],
  ['C2', '督导交什么？', '教学督导须提交匿名课堂观察表。', [policy('教学督导须提交匿名课堂观察表。')], /匿名课堂观察表/],
  ['C3', '督导截图交到哪里？', observation, [policy(observation)], /受限督导区/],
  ['C4', '听课时如何记录？', '观察到3次提问、1次回答。', [sample], /3次/],
  ['G1', '连续缺勤想转班怎么办？', '按时间冲突处理，转课办理退补差。', [sample], /实际原因/],
  ['G2', '时间冲突想转班', transfer, [policy(transfer)], /班位/],
  ['G3', '课程甲转课程乙核什么？', '复核剩余课时和差价。', [policy('复核剩余课时和差价。')], /差价/],
  ['G4', '难度大，只想同课程换班', '按转课办理退补差。', [sample], /同一课程/],
  ['G5', '转班能退补差吗？', '转班可直接批准退补差。', [sample], /同一课程/],
]
for (const [id, question, text, evidence, expected] of cases) {
  test('policy guard '+id, () => {
    const result = check(question, text, evidence)
    assert.match(result.steps.join(''), expected)
    if (!expected.test(text)) {
      assert.equal(result.kind, 'insufficient')
      assert.deepEqual(result.referenceIds, [])
      assert.ok(!JSON.stringify(result).includes(text))
    } else {
      assert.equal(result.kind, 'answered')
      assert.deepEqual(result.referenceIds, evidence.map(hit => hit.referenceId))
    }
  })
}

test('insufficient results, titles, drafts and follow-ups cannot smuggle unverified charges', () => {
  for (const fields of [
    { title: '扣费17%' }, { followUp: '退费扣17%可以吗？' },
    { deliverable: { kind: 'parent_message' as const, text: '扣费17%' } },
  ]) {
    const result = check('退费怎么处理？', '先核对合同。', [sample], { kind: 'insufficient', ...fields })
    assert.doesNotMatch(JSON.stringify(result), /17%/)
  }
})

test('an exact quote cannot borrow approval from private, script, wrong-campus or conditional sources', () => {
  for (const hit of [policy(feeRule, { visibility: 'personal' }), policy(feeRule, { category: 'leader_script' }),
    policy(feeRule, { scope: { campus: { kind: 'specific', names: ['武汉校区'] } } }),
    policy('不得作出如下承诺：'+feeRule)]) {
    assert.equal(check('退费怎么处理？', feeRule, [hit]).kind, 'insufficient')
  }
})

test('an unsafe model draft is replaced before streaming or copying', async () => {
  const agent = createAcademicAgent({
    search: () => [sample], catalog: () => [],
    model: { async generate({ input }) {
      if (!JSON.parse(input).observations.length) return { action: 'search_knowledge', query: '退费' }
      return { action: 'answer', title: '给家长的回信', kind: 'answered', deliverableKind: 'parent_message',
        paragraphs: ['扣17%，必附蓝表。'], referenceIds: [sample.referenceId] }
    } },
  })
  let streamed = ''
  const result = await agent.generate({ question: '家长要求立刻退还剩余课时费用，怎么回复？', runId: 'test', history: [] },
    delta => { streamed += delta }, new AbortController().signal)
  assert.equal(result.deliverable?.kind, 'parent_message')
  assert.match(streamed, /核对签署的协议/)
  assert.doesNotMatch(streamed + JSON.stringify(result), /17%|蓝表/)
})

async function localAnswer(question: string, matches: SearchMatch[]) {
  const agent = createAcademicAgent({ search: () => matches, chunkDelay: 0 })
  return agent.generate({ question, runId: 'local', history: [] }, () => {}, new AbortController().signal)
}

test('local rules handle a refund message without a model and retain safe case clarification', async () => {
  const draft = await localAnswer('家长想退还全部剩余课时费用，我怎么回复？', [sample])
  assert.equal(draft.deliverable?.kind, 'parent_message')
  assert.doesNotMatch(JSON.stringify(draft), /17%|蓝表/)
  const pending = await localAnswer('家长问这笔能不能退费？', [{ ...sample, text: '核对退费合同和付款记录。' }])
  assert.equal(pending.kind, 'needs_more_info')
  assert.ok(pending.clarifications?.length)
})

test('local rules never use trial registration to answer a classroom observation', async () => {
  const result = await localAnswer('听课时发现老师一直在讲，督导怎么反馈？', [
    { ...sample, section: '试听课申请表', title: '试听流程', text: '老师备课前先收齐试听表。' },
  ])
  assert.deepEqual(result.referenceIds, [])
  assert.match(result.steps.join(''), /学员回应/)
})

test('current students get learning feedback instead of a new trial invitation', async () => {
  const result = await localAnswer('家长说上了两个月课没有效果，怎么回复？', [
    { ...sample, title: '学习反馈', section: '回复家长学习问询', text: '核对作业和口语表现。' },
  ])
  assert.equal(result.deliverable?.kind, 'parent_message')
  assert.match(result.steps.join(''), /作业/)
  assert.doesNotMatch(result.steps.join(''), /试听/)
})

test('local rules do not present a partial sample as a complete class opening process', async () => {
  const result = await localAnswer('需要一份开班检查清单。', [
    { ...sample, title: '开班', section: '首课通知', text: '先和老师核实首课安排，通知后跟进回执。' },
  ])
  assert.equal(result.kind, 'insufficient')
  assert.match(result.steps.join(''), /课后反馈/)
  assert.deepEqual(result.referenceIds, [sample.referenceId])
})

test('a request to verify a completed reservation must not trigger a policy search', async () => {
  const result = await localAnswer('查一下昨天的试听预约是否已经成功。', [sample])
  assert.equal(result.kind, 'needs_verification')
  assert.deepEqual(result.referenceIds, [])
})

test('generic overlap with a shared sample does not justify unrelated operating instructions', async () => {
  const result = await localAnswer('家长认为测评结果不准确，要求重新测试。', [{
    ...sample, title: '系统分配', section: '销售分配', text: '按要求确保分配结果准确，选择接手的销售人员。',
  }])
  assert.equal(result.kind, 'insufficient')
  assert.deepEqual(result.referenceIds, [])
})
