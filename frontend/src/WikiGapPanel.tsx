import { useCallback, useMemo, useState } from 'react'
import { personalInputClass } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import { post, request } from './workbenchApi'

export type WikiGapStatus = 'pending' | 'confirmed' | 'resolved' | 'dismissed'
export type WikiGapAction = 'confirm' | 'resolve' | 'dismiss'

export type WikiGapItem = {
  id: string
  topic: string
  topicLabel: string
  gapType: string
  gapTypeLabel: string
  scope: string
  scopeLabel: string
  count: number
  lastSeenAt: string
  status: WikiGapStatus
  revision: number
  updatedAt: string
}

type WikiGapListResponse = {
  items: WikiGapItem[]
}

type StatusFilter = 'all' | WikiGapStatus
type MinCountFilter = '1' | '2' | '3' | '5'
type RecentDaysFilter = 'all' | '7' | '30'
type SortOption = 'recent' | 'count'

const panel = 'grid min-w-0 gap-3 rounded-xl border border-solid border-[var(--line)] p-3 text-sm [overflow-wrap:anywhere]'
const card = 'grid min-w-0 gap-2 rounded-lg border border-solid border-[var(--line)] p-3 text-sm [overflow-wrap:anywhere]'
const muted = 'm-0 text-xs leading-relaxed text-[var(--subtle)]'
const secondary = 'button-secondary personal-action'
const primary = 'button-primary personal-action'

const statusLabels: Record<WikiGapStatus, string> = {
  pending: '待处理',
  confirmed: '已确认',
  resolved: '已解决',
  dismissed: '已忽略',
}

const statusTone: Record<WikiGapStatus, string> = {
  pending: 'bg-amber-500/15 text-amber-800',
  confirmed: 'bg-sky-500/15 text-sky-800',
  resolved: 'bg-emerald-500/15 text-emerald-800',
  dismissed: 'bg-neutral-500/15 text-[var(--subtle)]',
}

const actionSuccessMessages: Record<WikiGapAction, string> = {
  confirm: '已确认为知识缺口。',
  resolve: '已标记为已解决。',
  dismiss: '已忽略该缺口记录。',
}

