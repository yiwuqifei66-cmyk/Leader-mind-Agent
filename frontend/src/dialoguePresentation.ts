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

export function formatReplyForCopy(answer: DisplayAnswer): string {
  if (answer.kind === 'conversation') return answer.steps.join('\n\n')
  const lines = [answer.title, ...answer.steps.map((step, index) => `${index + 1}. ${step}`)]
  if (answer.followUp) lines.push('', '还需确认', answer.followUp)
  return lines.join('\n')
}
