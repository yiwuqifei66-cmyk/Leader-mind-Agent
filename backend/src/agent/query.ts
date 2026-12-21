import { has, words } from './terms.js'
import type { AgentContext } from './context.js'
import { topics, type Diagnose } from './diagnostics.js'
import { features } from './features.js'

const trial = words('试听', '试课', '体验课', '公开课')
const online = words('线上', '在线', '远程', '网络课')
const otherBusiness = [['报名', '报班'], ['缴费', '收款', '付款', '支付'], ['退款', '退费', '退还']]
function booking(text: string) {
  return has(text, '直接安排', '直接约', '直接排', '直接预约', '直约', '先审', '免审')
    || (has(text, '预约', '约课', '排课') && has(text, '审批', '审核'))
}

export function protectQuery(context: AgentContext, candidate: string, diagnose?: Diagnose): string {
  if (!features().rewrite || context.format !== 'online' || context.action === 'switch' || context.intent === 'actual_record' || context.appointmentChange
    || !trial.test(context.topicQuestion) || !(context.asksWhetherCanBook || booking(context.topicQuestion))) return candidate
  const request = context.topicQuestion + ' ' + context.question
  const drift = otherBusiness.some(business => has(candidate, ...business) && !has(request, ...business))
  const complete = online.test(candidate) && trial.test(candidate) && booking(candidate)
  if (!drift && complete) return candidate
  const canonical = [context.campus, '线上试听能否直接安排 预约前是否必须审核',
    context.unverifiedUniformity ? '各校区审核标准是否一致' : ''].filter(Boolean).join(' ')
  const query = drift ? [canonical, ...otherBusiness.flatMap(pattern => pattern.find(term => request.includes(term)) ?? [])].join(' ') : candidate + ' ' + canonical
  diagnose?.('tool', { reason: drift ? 'topic_drift' : 'restore_goal', proposal: topics(candidate), terms: topics(query) })
  return query
}