function formatRecentDate(iso: string): string {
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return iso
  const date = new Date(parsed)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${year}-${month}-${day} ${hours}:${minutes}`
}

export function WikiGapPanel() {
  const loadGaps = useCallback(
    (signal: AbortSignal) => request<WikiGapListResponse>('/api/wiki/gaps', { signal, cache: 'no-store' }),
    [],
  )
  const { data, error, loading, reload } = usePersonalResource(loadGaps)
  const task = usePersonalTask()

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [minCount, setMinCount] = useState<MinCountFilter>('1')
  const [recentDays, setRecentDays] = useState<RecentDaysFilter>('all')
  const [sortBy, setSortBy] = useState<SortOption>('recent')

  const items = data?.items ?? []

  const counts = useMemo(() => {
    const summary: Record<WikiGapStatus, number> = {
      pending: 0,
      confirmed: 0,
      resolved: 0,
      dismissed: 0,
    }
    for (const item of items) {
      summary[item.status] += 1
    }
    return summary
  }, [items])

  const filteredItems = useMemo(() => {
    const minOccurrences = Number(minCount)
    const now = Date.now()
    const cutoff = recentDays === 'all' ? undefined : now - Number(recentDays) * 24 * 60 * 60 * 1000

    const matched = items.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false
      if (item.count < minOccurrences) return false
      if (cutoff !== undefined) {
        const seenAt = Date.parse(item.lastSeenAt)
        if (!Number.isFinite(seenAt) || seenAt < cutoff) return false
      }
      return true
    })

    return [...matched].sort((left, right) => {
      if (sortBy === 'count') {
        if (right.count !== left.count) return right.count - left.count
        return right.lastSeenAt.localeCompare(left.lastSeenAt) || left.id.localeCompare(right.id)
      }
      const timeDiff = right.lastSeenAt.localeCompare(left.lastSeenAt)
      if (timeDiff !== 0) return timeDiff
      if (right.count !== left.count) return right.count - left.count
      return left.id.localeCompare(right.id)
    })
  }, [items, statusFilter, minCount, recentDays, sortBy])

  function decide(item: WikiGapItem, action: WikiGapAction) {
    void task.run(async () => {
      await post<WikiGapItem>(`/api/wiki/gaps/${encodeURIComponent(item.id)}/decision`, {
        revision: item.revision,
        action,
      })
      reload()
    }, actionSuccessMessages[action])
  }

  return (
    <section aria-labelledby="wiki-gaps-heading" className={panel}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid gap-1">
          <h3 id="wiki-gaps-heading" className="m-0 text-base font-semibold">
            知识缺口
          </h3>
          <p className={muted}>
            待处理 {counts.pending} · 已确认 {counts.confirmed} · 已解决 {counts.resolved} · 已忽略 {counts.dismissed}
          </p>
        </div>
        <button
          type="button"
          className={secondary}
          disabled={loading || task.pending}
          onClick={() => {
            task.clearError()
            reload()
          }}
        >
          刷新
        </button>
      </div>

      <p className={muted}>
        仅基于已完成问答被动聚合受控主题、缺口类型与适用范围，不保存原问题、对话、身份、回答或私人反馈正文；无主动 AI 缺口巡检。
      </p>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4" role="group" aria-label="知识缺口筛选与排序">
        <label htmlFor="wiki-gap-status-filter" className="grid gap-1 text-xs text-[var(--subtle)]">
          状态筛选
          <select
            id="wiki-gap-status-filter"
            className={personalInputClass}
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
          >
            <option value="all">全部状态</option>
            <option value="pending">待处理</option>
            <option value="confirmed">已确认</option>
            <option value="resolved">已解决</option>
            <option value="dismissed">已忽略</option>
          </select>
        </label>

        <label htmlFor="wiki-gap-count-filter" className="grid gap-1 text-xs text-[var(--subtle)]">
          出现频次
          <select
            id="wiki-gap-count-filter"
            className={personalInputClass}
            value={minCount}
            onChange={(event) => setMinCount(event.target.value as MinCountFilter)}
          >
            <option value="1">全部频次（≥ 1 次）</option>
            <option value="2">高频（≥ 2 次）</option>
            <option value="3">高频（≥ 3 次）</option>
            <option value="5">高频（≥ 5 次）</option>
          </select>
        </label>

        <label htmlFor="wiki-gap-recent-filter" className="grid gap-1 text-xs text-[var(--subtle)]">
          最近出现时间
          <select
            id="wiki-gap-recent-filter"
            className={personalInputClass}
            value={recentDays}
            onChange={(event) => setRecentDays(event.target.value as RecentDaysFilter)}
          >
            <option value="all">全部时间</option>
            <option value="7">近 7 天</option>
            <option value="30">近 30 天</option>
          </select>
        </label>

        <label htmlFor="wiki-gap-sort" className="grid gap-1 text-xs text-[var(--subtle)]">
          排序方式
          <select
            id="wiki-gap-sort"
            className={personalInputClass}
            value={sortBy}
            onChange={(event) => setSortBy(event.target.value as SortOption)}
          >
            <option value="recent">按最近时间（最新优先）</option>
            <option value="count">按出现频次（最高优先）</option>
          </select>
        </label>
      </div>

      {loading && <p role="status" aria-live="polite" className={muted}>正在读取知识缺口…</p>}
      {(error || task.error) && (
        <p role="alert" className="m-0 text-xs text-red-700">
          {task.error || error}
        </p>
      )}
      {task.notice && (
        <p role="status" aria-live="polite" className="m-0 text-xs text-emerald-700">
          {task.notice}
        </p>
      )}

      {!loading && items.length === 0 && !error && (
        <p className={muted}>暂无知识缺口记录。</p>
      )}

      {!loading && items.length > 0 && filteredItems.length === 0 && (
        <p className={muted}>当前筛选条件下无匹配的知识缺口。</p>
      )}

      {filteredItems.length > 0 && (
        <ul className="m-0 grid list-none gap-2 p-0" aria-label="知识缺口列表">
          {filteredItems.map((item) => (
            <li key={item.id} className={card}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{item.topicLabel}</strong>
                  <span className="rounded px-1.5 py-0.5 text-xs bg-[var(--panel-subtle,rgba(128,128,128,0.1))]">
                    {item.gapTypeLabel}
                  </span>
                  <span className="rounded px-1.5 py-0.5 text-xs bg-[var(--panel-subtle,rgba(128,128,128,0.1))]">
                    {item.scopeLabel}
                  </span>
                  <span className={`rounded px-1.5 py-0.5 text-xs ${statusTone[item.status]}`}>
                    {statusLabels[item.status]}
                  </span>
                </div>
                <span className="text-xs font-medium">出现 {item.count} 次</span>
              </div>

              <p className={muted}>
                最近出现：{formatRecentDate(item.lastSeenAt)} · 版本 v{item.revision}
              </p>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={item.status === 'pending' ? primary : secondary}
                  disabled={task.pending || item.status === 'confirmed'}
                  aria-label={`确认缺口：${item.topicLabel}（${item.gapTypeLabel}）`}
                  onClick={() => decide(item, 'confirm')}
                >
                  确认缺口
                </button>
                <button
                  type="button"
                  className={secondary}
                  disabled={task.pending || item.status === 'resolved'}
                  aria-label={`标记已解决：${item.topicLabel}（${item.gapTypeLabel}）`}
                  onClick={() => decide(item, 'resolve')}
                >
                  标记已解决
                </button>
                <button
                  type="button"
                  className={secondary}
                  disabled={task.pending || item.status === 'dismissed'}
                  aria-label={`忽略缺口：${item.topicLabel}（${item.gapTypeLabel}）`}
                  onClick={() => decide(item, 'dismiss')}
                >
                  忽略
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
