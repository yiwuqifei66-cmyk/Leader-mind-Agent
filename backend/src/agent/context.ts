import { has, words, ordered, any, phrases } from './terms.js'
import { isSocialAnswer } from '../contracts.js'
import { features } from './features.js'
import type { AgentInput, Answer, AttachmentEvidence } from '../contracts.js'
import { asksAppointmentChangeStatus, pendingAppointmentChange, readAppointmentChange, type AppointmentChange } from './appointment-change.js'
import { isTrialPreparationRequest } from './checklist.js'
import {
  checklistTopic, hasFactMemory, isDraftRequest, isUnknownReply, isVagueRequest, previousTaskTurn, shortChecklistRequest,
} from './dialogue.js'
import { isFileRequest } from './file-request.js'

type Intent = 'method' | 'trial_rule' | 'trial_checklist' | 'refund_case' | 'actual_record'
type Scene = 'trial' | 'review_relation' | 'handover' | 'morning_reading' | 'training' | 'refund' | 'schedule' | 'profile' | 'general'
export type Format = 'online' | 'offline'
type RefundStage = 'not_submitted' | 'submitted'
type Conditions = { campus?: string; format?: Format }

export interface AgentContext extends Conditions {
  action?: 'supplement' | 'correct' | 'continue' | 'switch' | 'ambiguous'
  campusScope?: 'specific' | 'all' | 'unknown'
  unverifiedUniformity?: boolean
  pending?: 'approval' | 'campus' | 'format'
  intent: Intent
  scene: Scene
  question: string
  topicQuestion: string
  continuation?: 'follow_up'
  asksWhetherCanBook: boolean
  appointmentChange?: AppointmentChange
  refundStage?: RefundStage
  cannotSupplyDetails?: boolean
  hasOrphanedConditions?: boolean
  correctedFrom?: Conditions
  primaryQuery: string
  fallbackQuery: string
}

const trial = words(...phrases('咨询', ['审核', '阶段']), '试听', '公开课', '试课', ...phrases('试', ['一', '1'], '节课'), ...phrases('先听', ['一', '1'], '节'), ...phrases('体验', ['一节课', '一节', '1节课', '1节', '一课', '1课', '课']), '课程介绍')
const review = words('咨询审核', '公开课审核', '试听审核', '两道审核', '两次审核')
const training = words('后备教务', '新人', '培养', '带教', '演练', '情景练习', '实操', '评分', '考核', ...phrases('独立', ['开展', '做', '处理']), '转正')
const correction = any(words('更正', '纠正', '说错', '其实', '应该是', '不是', '改成', '改为', '改到', '换成', '换到', '换为', '改线上', '改线下', '改远程', '实际是'),
  ordered(['改', '换'], '校区'))
const morningReading = words('晨读', '带读')
const checklistName = words(...phrases('预约前', ['的', ''], ['核对表', '检查表']))
const fallbackTerms: Record<Scene, string> = {
  trial: '公开课审核 试听名额 课程介绍 预约核对',
  review_relation: '咨询审核 公开课审核 各查什么 交接 确认岗位',
  handover: '试听交接 已说明课程 学员顾虑 待核实 负责岗位 接手',
  morning_reading: '晨读 带读 交接 到课 记录',
  training: '后备教务 新人培养 模拟演练 独立开展 咨询审核 实操口径',
  refund: '退款审核 退费材料 审批 节点 核实流程',
  schedule: '教务排班 班次确认 开班交接 课程安排',
  profile: '学员档案 学生信息 交接记录 维护方法',
  general: '',
}

function getScene(question: string): Scene {
  if (review.test(question) && words(...phrases('两', ['道', '次', '项']), '区别', '关系', '先后', '衔接', '一样', '相同', '一回事', '重复', ...phrases('各', ['查', '自', '管', '负责']), '分别', '谁确认', '先做').test(question)) {
    return 'review_relation'
  }
  if (words('退款', '退费').test(question)) return 'refund'
  if (words('排班', '分班', '编班', '开班', '调班', '入班').test(question)) return 'schedule'
  if (training.test(question)) return 'training'
  if (morningReading.test(question)) return 'morning_reading'
  if (words('交接', '移交', '接手', '转交').test(question)) return 'handover'
  if (words('学员档案', '学生档案', '学员信息', '学生信息', '学生画像', '学员画像').test(question)) return 'profile'
  if (trial.test(question) || checklistName.test(question)) return 'trial'
  return 'general'
}

