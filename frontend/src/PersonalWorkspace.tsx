import type { ReactNode } from 'react'

export function WorkspaceSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-solid border-[var(--line)] bg-[var(--paper)] px-3.5 py-3">
      <h2 className="m-0 mb-2 text-sm font-semibold">{title}</h2>
      {children}
    </section>
  )
}

export function WorkspaceStatus({ error, notice, onRetry }: { error?: string; notice?: string; onRetry?: () => void }) {
  if (error) return (
    <div className="flex flex-wrap items-center gap-2 py-1.5 text-sm text-[var(--warning)]" role="alert">
      <span>{error}</span>{onRetry && <button type="button" className="button-secondary personal-action" onClick={onRetry}>重新加载</button>}
    </div>
  )
  return notice ? <p className="m-0 py-1.5 text-sm text-[var(--subtle)]" role="status">{notice}</p> : null
}

export const personalInputClass = 'w-full min-w-0 rounded-lg border border-solid border-[var(--line-strong)] bg-[var(--canvas)] px-2.5 py-2 text-sm'

export function displayPersonalDate(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
}
