import type { SearchMatch } from './retrieval.js'
import { features } from './features.js'

export function diagnosticVersions() {
  return features().diagnostics ? { build: process.env.JIAOWU_BUILD_ID || 'jiaowu-p3.1', prompt: 'knowledge-loop-p2.1' }
    : { build: 'unknown', prompt: 'unknown' }
}


export type Diagnose = (event: 'input' | 'tool' | 'evidence' | 'output', data: Record<string, unknown>) => void

export function runDiagnostics(runId: string, retryOf?: string, write: (json: string) => void = console.info): Diagnose {
  let stepIndex = 0
  return (event, data) => write(JSON.stringify({ runId, retryOf: retryOf ?? null, stepIndex: ++stepIndex, event, ...data }))
}

export function topics(value: string) {
  return ['线上', '线下', '试听', '审核', '审批', '预约', '直接安排', '收款', '缴费', '付款', '报名', '退费', '退款', '到账'].filter(term => value.includes(term))
}

export function fragments(matches: Iterable<SearchMatch>) {
  return Array.from(matches, ({ documentId, passageId, version, status }) => ({ documentId, passageId, version, status }))
}

export type GuardHit = { rule: string; field: string; sentence: number; crossSentence: boolean }
