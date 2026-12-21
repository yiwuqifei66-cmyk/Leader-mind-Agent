import { words, ordered, any, phrases, type Matcher } from './terms.js'
import { isTrialPreparationRequest } from './checklist.js'
import type { AgentContext } from './context.js'
import type { DisplayEvidence } from './evidence.js'
import type { SearchMatch } from './retrieval.js'

const guides = {
  trialPreparation: {
    query: '预约试听 核实校区 线上线下 学员可用时段 场次',
    section: any(ordered('预约试听', ['核实', '核对', '准备']), ordered('试听前', ['核实', '核对', '准备'])),
    text: ordered('校区', ['时段', '场次']),
    title: '预约试听前的核对清单',
  },
  reviewRelation: {
    query: '咨询审核 公开课审核 学习意愿 顾虑 邀请 场次 预约',
    section: any(ordered('公开课审核', '咨询审核'), ordered('咨询审核', '公开课审核')),
    text: ordered('学习意愿', '顾虑', '邀请', '场次'),
    title: '咨询审核与公开课审核的关注重点',
  },
  enrollmentCheck: {
    query: '发报名方式前 确认报名信息 课程 课时 上课时间 费用',
    section: any(words('确认报名信息'), ordered('报名', ['确认', '核对'])),
    text: ordered('课时', '费用'),
    title: '发报名方式前先核对',
  },
  paymentCheck: {
    query: '凭证 报名 排课 核对支付记录 报名状态',
    section: ordered(['凭证', '支付', '付款', '报名'], ['报名', '排课']),
    text: ordered(['支付', '付款', '缴费'], '记录', '报名状态', '排课'),
    title: '分别核对支付、报名和排课',
  },
  learningProgress: {
    query: '回复家长学习问询 核实作业 口语表现 课堂反馈',
    section: words('回复家长学习问询', '家长问询与学生关怀', '学习表现反馈'),
    text: ordered('作业', ['练习', '表现', '口语']),
    title: '给家长的学习反馈草稿',
  },
  classOutcome: {
    query: '不确定课堂效果 评估适配 观察表现 最希望看到什么变化 试听后反馈',
    section: any(words('课堂效果', '评估适配'), ordered(['质疑', '担心', '不确定'], ['效果', '成效'])),
    text: words('观察', '表现', '反馈'),
    title: '给家长的回复草稿',
  },
  reschedule: {
    query: '试听时间冲突 改约 可用时间 核实备选场次',
    section: any(ordered('试听', ['改约', '时间冲突', '改期']), ordered('改约', '试听')),
    text: ordered(phrases('核', ['实', '对']), ['备选', '场次', '时段', '安排']),
    title: '试听改约怎么处理',
  },
  cancel: {
    query: '试听改期或取消 明确取消 回复 预约记录',
    section: any(ordered('试听', ['取消', '退订']), ordered('取消', '试听')),
    text: words('明确取消', '这次不参加'),
    title: '取消试听怎么处理',
  },
  refundScreenshot: {
    query: '退款核查截图要素 时间范围 合格截图样例 退费材料预检',
    section: any(words('退费材料预检'), ordered('退款核查', '截图')),
    text: words('截图', '样例'),
    title: '退费截图预检',
  },
  personalInvoice: {
    query: '个人发票 发票申请材料 身份证号 邮箱 付款截图',
    section: any(words('发票申请材料'), ordered('开票', '材料')),
    text: words('个人发票'),
    title: '个人发票要准备的材料',
  },
  companyInvoice: {
    query: '公司发票 发票申请材料 公对公转账 公司税号 邮箱',
    section: any(words('发票申请材料'), ordered('开票', '材料')),
    text: words('公司发票', '单位发票'),
    title: '公司发票要准备的材料',
  },
  morningHandoff: {
    query: '晨读交接 漏登记 晨读报名记录 签到 带读人',
    section: ordered('晨读', ['交接', '登记']),
    text: ordered('报名记录', '签到', '带读人'),
    title: '晨读漏登记怎么核对',
  },
  independentTraining: {
    query: '独立开展咨询审核的条件 先参加带教 完整模拟演练',
    section: any(ordered('独立', ['咨询审核', '审核'], ['条件', '准备']), ordered('带教', '独立')),
    text: ordered('带教', '模拟演练'),
    title: '新人独立做咨询审核前的两步',
  },
} satisfies Record<string, { query: string; section: Matcher; text: Matcher; title: string }>

