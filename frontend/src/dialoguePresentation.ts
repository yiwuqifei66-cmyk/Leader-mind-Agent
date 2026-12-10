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

export function formatReplyForCopy(answer: DisplayAnswer): string {
  if (answer.deliverable) return answer.deliverable.text
  const { steps } = replySections(answer)
  if (answer.kind === 'conversation') return steps.join('\n\n')
  const lines = [answer.title, ...steps.map((step, index) => `${index + 1}. ${step}`)]
  if (answer.followUp) lines.push('', '还需确认', answer.followUp)
  return lines.join('\n')
}
