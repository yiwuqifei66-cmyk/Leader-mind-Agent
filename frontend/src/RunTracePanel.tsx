import { ChevronDown } from 'lucide-react'
import { traceLabels } from './workbenchApi'
import type { RunTraceStep } from './workbenchApi'

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

export function RunTracePanel({ steps = [], running, showFallback }: {
  steps?: RunTraceStep[]; running: boolean; showFallback: boolean
}) {
  const latest = steps.at(-1)
  const pulse = running && <span className="size-1.5 shrink-0 rounded-full bg-[var(--accent-strong)] motion-safe:animate-pulse" aria-hidden="true" />

  if (!latest) {
    if (!running || !showFallback) return null
    return (
      <p className="m-0 mb-3 flex items-center gap-2 text-xs text-[var(--subtle)]">
        {pulse}<span>回答生成中</span>
      </p>
    )
  }

  return (
    <details className="group mb-3 rounded-lg border border-solid border-[var(--line)] bg-[var(--wash)] text-xs text-[var(--subtle)]">
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-lg px-2.5 marker:content-none [&::-webkit-details-marker]:hidden">
        {pulse}
        <span className="shrink-0 rounded bg-[var(--sidebar)] px-1.5 py-0.5 font-semibold">运行轨迹</span>
        <span className="min-w-0 font-semibold text-[var(--ink)]" aria-live="polite">{traceLabels[latest.phase]}</span>
        <ChevronDown size={14} aria-hidden="true" className="ml-auto shrink-0 group-open:rotate-180" />
      </summary>
      <ol className="mx-2.5 mt-0 mb-2 grid list-none gap-1.5 border-0 border-t border-solid border-[var(--line)] px-0 pt-2" aria-label="公开运行步骤">
        {steps.map((step) => (
          <li key={step.stepIndex} className="flex items-start gap-2">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--accent-border)]" aria-hidden="true" />
            <span className="min-w-0 text-[var(--ink)]">{traceLabels[step.phase]}</span>
            <time dateTime={step.at} className="ml-auto shrink-0 tabular-nums">{clock.format(new Date(step.at))}</time>
          </li>
        ))}
      </ol>
    </details>
  )
}
