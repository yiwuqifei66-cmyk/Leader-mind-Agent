export type AffectedSourceRef = {
  documentId: string
  version: string
  passageId?: string
  oldVersion?: string
  oldPassageId?: string
  title?: string
  section?: string
  changeType: 'replaced' | 'withdrawn' | 'added'
}

export type MaintenanceTaskView = {
  id: string
  kind: 'source_revision' | 'related_suggestion'
  pageId: string
  pageVersion: number
  triggerDocumentId: string
  triggerVersion: string
  status: 'pending' | 'running' | 'done' | 'failed' | 'manual_required'
  reason: string | null
  affectedSources: AffectedSourceRef[]
  conflicts: string[]
  draftId: string | null
  attempts: number
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export type MaintenanceSnapshot = {
  enabled: boolean
  running: boolean
  activeTaskId: string | null
  counts: {
    pending: number
    running: number
    done: number
    failed: number
    manualRequired: number
  }
  tasks: MaintenanceTaskView[]
}

export type MaintenanceScanResult = {
  enqueued: number
  coalesced: number
  skipped: number
  pendingCount: number
}

type DiffLine = { kind: 'same' | 'removed' | 'added'; text: string }

const panel = 'grid min-w-0 gap-3 rounded-xl border border-solid border-[var(--line)] p-3 text-sm [overflow-wrap:anywhere]'
const muted = 'm-0 text-xs leading-relaxed text-[var(--subtle)]'
const secondary = 'button-secondary personal-action'

const kindLabels: Record<MaintenanceTaskView['kind'], string> = {
  source_revision: '原文换版修订',
  related_suggestion: '新增关联建议',
}

const changeLabels: Record<AffectedSourceRef['changeType'], string> = {
  replaced: '换版',
  withdrawn: '撤回',
  added: '新增',
}

function statusLabel(task: MaintenanceTaskView): string {
  if (task.status === 'pending') return '待处理'
  if (task.status === 'running') return '处理中'
  if (task.status === 'manual_required') return '待人工处理'
  if (task.status === 'failed') return '失败'
  return task.draftId ? '已生成草稿' : '无需修改'
}

export function computeBodyDiff(before: string, after: string): DiffLine[] {
  const left = before.split(/\r?\n/u)
  const right = after.split(/\r?\n/u)
  const m = left.length
  const n = right.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))

  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!
    const nextRow = dp[i + 1]!
    for (let j = n - 1; j >= 0; j -= 1) {
      row[j] = left[i] === right[j]
        ? (nextRow[j + 1] ?? 0) + 1
        : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0)
    }
  }

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (left[i] === right[j]) {
      lines.push({ kind: 'same', text: left[i]! })
      i += 1
      j += 1
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      lines.push({ kind: 'removed', text: left[i]! })
      i += 1
    } else {
      lines.push({ kind: 'added', text: right[j]! })
      j += 1
    }
  }
  while (i < m) {
    lines.push({ kind: 'removed', text: left[i]! })
    i += 1
  }
  while (j < n) {
    lines.push({ kind: 'added', text: right[j]! })
    j += 1
  }
  return lines
}

export function BodyDiffView({
  beforeTitle,
  afterTitle,
  beforeBody,
  afterBody,
  beforeVersion,
}: {
  beforeTitle: string
  afterTitle: string
  beforeBody: string
  afterBody: string
  beforeVersion: number
}) {
  const diffLines = computeBodyDiff(beforeBody, afterBody)
  const hasTitleChange = beforeTitle !== afterTitle
  const hasBodyChange = diffLines.some(line => line.kind !== 'same')
  return <details open>
    <summary>前后对照（对比已发布第 {beforeVersion} 版）</summary>
    <div className={panel + ' mt-2'}>
      {hasTitleChange && <div className="grid gap-1 text-xs">
        <p className="m-0 text-[var(--warning)]">- 标题：{beforeTitle}</p>
        <p className="m-0 text-[var(--success)]">+ 标题：{afterTitle}</p>
      </div>}
      {!hasTitleChange && !hasBodyChange
        ? <p className={muted}>当前草稿正文与已发布第 {beforeVersion} 版一致。</p>
        : <div className="grid gap-0.5 font-mono text-xs leading-relaxed">
          {diffLines.map((entry, idx) => {
            const prefix = entry.kind === 'removed' ? '- ' : entry.kind === 'added' ? '+ ' : '  '
            const tone = entry.kind === 'removed'
              ? 'bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] text-[var(--warning)]'
              : entry.kind === 'added'
                ? 'bg-[var(--success-wash)] text-[var(--success)]'
                : 'text-[var(--subtle)]'
            return <div key={idx} className={'whitespace-pre-wrap rounded px-1.5 py-0.5 ' + tone}>
              {prefix}{entry.text || ' '}
            </div>
          })}
        </div>}
    </div>
  </details>
}