function isActualRecord(question: string): boolean {
  const entity = words('学员', '学生', '孩子', '小朋友', '订单', '退款', '退费', '报名', '报了', '到课', '试听', '试课', '预约', '档案', '学籍', '课程', '签到', '出勤', '班级', '排班', '排课', '工作号', '微信', '考核')
  const ids = question.toLowerCase().split(/[^a-z0-9-]+/u)
  const identified = ids.some(id => (id.length === 11 && id.startsWith('1') && Number.isInteger(Number(id)))
    || (id.length >= 3 && has(question, '学员号', '订单号', '退款号', '报名号', '工单号', '编号', '单号')))
  const person = any(ordered(['某', '这', '那'], ['学员', '学生', '孩子', '小朋友']),
    words('同学', '老师', '小朋友', '张三', '李四', '王五', '小明', '小红'))
  const caseRecord = words(...phrases(['这', '那', '某'], ['', '一'], ['笔', '单']), '已提交', '已申请', '已受理', '已经提交', '已经申请', '已经受理')
  const method = any(words('查询方法', '查看流程', '核对流程', '核对什么', '核对哪些', '核对项', '核对字段', '核对的字段',
    '哪些材料', '哪些资料', '什么材料', '什么资料'), ordered(['怎么', '如何', '怎样', '去哪'], ['查', '核对', '确认', '处理', '办理', '判断', '核实']))
  if (method.test(question)) return false

  const outcomes = ['约上', '约好', '约到', '预约成功']
  const bookingOutcome = any(words(...phrases(outcomes, ['', '试听', '试课', '公开课', '名额', '场次'], ['', '了'], ['吗', '没有', '没', '?', '？'])), ordered(['有没有', '是否', '是不是', '已经', '已'], outcomes))
  const scheduledOutcome = ordered(['试听', '试课', '公开课', '预约', '排班', '排课'], ['安排好', '排好'], ['了吗', '没'])
  const paymentOutcome = any(ordered(['到账', '到帐'], ['了吗', '没']), ordered(['是否', '有没有', '已经'], ['到账', '到帐']))
  const progress = any(words('到哪步', '到哪一步', '到哪个步', '到哪了', '现在到哪', '退到哪'), ordered('现在', ['状态', '进度', '阶段']))
  const hasEntity = entity.test(question)
  const hasCase = caseRecord.test(question)
  const hasRecordTarget = person.test(question) || hasCase || identified
  if (bookingOutcome.test(question) || scheduledOutcome.test(question) || paymentOutcome.test(question)
    || ordered('预约', ['是否', '有没有', '是不是'], '成功').test(question)) return true
  if (progress.test(question) && (hasEntity || hasCase)) return true

  // A request to look up booking requirements or list missing details is still a rule question.
  if (bookingQuestion.test(question) || !hasEntity) return false
  if (words('流程', '制度', '政策', '规定', '办法', '规则', '审核标准', '判断标准', '处理步骤', '材料清单', '表单模板').test(question)) return false

  const refundStatus = words('退款', '退费').test(question) && (
    (hasRecordTarget && words('到账', '到帐', '超时', '逾期', '未处理', '没处理', '进度', '状态').test(question))
    || ordered(['哪些', '哪几', '多少'], ['退款', '退费'], ['超时', '逾期', '未处理', '没处理']).test(question)
    || ordered('今天', ['能', '会'], ['到账', '到帐']).test(question)
  )
  const status = any(words('进度', '状态', '报了', '退了', '退到', '到账', '到帐', '到课', '还剩', '处理完', '档案', '学籍', '记录', '排在哪个班', '已经确认'),
    ordered(['试听', '预约'], ['几点', '哪天', '什么时候', '哪个校区', '结果']))
  const directLookup = words(...phrases(['帮我', '给我', '替我'], ['查', '找', '看看']), '查一下', '查查', '查出', '查找', '导出', '列出')
  const recordObject = words('记录', '名单', '名册', '档案', '学籍', '订单', '预约单', '退款单', '工单', '状态', '进度')
  return refundStatus
    || (hasRecordTarget && (status.test(question) || directLookup.test(question)))
    || (directLookup.test(question) && recordObject.test(question))
    || has(question, '报了什么', '报了哪', ...phrases(['报名', '排班', '签到', '到课'], ['成功吗', '成功了吗', '没有', '了吗', '没']))
    || ordered(['谁', '哪些', '哪几位'], ['报名了', '试听了', '没来', '未到课', '缺课', '没有报名', '先联系', '优先联系', '已退款']).test(question)
    || ordered(['今天', '昨天', '本周', '上周'], ['有多少', '成功了几', '还剩']).test(question)
}

