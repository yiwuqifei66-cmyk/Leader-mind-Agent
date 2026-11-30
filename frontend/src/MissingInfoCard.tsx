import type { Clarification } from './workbenchApi'

const campus = { id: 'campus', label: '填写校区', fill: '校区：' }
const formats = [
  { id: 'online', label: '线上试听', fill: '线上试听' },
  { id: 'offline', label: '线下试听', fill: '线下试听' },
]
const knownPrompts = new Map<string, Clarification[]>([
  ['请补充校区，以及这次是线上还是线下试听。', [campus, ...formats]],
  ['请补充这次试听适用的校区。', [campus]],
  ['请补充这次试听是线上还是线下。', formats],
])

export function MissingInfoCard({ followUp, clarifications, onFill }: {
  followUp?: string
  clarifications?: Clarification[]
  onFill?: (text: string) => void
}) {
  const suggestions = clarifications ?? knownPrompts.get(followUp?.trim() ?? '') ?? []
  if (!followUp && (!onFill || suggestions.length === 0)) return null

  return (
    <div className="mt-3 rounded-lg border border-solid border-[var(--line)] bg-[var(--wash)] px-3 py-2.5">
      {followUp && <p className="m-0 text-sm text-[var(--ink)]">{followUp}</p>}
      {onFill && suggestions.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="补问快捷项">
          {suggestions.map(({ id, label, fill }) => (
            <button key={id} type="button" onClick={() => onFill(fill)}
              className="min-h-10 max-w-full rounded-lg border border-solid border-[var(--accent-outline)] bg-[var(--accent-wash)] px-2.5 py-1 text-left text-sm font-semibold text-[var(--accent-strong)] enabled:hover:border-[var(--accent-border)]">
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
