import { features } from './features.js'
import { formatLabel, campusKey, campusMention } from './context.js'
import type { AgentContext } from './context.js'
import type { SearchMatch } from './retrieval.js'

export type EvidenceStep = { referenceId: string; quote: string }
export type DisplayEvidence = EvidenceStep & { displayText?: string }
type Approval = 'required' | 'direct'
export type ApprovalEvidence = EvidenceStep & { approval: Approval; allowsDirectBooking: boolean }

export function fitsKnownScope(context: AgentContext, hit: SearchMatch): boolean {
  const { campus, format } = hit.scope ?? {}
  if (campus?.kind === 'specific' && !campus.names.some((name) => context.campus &&
    (features().retrieval ? campusKey(name) === campusKey(context.campus) : name.trim() === context.campus))) return false
  return (format !== 'online' && format !== 'offline') || format === context.format
}

export function potentialApprovalScenarios(context: AgentContext, hit: SearchMatch) {
  const { campus, format } = hit.scope ?? {}
  const missingCampuses = !context.campus && campus?.kind === 'specific' ? campus.names.slice(0, 2) : [undefined]
  const missingFormat = !context.format && (format === 'online' || format === 'offline') ? format : undefined
  return missingCampuses.flatMap((missingCampus) => {
    if (!missingCampus && !missingFormat) return []
    const candidate = { ...context, campus: context.campus ?? missingCampus, format: context.format ?? missingFormat }
    return approvalSteps(candidate, hit).map((step) => ({ ...step, missingCampus, missingFormat,
      label: [candidate.campus, formatLabel(candidate.format), '试听'].filter(Boolean).join('') }))
  })
}

const sentenceSegmenter = new Intl.Segmenter('zh', { granularity: 'sentence' })
const paragraphs = (text: string) => text.split(/\n\s*\n/u)
const sentences = (text: string) => Array.from(sentenceSegmenter.segment(text), ({ segment }) => segment.trim()).filter(Boolean)

// An unidentified legacy source can support a general preparation step. A local
// clause with unknown scope still cannot be used, even when it names this campus.
function hasUnscopedQualifier(context: AgentContext, hit: SearchMatch, quote: string): boolean {
  const text = [hit.title, hit.section, quote].join('\n')
  const campusText = context.intent === 'trial_checklist'
    ? text.replace(/(?:核实|核对|确认|记录|查看|填写)(?:所在|适用|对应|拟预约)?校区/gu, '')
    : text
  const namedCampus = campusText.split('\n').map(campusMention).find(Boolean)
  const hasCampusScope = hit.scope?.campus?.kind === 'specific' || hit.scope?.campus?.kind === 'all'
  if (namedCampus && (!hasCampusScope || !context.campus ||
    (features().retrieval ? campusKey(namedCampus) !== campusKey(context.campus) : namedCampus !== context.campus))) return true
  const hasOnline = /线上/.test(text)
  const hasOffline = /线下/.test(text)
  const format = hit.scope?.format
  return hasOnline !== hasOffline && ((format === 'unknown' || !format)
    || (hasOnline ? context.format !== 'online' : context.format !== 'offline'))
}

const preparation = /核对|核实|确认|记录|了解|收集|准备|登记|填写|说明|交接|回复|保存|检查|询问|沟通|待确认/u
const appointmentChangeMaterial = /改约|改期|换(?:时间|时段|场次)|取消(?:试听|预约)|沟通话术|顾问示例/u
const bookingRecordCheck = /(?:场次|已(?:经)?(?:预约|约|占)(?:的)?(?:名额|人数)).{0,16}(?:预约记录|登记记录).{0,6}(?:为准|核实|核对)/u
const decision = /审批|批准|免审|无需审核|(?:直接|先)?(?:安排|预约|排课)前?不需要审核|直接(?:排|安排|预约)|(?:才能|方可|不得|不可|不能|必须|无需|需要|须|先)(?:先)?(?:排|安排|预约|审核)|审核(?:通过|后|完成)|提前\s*[\d一二三四五六七八九十两]+\s*(?:小时|天|分钟)/u
const exception = /仅限|只限|前提|除非|除外|例外|特殊|特批|但[是须需]|如果|如遇|否则|下列|以下情形|视情况|另有规定|不适用/u

