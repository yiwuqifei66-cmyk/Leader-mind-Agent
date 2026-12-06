import { isSocialAnswer } from '../contracts.js'
import type { AgentInput, AttachmentEvidence } from '../contracts.js'
import { asksAppointmentChangeStatus, pendingAppointmentChange, readAppointmentChange, type AppointmentChange } from './appointment-change.js'
import { isTrialPreparationRequest } from './checklist.js'
import { checklistTopic, isUnknownReply, isVagueRequest, previousTaskTurn } from './dialogue.js'

type Intent = 'method' | 'trial_rule' | 'trial_checklist' | 'refund_case' | 'actual_record'
type Scene = 'trial' | 'review_relation' | 'handover' | 'morning_reading' | 'training' | 'refund' | 'schedule' | 'profile' | 'general'
export type Format = 'online' | 'offline'
type RefundStage = 'not_submitted' | 'submitted'
type Conditions = { campus?: string; format?: Format }

export interface AgentContext extends Conditions {
  intent: Intent
  scene: Scene
  question: string
  topicQuestion: string
  asksWhetherCanBook: boolean
  appointmentChange?: AppointmentChange
  refundStage?: RefundStage
  cannotSupplyDetails?: boolean
  hasOrphanedConditions?: boolean
  correctedFrom?: Conditions
  primaryQuery: string
  fallbackQuery: string
}

const trial = /咨询(?:审核|阶段)|试听|公开课|试课|试(?:一|1)节课|先听(?:一|1)节|体验(?:(?:一|1)节课?|(?:一|1)?课)|课程介绍/
const review = /咨询审核|公开课审核|试听审核|两道审核|两次审核/
const training = /后备教务|新人|培养|带教|演练|情景练习|实操|评分|考核|独立(?:开展|做|处理)|转正/
const correction = /更正|纠正|说错|其实|应该是|不是|改成|改为|改到|换成|换到|换为|改(?:线上|线下|远程)|实际是|(?:改|换)[\p{Script=Han}a-z\d]{1,8}校区/iu
const morningReading = /晨读|带读/u
const checklistName = /预约前(?:的)?(?:核对表|检查表)/u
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
  if (review.test(question) && /两(?:道|次|项)|区别|关系|先后|衔接|一样|相同|一回事|重复|各(?:查|自|管|负责)|分别|谁确认|先做/.test(question)) {
    return 'review_relation'
  }
  if (/退款|退费/.test(question)) return 'refund'
  if (/排班|分班|编班|开班|调班|入班/.test(question)) return 'schedule'
  if (training.test(question)) return 'training'
  if (morningReading.test(question)) return 'morning_reading'
  if (/交接|移交|接手|转交/.test(question)) return 'handover'
  if (/学员档案|学生档案|学员信息|学生信息|学生画像|学员画像/.test(question)) return 'profile'
  if (trial.test(question) || checklistName.test(question)) return 'trial'
  return 'general'
}