// Keep the raw parser for detecting local restrictions even for unlisted names in evidence.
export function campusMention(question: string): string | undefined {
  const campuses: string[] = []
  const prefixes = ['我想', '想请', '请问一下', '请问', '想问一下', '想问', '帮我查一下', '帮我查', '给我查', '这次用', '这次是', '这次选', '这次',
    '此次', '我们在', '我在', '学员在', '所在', '首先', '原来', '最初', '实际是', '选择', '换到', '换成', '换为', '改到', '改成', '改为', '更正',
    '从', '在', '到', '就', '是', '和', '与', '选', '改', '换']
  const segments = question.split('校区')
  for (const [i, part] of segments.entries()) {
    if (!i) continue
    const marker = ['是', '为', '改成', '改为', '换成', ':', '：'].find(word => part.trim().startsWith(word))
    const before = segments[i - 1]!.trimEnd()
    if (['不是', '并非', '不在'].some(word => before.endsWith(word))) continue
    const tokens = (marker ? part.trim().slice(marker.length).trim() : before).split(/[^\p{Script=Han}a-z0-9]+/iu)
    let name = (marker ? tokens[0] : tokens.at(-1)) ?? ''
    if (['不是', '并非', '不在'].some(word => name.startsWith(word))) continue
    let prefix
    while ((prefix = prefixes.find(word => name.startsWith(word)))) name = name.slice(prefix.length)
    for (const stop of ['线上', '线下', '试听', '公开课', '咨询审核']) name = name.split(stop)[0]!
    if (!name || ['各', '各个', '每个', '多个', '不同', '某', '某个', '什么', '同一', '这', '这个', '那', '那个', '该', '本', '对应', '适用', '所属', '具体'].includes(name)
      || has(name, '哪', '核对', '确认', '补充', '需要', '说明', '没有', '未知')) continue
    campuses.push(marker ? name : name + '校区')
  }
  if (new Set(campuses).size > 1 && !correction.test(question)) return undefined
  const short = question.trim().split(/[。！!]/u)[0]!
  const area = short.slice(-2)
  const valid = area.endsWith('区') && '东西南北中abcdefghijklmnopqrstuvwxyz'.includes(area[0]?.toLowerCase() ?? '')
    && ['', '是', '选', '改为', '改成', '换到'].includes(short.slice(0, -2).trim())
  return campuses.at(-1) ?? (valid ? area : undefined)
}

export function campusKey(name: string) {
  const trimmed = name.trim()
  return trimmed.endsWith('校区') ? trimmed.slice(0, -2) : trimmed
}

function validatedCampus(name?: string) {
  if (!name || !features().query) return name
  const roster = process.env.JIAOWU_CAMPUS_NAMES ?? '武汉,浦东,徐汇,上海,杭州,东区,西区,南区,北区,中区'
  return roster.split(/[,，]/u).some(item => campusKey(item) === campusKey(name)) ? name : undefined
}

export function getCampus(question: string) {
  return validatedCampus(campusMention(question))
}

const onlineWords = ['线上', '远程']
const offlineWords = ['线下', '到店']

function getFormat(question: string): Format | undefined {
  const formats = new Set<Format>()
  let selected: Format | undefined
  for (let i = 0; i < question.length; i++) {
    const word = question.slice(i, i + 2)
    const format = onlineWords.includes(word) ? 'online' : offlineWords.includes(word) ? 'offline' : undefined
    if (!format) continue
    const prefix = question.slice(0, i).trimEnd()
    if (['不是', '并非', '不做', '不走', '不要', '不考虑'].some(term => prefix.endsWith(term))) continue
    if (['改', '改为', '改成', '改做', '换', '换为', '换成', '换做', '更正为', '而是', '实际是', '确定为'].some(term => prefix.endsWith(term))) selected = format
    formats.add(format)
  }
  return selected ?? (formats.size === 1 ? [...formats][0] : undefined)
}

