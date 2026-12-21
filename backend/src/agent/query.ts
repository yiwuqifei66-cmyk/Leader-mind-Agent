import type { AgentContext } from './context.js'
import { topics, type Diagnose } from './diagnostics.js'
import { features } from './features.js'

const trial = /试听|试课|体验课|公开课/u
const online = /线上|在线|远程|网络课/u
const booking = /直接(?:安排|约|排|预约)|直约|先审|免审|(?:预约|约课|排课).{0,6}(?:审批|审核)|(?:审批|审核).{0,6}(?:预约|约课|排课)/u
const otherBusiness = [/报名|报班/u, /缴费|收款|付款|支付/u, /退款|退费|退还/u]

export function protectQuery(context: AgentContext, candidate: string, diagnose?: Diagnose): string {
  if (!features().rewrite || context.format !== 'online' || context.action === 'switch' || context.intent === 'actual_record' || context.appointmentChange
    || !trial.test(context.topicQuestion) || !(context.asksWhetherCanBook || booking.test(context.topicQuestion))) return candidate
  const request = context.topicQuestion + ' ' + context.question
  const drift = otherBusiness.some(business => business.test(candidate) && !business.test(request))
  const complete = online.test(candidate) && trial.test(candidate) && booking.test(candidate)
  if (!drift && complete) return candidate
  const canonical = [context.campus, '线上试听能否直接安排 预约前是否必须审核',
    context.unverifiedUniformity ? '各校区审核标准是否一致' : ''].filter(Boolean).join(' ')
  const query = drift ? [canonical, ...otherBusiness.flatMap(pattern => request.match(pattern)?.[0] ?? [])].join(' ') : candidate + ' ' + canonical
  diagnose?.('tool', { reason: drift ? 'topic_drift' : 'restore_goal', proposal: topics(candidate), terms: topics(query) })
  return query
}