function isActualRecord(question: string): boolean {
  const entity = /学员|学生|孩子|小朋友|订单|退款|退费|报名|报了|到课|试听|试课|预约|档案|学籍|课程|签到|出勤|班级|排班|排课|工作号|微信|考核/u
  const identified = /(?<!\d)1[3-9]\d{9}(?!\d)|(?:学员|订单|退款|报名|工单)(?:号|编号|单号)\s*[:：]?\s*[\da-z-]{3,}/iu
  const person = /(?:某|这|那)(?:位|个|名)?(?:学员|学生|孩子|小朋友)|[\p{Script=Han}]{1,3}(?:同学|老师|小朋友)|张三|李四|王五|小明|小红/u
  const caseRecord = /(?:这|那|某)(?:一)?(?:笔|单)|(?:已|已经)(?:提交|申请|受理)/u
  const method = /(?:怎么|如何|怎样)(?:去|先|核实)?(?:查|查阅|查询|查看|核对|确认|处理|办理|判断)|去哪(?:儿|里)?(?:查|核对|核实)|查询方法|核对(?:流程|什么|哪些|项|的?字段)|(?:什么|哪些)(?:资料|材料)|查看流程/u
  if (method.test(question)) return false

  const bookingOutcome = /(?:约上|约好|约到|预约成功)(?:试听|试课|公开课|名额|场次)?(?:了?(?:吗|没有|没)|了?[？?])|(?:有没有|是否|是不是|已经|已)\s*(?:已经|已)?(?:约上|约好|约到|预约成功)(?:了?[呢吗？?]|了?$)/u
  const scheduledOutcome = /(?:试听|试课|公开课|预约|排班|排课).{0,8}(?:安排好|排好)(?:了吗|了?没(?:有)?)|(?:试听|试课|公开课|预约|排班|排课).{0,8}(?:是否|是不是|有没有)\s*(?:已经|已)?(?:安排好?|排好)(?:[了呢吗？?]|$)/u
  const paymentOutcome = /到[账帐](?:了吗|了?没(?:有)?|没有)|(?:是否|有没有|已经)到[账帐](?:[了呢吗？?]|$)/u
  const progress = /到哪(?:一|个)?步|到哪了|现在到哪|退到哪|现在.{0,12}(?:状态|进度|阶段)/u
  const hasEntity = entity.test(question)
  const hasCase = caseRecord.test(question)
  const hasRecordTarget = person.test(question) || hasCase || identified.test(question)
  if (bookingOutcome.test(question) || scheduledOutcome.test(question) || paymentOutcome.test(question)) return true
  if (progress.test(question) && (hasEntity || hasCase)) return true

  // A request to look up booking requirements or list missing details is still a rule question.
  if (bookingQuestion.test(question) || !hasEntity) return false
  if (/流程|制度|政策|规定|办法|规则|审核标准|判断标准|处理步骤|材料清单|表单模板/u.test(question)) return false

  const refundStatus = /退款|退费/u.test(question) && (
    (hasRecordTarget && /到[账帐]|超时|逾期|未处理|没处理|进度|状态/u.test(question))
    || /(?:哪些|哪几|多少)(?:笔|件|个)?(?:退款|退费)(?:单|申请|记录)?(?:已经|目前|还)?(?:超时|逾期|未处理|没处理)/u.test(question)
    || /今天.{0,12}(?:能否|能不能|会不会|能|会)到[账帐]/u.test(question)
  )
  const status = /进度|状态|报了|退了|退到|到[账帐]|到课|还剩|处理完|档案|学籍|记录|(?:试听|预约).*(?:几点|哪天|什么时候|哪个校区|结果)|排在哪个班|已经确认/u
  const directLookup = /(?:帮我|给我|替我)(?:查|找|看看)|查一下|查查|查出|查找|导出|列出/u
  const recordObject = /记录|名单|名册|档案|学籍|订单|预约单|退款单|工单|状态|进度/u
  return refundStatus
    || (hasRecordTarget && (status.test(question) || directLookup.test(question)))
    || (directLookup.test(question) && recordObject.test(question))
    || /(?:报了(?:什么|哪)|(?:报名|排班|签到|到课)(?:成功了?吗|了?(?:没有|了吗|没))|(?:谁|哪些|哪几位).*(?:报名了|试听了|没来|未到课|缺课|没有报名|(?:先|最先|优先)联系|已退款)|(?:今天|昨天|本周|上周).{0,12}(?:有多少|成功了几|还剩))/u.test(question)
}

export function getCampus(question: string): string | undefined {
  const campuses: string[] = []
  for (const match of question.matchAll(/校区\s*(?:是|为|改成|改为|换成|[:：])\s*([\p{Script=Han}a-z\d]{1,20})|([\p{Script=Han}a-z\d]{1,12})校区/giu)) {
    const raw = match[1] ?? match[2]
    if (!raw || /^(?:不是|并非|不在)/.test(raw) || /(?:不是|并非|不在)\s*$/.test(question.slice(0, match.index))) {
      continue
    }
    const name = raw
      .replace(/^(?:(?:我想|想请|请问(?:一下)?|想问(?:一下)?|(?:帮我|给我)(?:查一下|查|找)|这次(?:用|是|选)?|此次|我们在|我在|学员在|所在|首先|从|在|到|就|原来|最初|实际是|是|和|与|选(?:择)?|换(?:到|成|为)?|改(?:到|成|为)?|更正)+)/, '')
      .split(/线上|线下|试听|公开课|咨询审核/)[0]
    if (!name || /^(?:各(?:个)?|每个|多个|不同|某(?:个)?|哪(?:个|一|些)?|什么|同一|这(?:个)?|那(?:个)?|该|本|对应|适用|所属|具体)$|哪|核对|确认|补充|需要|说明|没有|未知|和校区/.test(name)) {
      continue
    }
    campuses.push(match[2] ? `${name}校区` : name)
  }
  if (new Set(campuses).size > 1 && !correction.test(question)) return undefined
  return campuses.at(-1)
    ?? /^(?:是|选|改为|改成|换到)?\s*([东西南北中a-z]区)[。！!\s]*$/i.exec(question)?.[1]
}

const onlineWords = /线上|远程/gu
const offlineWords = /线下|到店/gu

function mentionedFormat(word: string): Format {
  return word === '线上' || word === '远程' ? 'online' : 'offline'
}