function getConditions(question: string): Conditions {
  return { campus: getCampus(question), format: getFormat(question) }
}

export function isConditionReply(question: string): boolean {
  const { campus, format } = getConditions(question)
  if ((!campus && !format) || question.length > 64
    || words('怎么', '如何', '哪些', '什么', '哪一', '多少', '为什么', '请问', '区别', '流程', '规则', '要求', '处理', '报名', '退款', '排班', '带教', '新人', '档案', '交接', '审核').test(question)) {
    return false
  }
  const detail = campus ? question.replaceAll(campus, '') : question
  const modifiers = ['校区', '线上', '线下', '远程', '到店', '试听', '试课', '公开课', '场景', '授课', '形式', '模式', '这次', '此次', '本次',
    '原来', '之前', '我刚才说错了', '我刚说错了', '我说错了', '说错了', '刚才', '更正', '纠正', '补充', '谢谢', '好的', '实际', '其实', '应该', '不是', '不对', '而是',
    '我是说', '我在', '我选', '选', '改成', '改为', '改到', '改', '换成', '换为', '换到', '换', '是', '为', '在', '用', '的', '和', '呢', '了', '哈']
  return modifiers.reduce((rest, term) => rest.replaceAll(term, ''), detail).replace(/[\p{P}\p{Z}\s]/gu, '') === ''
}

function hasTrialClues(attachment?: AttachmentEvidence): boolean {
  return Boolean(attachment && trial.test(`${attachment.sourceText ?? ''}\n${attachment.description ?? ''}`))
}

function readRefundStage(text: string): RefundStage | undefined {
  if (words(...phrases(['还没有', '还没', '没有', '没', '尚未', '还未', '未', '没来得及'], ['提交', '申请']), ...phrases('只是', ['想问', '咨询']), '还在咨询', ...phrases(['尚未', '没'], '发起')).test(text)) return 'not_submitted'
  if (words(...phrases(['已经', '已'], ['提交', '发起', '申请']), '提交了', '申请已发送', '申请了').test(text)) return 'submitted'
  return undefined
}

export function isRefundStageReply(text: string): boolean {
  return Boolean(readRefundStage(text)) && text.length <= 32 && !words('？', '?', '怎么', '如何', '材料', '步骤', '流程').test(text)
}

function isBackReference(question: string): boolean {
  return words('上一个', ...phrases('前', ['面', '一个']), ...phrases('刚才', ['问', '说', '那个']), '我问过的', ...phrases('还是', ['那', '这'], '个'), '不是这个', ...phrases('回到', ['刚才', '前面', '上一个'])).test(question)
}

function isContinuationFollowUp(question: string): boolean {
  return question.length <= 40
    && any(words(...phrases('再', ['详细', '具体'], '说说'), ...phrases('展开', ['讲', '说']), '详细一点'), ordered(['需要', '要', '给', '来', '提供', '补', '加', '明确', '具体', '详细', '细化', '展开', '再说'], ['话术', '说法', '跟进时间', '时间节点', '答案', '解析', '细节', '例子', '示例'])).test(question)
}

const examDetails = words('题量', '题型', '分值', '单选', '多选', '判断题', '每题', '每道',
  ...phrases(Array.from('一二三四五六七八九十百0123456789'), ['道', '题', '分']))
const priceDetails = words('总价', '预算', '分期', '价格', '太贵', '单价')
const asksNewQuestion = words('？', '?', '怎么', '如何', '哪些', '什么', '哪一', '多少', '为什么', '请问', '能否', '是否', '流程', '步骤', '规则', '要求', '办理', '处理', '材料')

function isShortSupplement(question: string, previous?: Answer): boolean {
  if (!question || question.length > 40 || asksNewQuestion.test(question)) return false
  if (any(words('试卷', '生成', '设计', '帮我', '异议', '问题', '案例', '家长觉得', '学员觉得'), ordered('出', '题')).test(question)) return false
  return examDetails.test(question) || priceDetails.test(question)
    || any(words('如：', '如:', '直述', '委婉', ...phrases('发', ['给', ''], ['家长', '学员', '学生'])), ordered(['线下', '线上'], ['家长', '学员', '学生', '试听前', '试听后'])).test(question)
    || previous?.kind === 'needs_more_info' || Boolean(previous?.followUp)
}

