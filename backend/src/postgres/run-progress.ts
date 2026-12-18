import type { RunTraceStep, TracePhase } from '../contracts.js'
import type { PostgresWorkbench, SubmitResult } from './workbench.js'

// The reply sequence belongs to verified output. Progress uses independent
// monotonic lengths so reconnecting clients can replace their whole snapshot.
export function runProgress(store: PostgresWorkbench, owner: string, job: SubmitResult) {
  const trace: RunTraceStep[] = []
  let thinking = ''
  let capped = false
  let dirty = false
  let done = false
  let failure: unknown
  let timer: NodeJS.Timeout | undefined
  let pending = Promise.resolve()

  function flush() {
    if (!dirty || failure) return
    dirty = false
    const steps = trace.slice()
    const text = thinking
    pending = pending.then(async () => {
      if (!failure) await store.saveProgress(owner, job.runId, job.sequence, steps, text)
    }).catch(error => { failure = error })
  }

  function schedule() {
    dirty = true
    timer ??= setTimeout(() => {
      timer = undefined
      flush()
    }, 250)
  }

  function phase(value: TracePhase) {
    if (done || value === trace.at(-1)?.phase) return
    trace.push({ phase: value, stepIndex: trace.length + 1, at: new Date().toISOString() })
    schedule()
  }

  function append(delta: string) {
    if (done || !delta || capped) return
    const limit = 8000 - thinking.length
    let end = Math.min(delta.length, limit)
    if (end === limit) {
      capped = true
      if (end && /[\uD800-\uDBFF]/u.test(delta.charAt(end - 1))) end--
    }
    if (!end) return
    thinking += delta.slice(0, end)
    schedule()
  }

  async function finish() {
    done = true
    clearTimeout(timer)
    flush()
    await pending
    if (failure) throw failure
  }
  return { phase, append, finish }
}