function getFormat(question: string): Format | undefined {
  const selected = Array.from(question.matchAll(/(?:改(?:为|成|做)?|换(?:为|成|做)?|更正为|而是|实际是|确定为)\s*(线上|线下|远程|到店)/g)).at(-1)?.[1]
  if (selected) return mentionedFormat(selected)

  const mentions = Array.from(question.matchAll(/线上|线下|远程|到店/g)).filter((match) =>
    !/(?:不是|并非|不做|不走|不要|不考虑)\s*$/.test(question.slice(0, match.index)),
  )
  const formats = new Set(mentions.map(([word]) => mentionedFormat(word)))
  if (formats.size !== 1) return undefined
  return formats.has('online') ? 'online' : 'offline'
}

function getConditions(question: string): Conditions {
  return { campus: getCampus(question), format: getFormat(question) }
}

export function isConditionReply(question: string): boolean {
  const { campus, format } = getConditions(question)
  if ((!campus && !format) || question.length > 64
    || /怎么|如何|哪些|什么|哪一|多少|为什么|请问|区别|流程|规则|要求|处理|报名|退款|排班|带教|新人|档案|交接|审核/.test(question)) {
    return false
  }
  const detail = campus ? question.replaceAll(campus, '') : question
  return detail
    .replace(/(?:[\p{Script=Han}a-z\d]{1,12})校区|[东西南北中a-z]区|校区|线上|线下|远程|到店|试听|试课|公开课|场景|(?:试听|授课)?形式|模式|这次|此次|本次|原来|之前|(?:我(?:刚才?)?)?说错了|刚才|更正|纠正|补充|谢谢|好的|实际|其实|应该|不是|不对|而是|我是说|我在|我选|选|改(?:成|为|到(?!店))?|换(?:成|为|到(?!店))?|是|为|在|用|的|和|呢|了|哈/giu, '')
    .replace(/[\p{P}\p{Z}\s]/gu, '') === ''
}

function hasTrialClues(attachment?: AttachmentEvidence): boolean {
  return Boolean(attachment && trial.test(`${attachment.sourceText ?? ''}\n${attachment.description ?? ''}`))
}

function readRefundStage(text: string): RefundStage | undefined {
  if (/(?:还?没(?:有)?|尚未|还未|未|没来得及)\s*(?:提交|申请)|只是(?:想问|咨询)|还在咨询|(?:尚未|没)发起/u.test(text)) return 'not_submitted'
  if (/(?:已经|已)\s*(?:提交|发起|申请)|提交了|申请已发送|申请了/u.test(text)) return 'submitted'
  return undefined
}

export function isRefundStageReply(text: string): boolean {
  return Boolean(readRefundStage(text)) && text.length <= 32 && !/[?？]|怎么|如何|材料|步骤|流程/u.test(text)
}