function independentTopic(question: string): boolean {
  // A time qualifier alone does not turn a pricing discussion into a trial booking.
  const subject = question.replaceAll('试听前', '').replaceAll('试听后', '')
  return getScene(subject) !== 'general' || words('发票', '开票', '督导', '审批', '审核', '报名', '缴费', '排课', '朋友圈', '合同', '收款', '转账').test(subject)
    || bookingQuestion.test(question) || isTrialPreparationRequest(question)
    || (words('转介绍').test(subject) && !isBackReference(question))
}

function startsNewTopic(question: string): boolean {
  return isFileRequest(question) || isDraftRequest(question) || shortChecklistRequest.test(question)
    || independentTopic(question)
}

function naturalFollowUp(question: string, previous?: Answer): boolean {
  return isBackReference(question) || isContinuationFollowUp(question) || isShortSupplement(question, previous)
}

type Topic = { trail: string[]; continuation?: 'follow_up'; priorConditions?: Conditions }

function naturalTopic(history: AgentInput['history'], question: string): Topic {
  const separate = { trail: [question] }
  const turns = history.filter(({ answer }) => !isSocialAnswer(answer))
  if (!naturalFollowUp(question, turns.at(-1)?.answer)) return separate

  const trail = [question]
  const priorConditions: Conditions = {}
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (!turn?.answer || turn.answer.kind === 'needs_verification' || hasFactMemory(turn.answer)) break
    const earlier = turn.question.trim()
    if (!earlier || isFileRequest(earlier) || isActualRecord(earlier)) break
    // Walk newest first. A later user correction takes precedence over a
    // previously confirmed attachment value, which in turn supersedes OCR.
    const effective = turn.answer.attachmentEvidence?.effectiveConditions
    const mentioned = getConditions(earlier)
    priorConditions.campus ??= effective?.campus ?? mentioned.campus
    priorConditions.format ??= effective?.format ?? mentioned.format
    trail.unshift(earlier)
    if (isConditionReply(earlier) || isRefundStageReply(earlier) || isUnknownReply(earlier)) continue
    if (isVagueRequest(earlier)) break
    if (!startsNewTopic(earlier) && naturalFollowUp(earlier, turns[index - 1]?.answer)) continue

    if (examDetails.test(question) && !words('题', '卷', '考试', '测验', '测试', '考核').test(earlier)) break
    if (priceDetails.test(question) && !words('价格', '价钱', '费用', '贵', '钱', '报价', '预算', '分期', '收费', '异议', '沟通', '话术').test(earlier)) break
    return { trail, continuation: 'follow_up', priorConditions }
  }
  return separate
}

function topicTrail(input: AgentInput, question: string, actualRecord: boolean, appointmentChange?: AppointmentChange,
  pendingChange = false): Topic {
  const separate = { trail: [question] }
  if (input.attachment || actualRecord) return separate

  const checklistSource = checklistTopic(question, input.history)
  const dedicatedReply = isConditionReply(question) || isRefundStageReply(question)
    || isUnknownReply(question) || isVagueRequest(question)
  if (!checklistSource && !dedicatedReply && startsNewTopic(question)) return separate

  if (appointmentChange) {
    const previous = pendingChange && appointmentChange.action !== 'clarify' && previousTaskTurn(input.history)
    return previous ? { trail: [previous.question.trim(), question] } : separate
  }
  if (checklistSource) return { trail: [checklistSource, question] }
  if (dedicatedReply) return { trail: conditionTrail(input.history, question) }
  return naturalTopic(input.history, question)
}

function conditionTrail(history: AgentInput['history'], question: string): string[] {
  const correcting = correction.test(question)
  const vague = isVagueRequest(question)
  const filling = isConditionReply(question) || isRefundStageReply(question) || isUnknownReply(question)

  const trail = [question]
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const turn = history[index]
    if (isSocialAnswer(turn?.answer)) continue
    if (!turn?.answer || (turn.answer.kind !== 'needs_more_info'
      && !((correcting || vague) && (turn.answer.kind === 'answered' || turn.answer.kind === 'insufficient'))
      && !(filling && turn.answer.kind === 'insufficient' && isUnknownReply(turn.question)))) break

    const earlier = turn.question.trim()
    trail.unshift(earlier)
    if (isConditionReply(earlier) || isRefundStageReply(earlier) || isUnknownReply(earlier) || isVagueRequest(earlier)) continue
    const scene = getScene(earlier)
    if (isRefundStageReply(question)) return scene === 'refund' ? trail : [question]
    if (isConditionReply(question)) return scene === 'trial' || (hasTrialClues(turn.answer.attachmentEvidence) && bookingQuestion.test(earlier))
      ? trail : [question]
    return scene !== 'general' || (hasTrialClues(turn.answer.attachmentEvidence) && bookingQuestion.test(earlier))
      ? trail : [question]
  }

  return [question]
}

