import type { SearchMatch } from './retrieval.js'

export type Diagnose = (event: 'input' | 'tool' | 'evidence' | 'output', data: Record<string, unknown>) => void

export function runDiagnostics(runId: string, retryOf?: string, write: (json: string) => void = console.info): Diagnose {
  let stepIndex = 0
  return (event, data) => write(JSON.stringify({ runId, retryOf: retryOf ?? null, stepIndex: ++stepIndex, event, ...data }))
}

export function topics(value: string) {
  return ['线上', '线下', '试听', '审核', '审批', '预约', '报名', '退费', '退款', '到账'].filter(term => value.includes(term))
}

export function fragments(matches: Iterable<SearchMatch>) {
  return Array.from(matches, ({ documentId, passageId, version, status }) => ({ documentId, passageId, version, status }))
}

export type GuardHit = { rule: string; field: string; sentence: number; crossSentence: boolean }