export function WikiMaintenancePanel({
  maintenance,
  pendingDraftIds,
  busy,
  onTriggerScan,
  onOpenDraft,
}: {
  maintenance: MaintenanceSnapshot
  pendingDraftIds: ReadonlySet<string>
  busy: boolean
  onTriggerScan: () => void
  onOpenDraft: (pageId: string) => void
}) {
  const { counts, tasks, enabled, running } = maintenance
  const totalAttention = counts.pending + counts.running + counts.manualRequired + counts.failed

  return <details open={enabled && (tasks.length > 0 || totalAttention > 0)}>
    <summary>
      场景增量维护 · {enabled ? (running ? '执行中' : '已启用') : '已关闭'}
      {' '}（待处理 {counts.pending} · 待人工 {counts.manualRequired} · 失败 {counts.failed} · 已完成 {counts.done}）
    </summary>
    <div className={panel + ' mt-2'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={muted}>
          {enabled
            ? '仅维护已发布的结构化场景页；模型只生成带原文摘句的修订草稿，保留未受影响的人工编辑，绝不自动发布。'
            : '后台自动维护开关（WORKBENCH_WIKI_MAINTENANCE_ENABLED）当前关闭；保留历史维护记录与回退能力。'}
        </p>
        <button
          type="button"
          className={secondary}
          disabled={!enabled || busy}
          onClick={onTriggerScan}
        >
          触发维护巡检
        </button>
      </div>
      {!tasks.length && <p className={muted}>暂无维护任务记录。</p>}
      {tasks.length > 0 && <div className="grid max-h-72 gap-2 overflow-auto">
        {tasks.map(task => {
          const canOpenDraft = Boolean(task.draftId && pendingDraftIds.has(task.draftId))
          return <div key={task.id} className={panel}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>
                {kindLabels[task.kind]} · {statusLabel(task)}
              </strong>
              <span className={muted}>
                {task.pageId}（基于第 {task.pageVersion} 版）· 触发：{task.triggerDocumentId}@{task.triggerVersion}
              </span>
            </div>
            {task.reason && <p className={task.status === 'failed' || task.status === 'manual_required' ? 'm-0 text-xs text-amber-700' : muted}>
              {task.reason}
            </p>}
            {task.affectedSources.length > 0 && <div className="grid gap-1">
              <span className={muted}>影响依据：</span>
              {task.affectedSources.map((src, idx) => <span key={idx} className={muted}>
                [{changeLabels[src.changeType]}] {src.title ? `${src.title} · ` : ''}{src.documentId}
                {src.oldVersion ? `（${src.oldVersion}${src.oldPassageId ? `#${src.oldPassageId}` : ''} → ${src.version}${src.passageId ? `#${src.passageId}` : ''}）`
                  : `@${src.version}${src.passageId ? `#${src.passageId}` : ''}`}
                {src.section ? ` · ${src.section}` : ''}
              </span>)}
            </div>}
            {task.conflicts.length > 0 && <div className="grid gap-1">
              <span className={muted}>冲突 / 缺项：</span>
              {task.conflicts.map((conflict, idx) => <p key={idx} className="m-0 text-xs text-amber-700">
                - {conflict}
              </p>)}
            </div>}
            {canOpenDraft && <div className="flex flex-wrap gap-2">
              <button type="button" className={secondary} onClick={() => onOpenDraft(task.pageId)}>
                查看草稿
              </button>
            </div>}
          </div>
        })}
      </div>}
    </div>
  </details>
}