function topicTrail(input: AgentInput, question: string): string[] {
  const history = input.history
  const correcting = correction.test(question)
  const vague = isVagueRequest(question)
  const filling = isConditionReply(question) || isRefundStageReply(question) || isUnknownReply(question)
  if (input.attachment || (!filling && !vague)) return [question]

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

const bookingQuestion = /(?:能(?:不能|否)?|可(?:不可以|以|否)?|是否(?:能|可以))\s*(?:直接|先)?(?:排|安排|预约|办|(?:占|留)(?:一?个)?(?:位|名额))|直接(?:排|安排|预约)(?:吗|行吗|可以吗)/u

function asksTrialRule(question: string, campus?: string): boolean {
  if (bookingQuestion.test(question) || /(?:要不要|需不需要|是否需要|是否要|要|需要|用不用)先?(?:审批|审核)|走什么审批|审批后才能|审批(?:的)?(?:空白)?(?:核对表|检查表|模板)/.test(question)) return true
  const local = campus || /(?:本|各|该|不同|每个|具体|指定|某个|这个|所在)校区|校区(?:间|之间|专属|细则)/.test(question)
  return Boolean(local && /规定|政策|要求|规则|标准|口径|门槛|准入|专属|特殊|区别|差异|不同|流程|预约条件|材料清单/.test(question))
}

function asksTrialChecklist(question: string): boolean {
  return /(?:核对表|检查表)|空白(?:的)?(?:清单|表格|模板)|(?:预约试听|试听(?:前|准备|预约)).{0,12}模板/u.test(question)
}

function asksRefundCase(question: string): boolean {
  return /(?:能不能|能否|可不可以|是否能|是否可以|能|可以)\s*(?:直接)?(?:退费|退款|退吗|退么)|要(?:退费|退款).{0,9}(?:怎么办|怎么处理)|(?:这笔|这单|家长|这位学员|学生).{0,22}(?:退费|退款).{0,12}(?:怎么办|怎么处理|怎么走|怎样办)|(?:退费|退款).{0,12}(?:可以吗|能退吗)/u.test(question)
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

export function prepareContext(input: AgentInput, attachment?: AttachmentEvidence): AgentContext {
  const question = input.question.trim()
  const previousTurn = previousTaskTurn(input.history)
  const pendingChange = !input.attachment && previousTurn?.answer?.kind === 'needs_more_info'
    && pendingAppointmentChange(previousTurn.answer.clarifications)
  const appointmentRecord = asksAppointmentChangeStatus(question, pendingChange)
  const appointmentChange = appointmentRecord ? undefined : readAppointmentChange(question, pendingChange)
  const appointmentContinuation = pendingChange && appointmentChange && appointmentChange.action !== 'clarify'
  const checklistSource = !input.attachment ? checklistTopic(question, input.history) : undefined
  const trail = appointmentContinuation ? [previousTurn.question.trim(), question]
    : checklistSource ? [checklistSource, question] : topicTrail(input, question)
  const initialQuestion = trail[0] ?? question
  const appointmentTerms = appointmentChange?.action === 'reschedule' ? '试听改约 试听时间冲突 核实备选场次'
    : appointmentChange?.action === 'cancel' ? '取消试听 试听改期或取消 预约记录' : undefined
  const topicQuestion = appointmentRecord ? `${question} 试听预约记录`
    : appointmentContinuation && appointmentTerms ? `${initialQuestion} ${appointmentTerms}` : initialQuestion
  const previous = previousTurn?.answer?.attachmentEvidence
  const inherited = !input.attachment && attachment && previous?.attachmentId === attachment.attachmentId
    ? previous.effectiveConditions : undefined
  const earlierConditions: Conditions = { campus: inherited?.campus ?? attachment?.fields?.campus,
    format: inherited?.format ?? attachment?.fields?.format }
  for (const text of trail.slice(0, -1)) {
    const next = getConditions(text)
    if (next.campus) earlierConditions.campus = next.campus
    if (next.format) earlierConditions.format = next.format
  }
  const current = getConditions(question)
  const conditions: Conditions = {
    campus: current.campus ?? earlierConditions.campus,
    format: current.format ?? earlierConditions.format,
  }
  const correcting = trail.length > 1 && correction.test(question)
  const correctedCampus = correcting && conditions.campus !== earlierConditions.campus ? earlierConditions.campus : undefined
  const correctedFormat = correcting && conditions.format !== earlierConditions.format ? earlierConditions.format : undefined

  const detected = appointmentChange ? 'trial' : getScene(topicQuestion)
  const scene = detected === 'general' && hasTrialClues(attachment) && bookingQuestion.test(topicQuestion) ? 'trial' : detected
  const original = getConditions(topicQuestion)
  const intent = appointmentRecord || isActualRecord(question) || isActualRecord(topicQuestion) ? 'actual_record'
    : appointmentChange ? 'method'
      : scene === 'trial' && asksTrialRule(topicQuestion, original.campus) ? 'trial_rule'
      : scene === 'trial' && (asksTrialChecklist(topicQuestion) || isTrialPreparationRequest(topicQuestion)) ? 'trial_checklist'
        : scene === 'refund' && asksRefundCase(topicQuestion) ? 'refund_case' : 'method'
  const refundStage = intent === 'refund_case' ? trail.map(readRefundStage).findLast(Boolean) : undefined
  const format = formatLabel(conditions.format)
  let searchQuestion = topicQuestion
  if (original.campus && conditions.campus && original.campus !== conditions.campus) {
    searchQuestion = searchQuestion.replaceAll(original.campus, conditions.campus)
  }
  if (original.format && conditions.format && original.format !== conditions.format) {
    searchQuestion = searchQuestion.replace(original.format === 'online' ? onlineWords : offlineWords, format)
  }
  const details = [conditions.campus, format].filter((value): value is string => Boolean(value))
  const trialAliases = scene === 'trial' && !/试听|咨询审核|公开课/.test(topicQuestion) ? '预约试听 咨询审核' : ''
  const fallback = (intent === 'trial_rule' ? '预约试听 安排试听 审批 公开课审核' : appointmentTerms ?? fallbackTerms[scene])
    || searchQuestion.replace(/帮我|请问|麻烦|一下|怎么|如何|什么|哪些|应该|可以/g, ' ').replace(/\s+/g, ' ').trim()
  return {
    intent,
    scene,
    question,
    topicQuestion,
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
