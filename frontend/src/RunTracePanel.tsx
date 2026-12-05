import { ChevronDown } from 'lucide-react'
import { traceLabels } from './workbenchApi'
import type { RunTraceStep } from './workbenchApi'

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

export function RunTracePanel({ steps }: { steps: RunTraceStep[] }) {
  return (
    <details className="answer-trace group">
      <summary className="marker:content-none [&::-webkit-details-marker]:hidden">
        <ChevronDown size={15} aria-hidden="true" className="shrink-0 group-open:rotate-180" />
        查看处理过程
      </summary>
      <ol className="answer-trace-steps" role="list" aria-label="公开运行步骤">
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
