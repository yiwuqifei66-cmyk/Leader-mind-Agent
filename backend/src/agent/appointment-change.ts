import { has, near, phrases, stripTokens, words } from './terms.js'
import type { Clarification } from '../contracts.js'

export type AppointmentChange = {
  action: 'clarify' | 'reschedule' | 'cancel'
  requestedTime?: string
}

export const appointmentChangeClarifications: Clarification[] = [
  { id: 'appointment-reschedule', label: '想改期', fill: '想改期' },
  { id: 'appointment-cancel', label: '确认取消', fill: '确认取消' },
]

const trialAppointment = words('试听', '试课', '公开课')
const reschedule = ['改约', '改期', '调期', '重新约', '重新安排', ...phrases('换', ['', '个', '一个'], ['时间', '时段', '场次'])]
const cancel = ['取消', '不再约', '不再参加']
const changes = ['取消', '改约', '改期']
const weekdays = phrases(['本', '这', '下', ''], ['周', '星期', '礼拜'], [...'一二三四五六日天末'])
const days = ['今天', '明天', '后天', ...weekdays]
const dayParts = ['早上', '上午', '中午', '下午', '傍晚', '晚上']

function numberPrefix(text: string, limit: number, chinese = false) {
  const digits = chinese ? '一二两三四五六七八九十0123456789' : '0123456789'
  let count = 0
  while (count < limit && text[count] && digits.includes(text[count]!)) count++
  return text.slice(0, count)
}

function datePrefix(text: string) {
  const day = days.find(value => text.startsWith(value))
  if (day) return day
  const first = numberPrefix(text, 2)
  if (!first) return ''
  if (text[first.length] === '号') return first + '号'
  if (text[first.length] !== '月') return ''
  const second = numberPrefix(text.slice(first.length + 1), 2)
  const length = first.length + second.length + 2
  return second && ['号', '日'].includes(text[length - 1]!) ? text.slice(0, length) : ''
}

function slotPrefix(text: string) {
  const date = datePrefix(text)
  const part = dayParts.find(value => text.startsWith(value, date.length)) ?? ''
  const base = date + part
  const time = text.slice(base.length)
  const hour = numberPrefix(time, 3, true)
  if (!hour) return base
  const separator = time[hour.length]
  const tail = time.slice(hour.length + 1)
  if (separator === '点') {
    const minutes = numberPrefix(tail, 3, true)
    const suffix = tail.startsWith('半') ? '半' : minutes && tail[minutes.length] === '分' ? minutes + '分' : ''
    return base + hour + separator + suffix
  }
  if ((separator === ':' || separator === '：') && numberPrefix(tail, 2).length === 2) return base + time.slice(0, hour.length + 3)
  return base
}

export function mentionedTrialTime(question: string): string | undefined {
  let last: string | undefined
  let available: string | undefined
  for (let at = 0; at < question.length; at++) {
    const slot = slotPrefix(question.slice(at))
    if (!slot) continue
    last = slot
    at += slot.length - 1
    const tail = stripTokens(question.slice(at + 1), ['才', '比较'])
    if (['有空', '方便', '能参加', '能来', '可以'].some(token => tail.startsWith(token))) available = slot
  }
  return available ?? last
}

export function pendingAppointmentChange(clarifications: Clarification[] | undefined): boolean {
  return appointmentChangeClarifications.every(({ id }) => clarifications?.some(option => option.id === id))
}

export function asksAppointmentChangeStatus(question: string, pending: boolean) {
  if (!pending && !trialAppointment.test(question)) return false
  if (['怎么', '如何', '怎样', '去哪'].some(term => near(question, term, 5, '查', '核实', '核对'))) return false
  return has(question, ...phrases(changes, ['了', '好', '好了', '成功', '成功了', '完成', '完成了'], ['吗', '没有']))
    || ['有没有', '是否已', '是不是已'].some(term => near(question, term, 9, ...changes))
    || changes.some(term => near(question, term, 6, '状态', '进度'))
}

function actionTails(text: string, actions: string[]) {
  const tails: string[] = []
  for (let index = 0; index < text.length; index++) {
    if (['不', '不是', '不要', '不用', '不能', '不想', '不必', '别'].some(word => text.slice(0, index).trimEnd().endsWith(word))) continue
    const action = actions.find(word => text.startsWith(word, index))
    if (action) tails.push(text.slice(index + action.length))
  }
  return tails
}

export function readAppointmentChange(question: string, pending = false): AppointmentChange | undefined {
  if ((!pending && !trialAppointment.test(question)) || has(question, '退款', '退费')) return undefined
  for (const first of changes) {
    const other = first === '取消' ? ['改约', '改期'] : ['取消']
    if (actionTails(question, [first]).some(tail => ['还是', '或', '或者'].some(join =>
      tail.indexOf(join) <= 5 && near(tail, join, 5, ...other)))) return { action: 'clarify' }
  }
  const bare = stripTokens(question.replace(/[。！!？?]$/u, ''), ['想', '要', '就', '选'])
  const requestedTime = actionTails(question, ['改约', '改期', '改', '换'])
    .map(tail => slotPrefix(stripTokens(tail, ['成', '到', '为', '在']))).find(Boolean)
    || (pending && slotPrefix(bare) === bare ? bare : undefined)
  if (requestedTime || actionTails(question, reschedule).length) {
    return { action: 'reschedule', ...(requestedTime ? { requestedTime } : {}) }
  }
  if (actionTails(question, cancel).length) return { action: 'cancel' }
  if (has(question, '来不了', '不能来', '不能参加', '去不了', '赶不上', '赶不过来', '赶不过去', '到不了', '没法来', '没法到场', '没法参加')
    || near(question, '时间', 6, '冲突', '不合适', '不行')) return { action: 'clarify' }
}