const bookingQuestion = words('直接约', '直约', ...phrases(['能不能', '能否', '能', '可不可以', '可以', '可否', '可', '是否能', '是否可以'], ['直接', '先', ''], ['排', '安排', '预约', '办', '占一个位', '占一个名额', '占个位', '占个名额', '占位', '占名额', '留一个位', '留一个名额', '留个位', '留个名额', '留位', '留名额']), ...phrases('直接', ['排', '安排', '预约'], ['吗', '行吗', '可以吗']))

function asksTrialRule(question: string, campus?: string): boolean {
  if (bookingQuestion.test(question) || words(...phrases(['要不要', '需不需要', '是否需要', '是否要', '要', '需要', '用不用'], ['先', ''], ['审批', '审核']), '走什么审批', '审批后才能', ...phrases('审批', ['的', ''], ['空白', ''], ['核对表', '检查表', '模板'])).test(question)) return true
  const local = campus || words(...phrases(['本', '各', '该', '不同', '每个', '具体', '指定', '某个', '这个', '所在'], '校区'), ...phrases('校区', ['间', '之间', '专属', '细则'])).test(question)
  return Boolean(local && words('规定', '政策', '要求', '规则', '标准', '口径', '门槛', '准入', '专属', '特殊', '区别', '差异', '不同', '流程', '预约条件', '材料清单').test(question))
}

function asksTrialChecklist(question: string): boolean {
  return any(words('核对表', '检查表', ...phrases('空白', ['的', ''], ['清单', '表格', '模板'])), ordered(['预约试听', '试听前', '试听准备', '试听预约'], '模板')).test(question)
}

function asksRefundCase(question: string): boolean {
  return any(words(...phrases(['能不能', '能否', '可不可以', '是否能', '是否可以', '能', '可以'], ['直接', ''], ['退费', '退款', '退吗', '退么'])), ordered(phrases('要', ['退费', '退款']), ['怎么办', '怎么处理']), ordered(['这笔', '这单', '家长', '这位学员', '学生'], ['退费', '退款'], ['怎么办', '怎么处理', '怎么走', '怎样办']), ordered(['退费', '退款'], ['可以吗', '能退吗'])).test(question)
}

export function formatLabel(format?: Format): string {
  if (format === 'online') return '线上'
  if (format === 'offline') return '线下'
  return ''
}

export function withClassifiedScene(context: AgentContext, scene: Scene): AgentContext {
  if (context.scene === scene) return context
  const terms = fallbackTerms[scene]
  return { ...context, scene, fallbackQuery: terms ? `${context.fallbackQuery} ${terms}`.trim() : context.fallbackQuery }
}

const allCampuses = words('各校区', '各个校区', '不同校区', '所有校区', '每个校区', '全部校区', '全校区', '不分校区')
const switchTopic = words('换问题', '换个问题', '换话题', '换个话题', '另一个问题', '退费', '退款', '报名', '缴费', '收款', '发票', '转班')
const standard = words('标准', '口径', '规则', '要求', '政策', '流程', '审核', '审批')

function claimsUniformity(text: string) {
  const scope = allCampuses.test(text)
  if (!scope && !(features().tasks && standard.test(text))) return false
  if (has(text, '不一样', '不相同', '不一致', '不统一', '不通用', '不是', '并非', '是否', '吗', '?', '？', '除外', '例外', '但是')) return false
  return has(text, '一样', '相同', '一致', '统一', '通用', '无差别', '不分校区', '相同', '相通')
    || (features().tasks && standard.test(text) && has(text, '一个', '同一', '一套', '一种', '不变'))
}

