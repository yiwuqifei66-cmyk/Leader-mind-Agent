import type { DisplayAnswer, DisplayExchange } from './useWorkbench'

export function pendingClarification(exchanges: DisplayExchange[]): DisplayExchange | undefined {
  for (let index = exchanges.length - 1; index >= 0; index -= 1) {
    const exchange = exchanges[index]
    if (!exchange || exchange.status !== 'completed') return undefined
    if (exchange.answer?.kind === 'conversation' && exchange.answer.conversationMode === 'social') continue
    return exchange.answer?.kind === 'needs_more_info' ? exchange : undefined
  }
  return undefined
}

const legacyNoticeSteps = new Set([
  '以上依据含脱敏演示资料，办理时以教务确认的现行口径为准。',
  '以上含个人资料，仅供工作准备参考。',
])

export function replySections(answer: DisplayAnswer) {
  const notices = new Set(answer.notices?.map((notice) => notice.trim()))
  for (const step of answer.steps) {
    if (legacyNoticeSteps.has(step.trim())) notices.add(step.trim())
  }
  return {
    steps: answer.steps.filter((step) => !notices.has(step.trim())),
    notices: [...notices],
  }
}

export function externalReplySegments(answer: DisplayAnswer) {
  return (answer.segments ?? []).filter(
    (seg) => (seg.audience === 'parent' || seg.audience === 'student')
      && !(seg.sourceKind === 'internal_policy' && seg.verified === false)
      && Boolean(seg.text.trim()),
  )
}

export function hasStalePolicySegment(answer: DisplayAnswer): boolean {
  return Boolean(answer.segments?.some((seg) => seg.sourceKind === 'internal_policy' && seg.verified === false))
}

export function isSegmentedDisplayAnswer(answer: DisplayAnswer): boolean {
  const segs = answer.segments ?? []
  if (segs.length < 2) return false
  const sourceKinds = new Set(segs.map((seg) => seg.sourceKind))
  const audiences = new Set(segs.map((seg) => seg.audience))
  return sourceKinds.size > 1 || audiences.size > 1
}

export function isMixedInternalAndExternalReply(answer: DisplayAnswer): boolean {
  const segs = answer.segments ?? []
  if (!segs.length) return false
  const hasExternal = segs.some((seg) => seg.audience === 'parent' || seg.audience === 'student')
  const hasInternal = segs.some((seg) => seg.audience === 'internal')
  return hasExternal && hasInternal
}

export function isMixedSourceAnswer(answer: DisplayAnswer): boolean {
  if (answer.segments?.some((seg) => seg.sourceKind !== 'internal_policy')) {
    return answer.segments.some((seg) => seg.sourceKind === 'internal_policy') || answer.kind === 'answered'
  }
  if (answer.kind === 'answered' && (answer.webSources?.length ?? 0) > 0) return true
  if (answer.kind === 'answered' && answer.notices?.some((n) => n.includes('外部网络参考') || n.includes('非本机构内部规定'))) return true
  return false
}

export function hasAmbiguousLegacyMixedAudience(answer: DisplayAnswer): boolean {
  if (answer.segments?.length) return false
  if (answer.kind !== 'answered' || answer.deliverable?.kind === 'parent_message') return false
  return Boolean(answer.followUp?.startsWith('内部核对：'))
}

export function formatReplyForCopy(answer: DisplayAnswer): string {
  if (hasAmbiguousLegacyMixedAudience(answer)) return ''
  const external = externalReplySegments(answer)
  if (external.length > 0) {
    return external.map((seg) => seg.text.trim()).join('\n\n')
  }
  if (hasStalePolicySegment(answer)) return ''
  if (answer.deliverable) return answer.deliverable.text
  const { steps } = replySections(answer)
  if (answer.kind === 'conversation') return steps.join('\n\n')
  const lines = [answer.title, ...steps.map((step, index) => `${index + 1}. ${step}`)]
  if (answer.followUp) lines.push('', '还需确认', answer.followUp)
  return lines.join('\n')
}