export type BusinessEvidenceTask = keyof typeof guides
export type BusinessEvidenceGuide = typeof guides[BusinessEvidenceTask] & { task: BusinessEvidenceTask }

export function businessEvidenceGuide(context: AgentContext): BusinessEvidenceGuide | undefined {
  const { topicQuestion: question, intent, scene, appointmentChange } = context
  if (intent === 'actual_record' || intent === 'trial_rule') return undefined
  let task: BusinessEvidenceTask | undefined
  if (appointmentChange?.action === 'reschedule' || appointmentChange?.action === 'cancel') {
    task = appointmentChange.action
  } else if (scene === 'review_relation') {
    task = 'reviewRelation'
  } else if (words('家长').test(question) && any(words('效果', '成效'), ordered('学了', ['有用', '管用'])).test(question)
    && any(words(...phrases('回', ['复', '']), '话术', '直接发'), ordered('怎么', '说')).test(question)) {
    const enrolled = any(words('已经上课', '开课后', '在读'), ordered('上了', '课'), ordered('学了', ['周', '天', '月', '节'])).test(question)
    task = enrolled ? 'learningProgress' : 'classOutcome'
  } else if (words('报名方式', '报名链接').test(question) && any(words('核对', '确认', '先对'), ordered('先', phrases('对', ['哪', '一', '下']))).test(question)) {
    task = 'enrollmentCheck'
  } else if (words('凭证', '支付', '付款', '缴费').test(question) && words('报名').test(question) && words('排课').test(question)
    && words('核对', '核实', '确认', '查', '哪些', '哪几').test(question)) {
    task = 'paymentCheck'
  } else if ((intent === 'method' || intent === 'trial_checklist') && scene === 'trial'
    && (isTrialPreparationRequest(question) || (any(words(...phrases(['试听', '试课'], ['预约', ''], ['之前', '前'])), ordered(['预约', '安排'], ['试听', '试课'])).test(question)
      && words('核对', '准备', '确认', '清单', '核对表').test(question)))) {
    task = 'trialPreparation'
  } else if (words('退费', '退款').test(question) && words('截图', '凭证').test(question) && words('预检', '看不清', '漏', '怎么补', '截图要求').test(question)) {
    task = 'refundScreenshot'
  } else if (words('发票', '开票').test(question) && words('材料', '准备', '需要提供').test(question)) {
    if (words('个人', '本人').test(question)) task = 'personalInvoice'
    else if (words('公司', '企业', '单位').test(question)) task = 'companyInvoice'
  } else if (scene === 'morning_reading' && words('漏', '没登记', '未登记').test(question) && words('查', '核对').test(question)) {
    task = 'morningHandoff'
  } else if ((scene === 'training' || words(...phrases('新', ['来的', '来', ''], '教务'), '新人', '带教').test(question))
    && any(ordered('独立', ['咨询', '审核']), ordered('自己', ['咨询', '审核'])).test(question)
    && words('前', '条件', '要经过', '才能').test(question)) {
    task = 'independentTraining'
  }
  return task ? { task, ...guides[task] } : undefined
}

export function matchesBusinessEvidence(guide: BusinessEvidenceGuide, passage: SearchMatch) {
  if (passage.category === 'leader_script') return false
  return guide.section.test(passage.section) && guide.text.test(passage.text)
}

function lineEvidence(passage: SearchMatch, pattern: Matcher): DisplayEvidence | undefined {
  const quote = passage.text.split('\n').map((line) => line.trim()).find((line) => pattern.test(line))
  return quote ? { referenceId: passage.referenceId, quote } : undefined
}