function trialAction(question: string): AgentContext['action'] {
  if (switchTopic.test(question)) return 'switch'
  if (claimsUniformity(question)) return 'correct'
  if (isConditionReply(question)) return correction.test(question) ? 'correct' : 'supplement'
  const reply = question.split(/[？?。！!]/u)[0]!
  if (['接着说', '继续', '然后呢', '那能直接约吗', '所以能约吗'].some(term => reply === term || reply === '请' + term)) return 'continue'
  if (isUnknownReply(question) || isVagueRequest(question) || ['嗯', '那个', '这个呢', '不清楚'].includes(reply)) return 'ambiguous'
  if ((reply.endsWith('校区') && reply.length <= 10) || (features().tasks && (allCampuses.test(reply)
    || (standard.test(reply) && has(reply, '不一', '不同', '是否', '吗', '例外'))))) return 'ambiguous'
  return undefined
}

// Walk only the contiguous unresolved task. A completed answer or topic switch is a boundary.
function pendingTrial(input: AgentInput, question: string) {
  const action = trialAction(question)
  if (!action || action === 'switch') return
  const trail = [question]
  for (const turn of input.history.slice(-12).reverse()) {
    if (isSocialAnswer(turn.answer)) continue
    if (turn.answer?.kind !== 'needs_more_info' && turn.answer?.kind !== 'insufficient') break
    const earlier = turn.question.trim()
    trail.unshift(earlier)
    if (getScene(earlier) === 'trial' && asksTrialRule(earlier, getCampus(earlier))) {
      return { trail, action }
    }
    const priorAction = trialAction(earlier)
    if (!priorAction || priorAction === 'switch') break
  }
}

