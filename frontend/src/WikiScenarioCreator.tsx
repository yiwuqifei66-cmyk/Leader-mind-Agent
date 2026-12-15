import { useCallback, useState } from 'react'
import { personalInputClass } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import { post, request } from './workbenchApi'

export type ScenarioSourceScope = {
  campus?: { kind: 'all' | 'unknown' } | { kind: 'specific'; names: string[] }
  format?: 'online' | 'offline' | 'any' | 'unknown'
}

export type ScenarioSourceCandidate = {
  documentId: string
  version: string
  passageId: string
  title: string
  section: string
  status: 'reviewed'
  scope?: ScenarioSourceScope
  text: string
}

type SourceSearchResponse = {
  items: ScenarioSourceCandidate[]
  total: number
  page: number
  pageSize: number
  hasMore: boolean
}

type CreatedDraftResponse = {
  id: string
  revision: number
  baseVersion: number
  page: { id: string; title: string }
}

const MAX_SELECTED = 6
const PAGE_SIZE = 10

const secondary = 'button-secondary personal-action'
const primary = 'button-primary personal-action'
const panel = 'grid min-w-0 gap-3 rounded-xl border border-solid border-[var(--line)] p-3 text-sm [overflow-wrap:anywhere]'
const muted = 'm-0 text-xs leading-relaxed text-[var(--subtle)]'
const prose = 'm-0 whitespace-pre-wrap leading-relaxed'

function sourceKey(source: Pick<ScenarioSourceCandidate, 'documentId' | 'version' | 'passageId'>): string {
  return `${source.documentId}\0${source.version}\0${source.passageId}`
}

export function formatScenarioScope(scope?: ScenarioSourceScope): string {
  if (!scope) return '未标注适用范围'
  const parts: string[] = []
  if (scope.campus?.kind === 'all') parts.push('全部校区')
  else if (scope.campus?.kind === 'specific') parts.push(scope.campus.names.join('、'))
  if (scope.format === 'online') parts.push('线上班')
  else if (scope.format === 'offline') parts.push('线下班')
  else if (scope.format === 'any') parts.push('线上/线下通用')
  return parts.join(' · ') || '未标注适用范围'
}

function scopeFingerprint(scope?: ScenarioSourceScope): string | null {
  if (!scope) return null
  if (scope.campus?.kind === 'unknown' || scope.format === 'unknown') return null
  const hasCampus = scope.campus?.kind === 'all'
    || (scope.campus?.kind === 'specific' && scope.campus.names.length > 0)
  const hasFormat = scope.format === 'online' || scope.format === 'offline' || scope.format === 'any'
  if (!hasCampus && !hasFormat) return null
  const campusPart = scope.campus?.kind === 'specific'
    ? 'specific:' + [...scope.campus.names].map(n => n.trim()).sort().join(',')
    : (scope.campus?.kind ?? 'unset')
  return `${campusPart}|${scope.format ?? 'unset'}`
}

function splitQuestions(text: string): string[] {
  return text.split(/[\n、，,]/u).map(item => item.trim()).filter(Boolean)
}

