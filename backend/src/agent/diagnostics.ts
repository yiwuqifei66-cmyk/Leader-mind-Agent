export function diagnosticVersions() {
  return { build: process.env.JIAOWU_BUILD_ID || 'structured-v1', prompt: 'tasks-claims-v1' }
}

export type Diagnose = (event: 'input' | 'tool' | 'evidence' | 'output', data: Record<string, unknown>) => void

export function runDiagnostics(runId: string, retryOf?: string, write: (json: string) => void = console.info): Diagnose {
  let stepIndex = 0
  return (event, data) => write(JSON.stringify({ runId, retryOf: retryOf ?? null, stepIndex: ++stepIndex, event, ...data }))
}