export function prepareContext(input: AgentInput, attachment?: AttachmentEvidence): AgentContext {
  const question = input.question.trim()
  const previousTurn = previousTaskTurn(input.history)
  const pendingChange = !input.attachment && previousTurn?.answer?.kind === 'needs_more_info'
    && pendingAppointmentChange(previousTurn.answer.clarifications)
  const appointmentRecord = asksAppointmentChangeStatus(question, pendingChange)
  const actualRecord = appointmentRecord || isActualRecord(question)
  const continueAppointment = pendingChange && !startsNewTopic(question)
  const appointmentChange = actualRecord ? undefined : readAppointmentChange(question, continueAppointment)
  const flags = features()
  const resumed = flags.dialogue && !input.attachment && !actualRecord && !appointmentChange
    ? pendingTrial(input, question) : undefined
  const topic: Topic = resumed ?? topicTrail(input, question, actualRecord, appointmentChange, pendingChange)
  const { trail, continuation, priorConditions } = topic
  const appointmentContinuation = appointmentChange && trail.length > 1
  const initialQuestion = trail[0] ?? question
  const appointmentTerms = appointmentChange?.action === 'reschedule' ? '试听改约 试听时间冲突 核实备选场次'
    : appointmentChange?.action === 'cancel' ? '取消试听 试听改期或取消 预约记录' : undefined
  const topicQuestion = appointmentRecord ? `${question} 试听预约记录`
    : appointmentContinuation && appointmentTerms ? `${initialQuestion} ${appointmentTerms}` : initialQuestion
  const previous = previousTurn?.answer?.attachmentEvidence
  const sameTrial = hasTrialClues(attachment) && (getScene(question) === 'trial' || bookingQuestion.test(question))
  const newSubject = !input.attachment && trail.length === 1
    && (actualRecord || (!sameTrial && startsNewTopic(question)))
  const observed = newSubject ? undefined : attachment
  const inherited = !input.attachment && observed && previous?.attachmentId === observed.attachmentId
    ? previous.effectiveConditions : undefined
  const earlierConditions: Conditions = priorConditions ?? {}
  if (!priorConditions) {
    for (const text of trail.slice(0, -1)) {
      const next = getConditions(text)
      if (next.campus) earlierConditions.campus = next.campus
      if (next.format) earlierConditions.format = next.format
    }
    earlierConditions.campus = inherited?.campus ?? earlierConditions.campus
    earlierConditions.format = inherited?.format ?? earlierConditions.format
  }
  earlierConditions.campus ??= observed?.fields?.campus
  earlierConditions.format ??= observed?.fields?.format
  const current = getConditions(question)
  const conditions: Conditions = {
    campus: current.campus ?? validatedCampus(earlierConditions.campus),
    format: current.format ?? earlierConditions.format,
  }
  const uniformity = flags.dialogue && (Boolean(resumed) || allCampuses.test(question)) && claimsUniformity(question) && !switchTopic.test(question)
  if (resumed?.action === 'ambiguous' && campusMention(question) && !current.campus) {
    conditions.campus = undefined
  }
  const correcting = trail.length > 1 && correction.test(question)
  const correctedCampus = correcting && conditions.campus !== earlierConditions.campus ? earlierConditions.campus : undefined
  const correctedFormat = correcting && conditions.format !== earlierConditions.format ? earlierConditions.format : undefined

  const detected = appointmentChange ? 'trial' : getScene(topicQuestion)
  const scene = detected === 'general' && hasTrialClues(observed) && bookingQuestion.test(topicQuestion) ? 'trial' : detected
  const original = getConditions(topicQuestion)
  const intent = actualRecord || (!continuation && isActualRecord(topicQuestion)) ? 'actual_record'
    : continuation || appointmentChange ? 'method'
      : scene === 'trial' && asksTrialRule(topicQuestion, original.campus) ? 'trial_rule'
      : scene === 'trial' && (asksTrialChecklist(topicQuestion) || isTrialPreparationRequest(topicQuestion)) ? 'trial_checklist'
        : scene === 'refund' && asksRefundCase(topicQuestion) ? 'refund_case' : 'method'
  const refundStage = intent === 'refund_case' ? trail.map(readRefundStage).findLast(Boolean) : undefined
  const pendingCampus = previousTurn?.answer?.clarifications?.some(item => item.id === 'campus')
    || previousTurn?.answer?.followUp?.includes('校区')
  const pending: AgentContext['pending'] = !conditions.format ? 'format'
    : pendingCampus && !conditions.campus && !uniformity ? 'campus' : 'approval'
  const format = formatLabel(conditions.format)
  let searchQuestion = resumed && !flags.query ? question : topicQuestion
  if (original.campus && conditions.campus && original.campus !== conditions.campus) {
    searchQuestion = searchQuestion.replaceAll(original.campus, conditions.campus)
  }
  if (original.format && conditions.format && original.format !== conditions.format) {
    for (const word of original.format === 'online' ? onlineWords : offlineWords) searchQuestion = searchQuestion.replaceAll(word, format)
  }
  const details = [conditions.campus, format].filter((value): value is string => Boolean(value))
  const trialAliases = scene === 'trial' && !words('试听', '咨询审核', '公开课').test(topicQuestion) ? '预约试听 咨询审核' : ''
  const fallback = (intent === 'trial_rule' ? '预约试听 安排试听 审批 公开课审核' : appointmentTerms ?? fallbackTerms[scene])
    || ['帮我', '请问', '麻烦', '一下', '怎么', '如何', '什么', '哪些', '应该', '可以'].reduce((value, term) => value.replaceAll(term, ' '), searchQuestion).replace(/\s+/g, ' ').trim()
  return {
    intent,
    scene,
    action: resumed?.action ?? (previousTurn && switchTopic.test(question) ? 'switch' : undefined),
    campusScope: conditions.campus ? 'specific' : allCampuses.test(question) ? 'all' : 'unknown',
    ...(uniformity ? { unverifiedUniformity: true } : {}),
    ...(resumed ? { pending } : {}),
    question,
    topicQuestion,
    ...(continuation ? { continuation } : {}),
    asksWhetherCanBook: intent === 'trial_rule' && bookingQuestion.test(topicQuestion),
    ...(appointmentChange ? { appointmentChange } : {}),
    ...(refundStage ? { refundStage } : {}),
    ...(trail.length > 1 && isUnknownReply(question) ? { cannotSupplyDetails: true } : {}),
    ...(trail.length === 1 && !input.attachment && (isConditionReply(question) || isRefundStageReply(question))
      ? { hasOrphanedConditions: true } : {}),
    ...conditions,
    ...(correctedCampus || correctedFormat ? { correctedFrom: { campus: correctedCampus, format: correctedFormat } } : {}),
    primaryQuery: [searchQuestion, trialAliases, appointmentTerms, ...details]
      .filter((value): value is string => Boolean(value))
      .filter((value, index) => index === 0 || !searchQuestion.includes(value)).join(' '),
    fallbackQuery: [fallback || searchQuestion, ...details.filter((value) => !fallback.includes(value))].join(' '),
  }
}