export function preparationSteps(context: AgentContext, hit: SearchMatch): EvidenceStep[] {
  if (!fitsKnownScope(context, hit) || (hit.status !== 'reviewed' && hit.status !== 'sample')) return []
  if (hit.category === 'leader_script' && (context.intent !== 'method' || hit.section !== '核心话术')) return []
  const forApproval = context.intent === 'trial_rule'
  if (forApproval && appointmentChangeMaterial.test(`${hit.title} ${hit.section}`)) return []
  return paragraphs(hit.text).flatMap((paragraph) => {
    if (context.scene !== 'trial') return sentences(paragraph)
    if (forApproval && appointmentChangeMaterial.test(paragraph)) return []
    if (hasUnscopedQualifier(context, hit, paragraph) || (decision.test(paragraph) && exception.test(paragraph))) return []
    const isChecklist = context.intent === 'trial_checklist'
    return sentences(paragraph).filter((quote) => !decision.test(quote)
      && (preparation.test(quote) || (isChecklist && bookingRecordCheck.test(quote))))
  })
    .filter((quote) => quote.length <= 1_000)
    .map((quote) => ({ referenceId: hit.referenceId, quote }))
}

const required = /^(?:(?:必须|应当|应|需要|需|须|要|务必)?先(?:完成|通过)?(?:审批|审核)(?:再(?:安排|排|预约)(?:试听)?|[，,](?:审批|审核)?通过后(?:才能|才可|方可)(?:安排|排|预约)(?:试听)?)?|(?:审批|审核)通过后(?:才能|才可|方可)(?:安排|排|预约)(?:试听)?)$/u
const mustApprove = /^(?:必须|应当|应|需要|需|须|要)(?:完成|通过)?(?:审批|审核)$/u
const direct = /^(?:(?:不需要|不必|不用|无需|无须)(?:先|事先)?(?:审批|审核)(?:[，,]?(?:即可|可以|可)?(?:直接)?(?:安排|排|预约)(?:试听)?)?|(?:允许|可以|可|能)直接(?:安排|排|预约)(?:试听)?(?:[，,](?:不需要|不必|不用|无需|无须)(?:先|事先)?(?:审批|审核))?)$/u
const allowsBooking = /(?:直接|即可|可以|可)(?:安排|排|预约)/u

export function approvalSteps(context: AgentContext, hit: SearchMatch): ApprovalEvidence[] {
  const { campus, format } = hit.scope ?? {}
  if (context.intent !== 'trial_rule' || hit.category === 'leader_script' || hit.visibility === 'personal'
    || hit.status !== 'reviewed' || (features().retrieval && !hit.version?.trim()) || !fitsKnownScope(context, hit)
    || !campus || (campus.kind !== 'all' && campus.kind !== 'specific')
    || (format !== 'any' && format !== 'online' && format !== 'offline')
    || exception.test(hit.text)) return []

  // Only recognize explicit, standalone clauses. Leave exceptions and conditional
  // wording for human verification instead of silently dropping their qualifiers.
  return paragraphs(hit.text).flatMap(sentences).flatMap((quote) => {
    if (quote.length > 1_000 || hasUnscopedQualifier(context, hit, quote)) return []
    let clause = quote.replace(/\s+/gu, '').replace(/[。！？!?]$/u, '')
    if (context.campus && clause.startsWith(context.campus)) clause = clause.slice(context.campus.length)
    const form = formatLabel(context.format)
    if (form && clause.startsWith(form)) clause = clause.slice(form.length)
    const trialSubject = /^(?:预约|安排)?试听(?:预约|安排)?(前)?[，,:：]?/u
    if (!trialSubject.test(clause) && !/试听/.test(`${hit.section} ${clause}`)) return []
    const beforeTrial = Boolean(trialSubject.exec(clause)?.[1])
    clause = clause.replace(trialSubject, '')
    const approval = required.test(clause) || (beforeTrial && mustApprove.test(clause)) ? 'required'
      : direct.test(clause) ? 'direct' : undefined
    return approval ? [{ referenceId: hit.referenceId, quote, approval,
      allowsDirectBooking: approval === 'direct' && allowsBooking.test(clause) }] : []
  })
}