export function WikiScenarioCreator({
  modelAvailable,
  onCreated,
  onCancel,
}: {
  modelAvailable: boolean
  onCreated: (draftId: string, pageId: string) => void
  onCancel: () => void
}) {
  const task = usePersonalTask()
  const [queryInput, setQueryInput] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<ScenarioSourceCandidate[]>([])
  const [topic, setTopic] = useState('')
  const [questionsText, setQuestionsText] = useState('')

  const loadSources = useCallback((signal: AbortSignal) => {
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) })
    if (submittedQuery) params.set('q', submittedQuery)
    return request<SourceSearchResponse>('/api/wiki/scenario-sources?' + params.toString(), { signal })
  }, [page, submittedQuery])

  const sources = usePersonalResource(loadSources)
  const selectedKeys = new Set(selected.map(sourceKey))

  const scopeKeys = selected.map(item => scopeFingerprint(item.scope))
  const hasMissingScope = scopeKeys.some(key => key === null)
  const hasMixedScope = !hasMissingScope && new Set(scopeKeys).size > 1

  function toggleSource(candidate: ScenarioSourceCandidate) {
    const key = sourceKey(candidate)
    if (selectedKeys.has(key)) {
      setSelected(prev => prev.filter(item => sourceKey(item) !== key))
      return
    }
    if (selected.length >= MAX_SELECTED) return
    setSelected(prev => [...prev, candidate])
  }

  function submitSearch() {
    setPage(1)
    setSubmittedQuery(queryInput.trim())
  }

  function handleCreate() {
    if (!topic.trim() || !selected.length) return
    void task.run(async () => {
      const draft = await post<CreatedDraftResponse>('/api/wiki/scenarios', {
        topic: topic.trim(),
        sampleQuestions: splitQuestions(questionsText),
        sources: selected.map(({ documentId, version, passageId }) => ({ documentId, version, passageId })),
      })
      onCreated(draft.id, draft.page.id)
    })
  }

  const canSubmit = modelAvailable
    && !task.pending
    && Boolean(topic.trim())
    && selected.length > 0
    && selected.length <= MAX_SELECTED
    && !hasMissingScope
    && !hasMixedScope

  return <div className={panel}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>从原文创建跨文档场景草稿</strong>
      <button type="button" className={secondary} onClick={onCancel} disabled={task.pending}>返回审核列表</button>
    </div>
    <p className={muted}>
      仅列出已审核、现行有效的共享制度原文。先核对标题、章节、版本、适用范围与正文，勾选 1 至 6 段范围一致的原文后，显式点击生成草稿；生成结果不会自动发布。
    </p>
    {!modelAvailable && <p role="alert" className={muted}>当前未配置模型，暂无法从原文生成场景草稿。</p>}

    <div className="flex flex-wrap gap-2">
      <input
        aria-label="搜索可选制度原文"
        className={personalInputClass + ' flex-1'}
        placeholder="输入关键词筛选制度标题、章节或正文"
        value={queryInput}
        onChange={e => setQueryInput(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitSearch() } }}
      />
      <button type="button" className={secondary} onClick={submitSearch}>搜索原文</button>
      {submittedQuery && <button type="button" className={secondary} onClick={() => {
        setQueryInput(''); setSubmittedQuery(''); setPage(1)
      }}>清空</button>}
    </div>

    {sources.error && <span role="alert">{sources.error}</span>}
    {sources.loading && <p role="status" className={muted}>正在读取可选原文…</p>}

    {sources.data && <div className="grid gap-2">
      <p className={muted}>
        共 {sources.data.total} 段可选原文 · 第 {sources.data.page} 页 · 已选 {selected.length} / {MAX_SELECTED} 段
      </p>
      {!sources.data.items.length && <p className={muted}>未找到符合条件的已审核共享制度原文。</p>}
      <div className="grid max-h-72 gap-2 overflow-auto">
        {sources.data.items.map(item => {
          const key = sourceKey(item)
          const checked = selectedKeys.has(key)
          const disabled = !checked && selected.length >= MAX_SELECTED
          return <div key={key} className={panel}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled || task.pending}
                  onChange={() => toggleSource(item)}
                />
                <span>{item.title} · {item.section}</span>
              </label>
              <span className={muted}>
                已审核 · {item.version} / {item.passageId} · {formatScenarioScope(item.scope)}
              </span>
            </div>
            <p className={prose}>{item.text}</p>
          </div>
        })}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={secondary} disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>
          上一页
        </button>
        <button type="button" className={secondary} disabled={!sources.data.hasMore} onClick={() => setPage(p => p + 1)}>
          下一页
        </button>
      </div>
    </div>}

    {selected.length > 0 && <div className={panel}>
      <strong>已选原文 · {selected.length} 段</strong>
      {selected.map((item, index) => <div key={sourceKey(item)} className="flex flex-wrap items-center justify-between gap-2">
        <span className={muted}>
          [S{index + 1}] {item.title} · {item.section}（{item.documentId} / {item.version} / {item.passageId} · {formatScenarioScope(item.scope)}）
        </span>
        <button type="button" className={secondary} disabled={task.pending} onClick={() => toggleSource(item)}>移除</button>
      </div>)}
      {hasMissingScope && <span role="alert">所选原文包含未标注明确适用范围的片段，请先移除或补齐适用范围。</span>}
      {hasMixedScope && <span role="alert">所选原文适用范围不一致，首版仅支持组合适用范围完全相同的制度原文。</span>}
    </div>}

    <label>
      场景主题
      <input
        className={personalInputClass}
        placeholder="例如：线上班口语测评次数与费用说明"
        value={topic}
        disabled={task.pending}
        onChange={e => setTopic(e.target.value)}
      />
    </label>
    <label>
      典型问法（可选，换行或顿号分隔）
      <textarea
        className={personalInputClass}
        rows={3}
        placeholder="例如：线上班每学期几次口语测评，学费包含测评费吗？"
        value={questionsText}
        disabled={task.pending}
        onChange={e => setQuestionsText(e.target.value)}
      />
    </label>

    {task.error && <span role="alert">{task.error}</span>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className={primary} disabled={!canSubmit} onClick={handleCreate}>
        {task.pending ? '正在生成草稿…' : '生成场景草稿'}
      </button>
      <button type="button" className={secondary} disabled={task.pending} onClick={onCancel}>取消</button>
    </div>
  </div>
}
