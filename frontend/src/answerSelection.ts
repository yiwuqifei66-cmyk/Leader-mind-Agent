import type { DisplayExchange } from './useWorkbench'

export function turnKey(exchange?: DisplayExchange) {
  return JSON.stringify([exchange?.id, exchange?.runId, exchange?.answer?.id])
}

export interface TurnSelection {
  conversation: string
  latest: string
  selected: string
}

export function selectTurn(conversation: string, exchanges: DisplayExchange[], selection: TurnSelection | null) {
  const latest = exchanges.at(-1)
  const pinned = selection?.conversation === conversation && selection.latest === turnKey(latest)
  const turn = pinned ? exchanges.find(item => turnKey(item) === selection.selected) : latest
  return turn?.status === 'completed' && !turn.retrying ? turn : undefined
}

export function panelLayout(width: number, historyWidth: number, referenceWidth: number) {
  const referenceDocked = width >= 1360 && width - 64 - referenceWidth - 8 >= 680
  const right = referenceDocked && referenceWidth ? referenceWidth + 8 : 0
  const historyDocked = width >= 1000 && width - 64 - right - historyWidth - 8 >= 680
  return { referenceDocked, historyDocked }
}
