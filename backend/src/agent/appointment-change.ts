import type { Clarification } from '../contracts.js'

export type AppointmentChange = {
  action: 'clarify' | 'reschedule' | 'cancel'
  requestedTime?: string
}

export const appointmentChangeClarifications: Clarification[] = [
  { id: 'appointment-reschedule', label: '想改期', fill: '想改期' },
  { id: 'appointment-cancel', label: '确认取消', fill: '确认取消' },
]

const trialAppointment = /试听|试课|公开课/u
const cannotAttend = /来不了|不能来|不能参加|去不了|赶不(?:上|过[来去])|到不了|没法(?:来|到场|参加)|时间.{0,6}(?:冲突|不合适|不行)/u
const reschedule = /改约|改期|调期|重新(?:约|安排)|换(?:一个|个)?(?:时间|时段|场次)/u
const cancel = /取消|不再(?:约|参加)/u
const negated = /(?:不(?:是|要|用|能|想|必)?|别)\s*$/u
const undecided = /(?:取消.{0,5}(?:还是|或者?).{0,5}(?:改约|改期)|(?:改约|改期).{0,5}(?:还是|或者?).{0,5}取消)/u

const day = String.raw`(?:今天|明天|后天|(?:本|这|下)?(?:周|星期|礼拜)[一二三四五六日天末]|\d{1,2}月\d{1,2}[号日]|\d{1,2}号)`
const dayPart = String.raw`(?:早上|上午|中午|下午|傍晚|晚上)`
const clockTime = String.raw`(?:\d{1,2}[:：]\d{2}|[一二两三四五六七八九十\d]{1,3}点(?:半|[一二三四五六七八九十\d]{1,3}分)?)`
const slot = `(?:${day}(?:${dayPart})?(?:${clockTime})?|${dayPart}(?:${clockTime})?|${clockTime})`
const changeToSlot = new RegExp(`(?:改约|改期|改|换)(?:成|到|为|在)?\\s*(${slot})`, 'u')
const bareSlot = new RegExp(`^(?:想|要|就|选)?\\s*(${slot})[。！!？?]?$`, 'u')

const mentionedSlot = new RegExp(slot, 'gu')

export function mentionedTrialTime(question: string): string | undefined {
  const times = Array.from(question.matchAll(mentionedSlot))
  const available = times.findLast(({ 0: time, index }) =>
    /^\s*(?:才|比较)?(?:有空|方便|能参加|能来|可以)/u.test(question.slice(index + time.length)))
  return (available ?? times.at(-1))?.[0]
}

export function pendingAppointmentChange(clarifications: Clarification[] | undefined): boolean {
  return appointmentChangeClarifications.every(({ id }) => clarifications?.some((option) => option.id === id))
}

export function asksAppointmentChangeStatus(question: string, pending: boolean) {
  return (pending || trialAppointment.test(question))
    && !/(?:怎么|如何|怎样|去哪).{0,5}(?:查|核实|核对)/u.test(question)
    && /(?:取消|改约|改期)(?:了|(?:好|成功|完成)了?)(?:吗|没有)|(?:有没有|是否(?:已经|已)|是不是(?:已经|已)).{0,8}(?:取消|改约|改期)|(?:取消|改约|改期).{0,6}(?:状态|进度)/u.test(question)
}

function mentionedAction(question: string, expression: RegExp): RegExpExecArray | undefined {
  for (const clause of question.split(/[，。！？；,!?;]/u)) {
    const match = expression.exec(clause)
    if (match && !negated.test(clause.slice(0, match.index))) return match
  }
}

export function readAppointmentChange(question: string, pending = false): AppointmentChange | undefined {
  if ((!pending && !trialAppointment.test(question)) || /退款|退费/u.test(question)) return undefined
  const alternatives = undecided.exec(question)
  if (alternatives && !negated.test(question.slice(0, alternatives.index))) return { action: 'clarify' }
  const requestedTime = mentionedAction(question, changeToSlot)?.[1] ?? (pending ? bareSlot.exec(question)?.[1] : undefined)
  if (requestedTime || mentionedAction(question, reschedule)) {
    return { action: 'reschedule', ...(requestedTime ? { requestedTime } : {}) }
  }
  if (mentionedAction(question, cancel)) return { action: 'cancel' }
  if (cannotAttend.test(question)) return { action: 'clarify' }
}