export function businessWorkflowEvidence(
  context: AgentContext, guide: BusinessEvidenceGuide, passage: SearchMatch,
): DisplayEvidence[] {
  if (guide.task === 'reviewRelation') {
    const item = lineEvidence(passage, ordered('学习意愿', '顾虑', '邀请', '场次'))
    if (!item) return []
    return [
      { ...item, displayText: '咨询审核：重点核对学员的学习意愿、学习目标、已有基础与主要顾虑，记清已说明的课程信息和需要补充的问题。' },
      { ...item, displayText: '公开课审核：重点核对公开课邀请、试听场次与预约安排，确认是否满足进场试听条件。' },
    ]
  }
  if (guide.task === 'enrollmentCheck') {
    const item = lineEvidence(passage, ordered('课程', '课时', '上课时间', '费用'))
    if (!item) return []
    return [
      { ...item, displayText: '确认家长选的课程。' },
      { ...item, displayText: '确认报名课时。' },
      { ...item, displayText: '确认上课时间。' },
      { ...item, displayText: '确认费用。四项都确认后，再发报名方式。' },
    ]
  }
  if (guide.task === 'paymentCheck') {
    const payment = lineEvidence(passage, ordered(['支付', '付款', '缴费'], '记录'))
    const enrollment = lineEvidence(passage, words('报名状态'))
    const schedule = lineEvidence(passage, words('排课'))
    if (!payment || !enrollment || !schedule) return []
    return [
      { ...payment, displayText: '核对系统支付记录，看是否与家长提供的凭证一致。' },
      { ...enrollment, displayText: '查看报名记录，确认报名状态。' },
      { ...schedule, displayText: '单独核对排课记录，排课时间需单独确认，确认是否已排课及上课时间。' },
    ]
  }
  if (guide.task === 'learningProgress') {
    const evidence = lineEvidence(passage, ordered('作业', ['练习', '表现', '口语']))
    if (!evidence) return []
    return [
      { ...evidence, displayText: '能理解您想知道孩子这段时间学得怎么样。您最近在哪些情况下最担心孩子的表现？' },
      { ...evidence, displayText: '我先和老师核对最近的课堂练习和作业，找出孩子能独立完成的部分和还需要帮助的地方，核对后再和您沟通下一步怎么练。' },
    ]
  }
  if (guide.task === 'classOutcome') {
    const question = lineEvidence(passage, ordered(phrases('顾问示例', ['：', ':']), ['什么变化', '更愿意表达']))
    const observation = lineEvidence(passage, ordered(phrases('顾问示例', ['：', ':']), ['试听后', '重点观察']))
    if (!question || !observation) return []
    return [
      { ...question, displayText: '您最希望先看到什么变化？是更愿意开口，还是能把一段内容说完整？' },
      { ...observation, displayText: '如果您愿意，我先看试听时间，请老师试听时重点看这一点，结束后把孩子的表现反馈给您。' },
    ]
  }
  if (guide.task === 'reschedule') {
    const step = lineEvidence(passage, ordered(['改约', '换时段', '时间有冲突'], ['备选', '更新', '记录']))
    if (!step) return []
    const time = context.appointmentChange?.requestedTime
    return time ? [{ ...step, displayText: `把${time}作为备选，先核实该时段是否有合适场次。和家长确认后再更新预约记录。` }] : [step]
  }
  if (guide.task === 'cancel') {
    const step = lineEvidence(passage, words('若明确取消', '这次不参加'))
    if (!step) return []
    return [
      { ...step, displayText: '回复家长「收到，我先记下这次不参加。以后您想再约，发我方便的时间就好。」' },
      { ...step, displayText: '对照试听预约记录找到对应场次，更新为取消。' },
    ]
  }
  if (guide.task === 'morningHandoff') {
    const step = lineEvidence(passage, ordered('报名记录', '签到', '带读人'))
    if (!step) return []
    return [
      { ...step, displayText: '核对晨读报名记录。' },
      { ...step, displayText: '核对当天的签到记录。' },
      { ...step, displayText: '核对当次带读人。任何一项缺失或对不上，就找对应经办岗位补证。' },
    ]
  }
  if (guide.task === 'independentTraining') {
    const step = lineEvidence(passage, ordered('带教', '模拟演练', '通过'))
    if (!step) return []
    return [
      { ...step, displayText: '先参加教务带教。' },
      { ...step, displayText: '完成并通过一次完整的模拟演练，通过后再独立开展咨询审核。' },
    ]
  }
  return []
}
