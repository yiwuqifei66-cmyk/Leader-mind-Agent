import { navigateReview, reviewLeave, reviewTarget } from './reviewNavigation'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { BookOpenCheck, ChevronDown, FileText, RefreshCw, Search, Plus } from 'lucide-react'
import { personalInputClass } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import {
  BodyDiffView,
  WikiMaintenancePanel,
  type MaintenanceScanResult,
  type MaintenanceSnapshot,
} from './WikiMaintenancePanel'
import { WikiCatalogPanel } from './WikiCatalogPanel'
import { WikiGapPanel } from './WikiGapPanel'
import { WikiSourceReader } from './WikiSourceReader'
import { isNumberedPolicy, policyMarkerIssue } from '../../backend/src/policy-markers'
import { traceProblem, type Trace } from './wikiTrace'
import { WikiScenarioCreator } from './WikiScenarioCreator'
import { post, request } from './workbenchApi'

type Source = { documentId: string; version: string; passageId: string }
type Page = { id: string; title: string; body: string; kind: keyof typeof kinds; aliases: string[]; links: string[]; sources: Source[] }
type Published = Page & { version: number; stale: boolean }
type Draft = { id: string; revision: number; baseVersion: number; page: Page }
type Suggestion = Pick<Page, 'body' | 'aliases' | 'links'> & { issues: string[] }
type Review = {
  capabilities?: { canScan: boolean; autoReviewEnabled: boolean; canRetry: boolean }
  drafts: Draft[]
  pages: Published[]
  issues: { id?: number; pageId: string; message: string }[]
  logs: { action: string; actor: string; pageId: string; at: string }[]
  modelAvailable: boolean
  autoReview?: {
    running: boolean
    failure: string
    published: number
    exceptions: { pageId: string; title: string; question: string }[]
  }
  maintenance?: MaintenanceSnapshot
  organizationEnabled?: boolean
}
type Evidence = Source & { stale?: boolean; status?: string }
const SCENARIO_PREFIX = 'scenario-src-'
const kinds = { scenario: '场景', strategy: '沟通方法', policy: '制度', workflow: '流程', source: '原文索引' }
const actions: Record<string, string> = { scan: '扫描', propose: '提案', approve: '发布', reject: '驳回',
  edit: '修改', withdraw: '撤回', suggest: 'AI 整理', resolve: '处理问题' }
const secondary = 'button-secondary personal-action'
const primary = 'button-primary personal-action'
const panel = 'grid min-w-0 gap-3 rounded-xl border border-solid border-[var(--line)] p-3 text-sm [overflow-wrap:anywhere]'
const muted = 'm-0 text-xs leading-relaxed text-[var(--subtle)]'
const split = (text: string) => text.split(/[,，、\n]/u).map(s => s.trim()).filter(Boolean)

function Reading({ title, body, issues = [] }: { title: string; body: string; issues?: string[] }) {
  const lines = body.split(/\r?\n/u)
  const notes = issues.map(message => {
    const quote = /[“「『"]([^”」』"]+)[”」』"]/u.exec(message)?.[1]
    return { message, line: quote ? lines.findIndex(line => line.includes(quote)) : -1 }
  })
  function warnings(index: number) {
    return notes.filter(note => note.line === index).map(note =>
      <p className="wiki-note" key={note.message}>{note.message}</p>)
  }
  return <article className="wiki-reading">
    <h3>{title}</h3>
    {warnings(-1)}
    {lines.map((line, i) => {
      const heading = /^#{1,6}\s+(.+)/u.exec(line)
      return <div key={i}>
        {heading ? <h4>{heading[1]}</h4> : <p>{notes.some(note => note.line === i) ? <mark>{line}</mark> : line}</p>}
        {warnings(i)}
      </div>
    })}
  </article>
}

function Snapshot({ page }: { page: Page }) {
  return <div className={panel + ' wiki-snapshot'}>
    <Reading title={page.title} body={page.body} />
    {!!page.aliases.length && <p className={muted}>别名　{page.aliases.join('、')}</p>}
  </div>
}

function PublishedReader({
  page,
  sourceRefresh,
  directory,
  controls,
  history,
}: {
  page: Published
  sourceRefresh: number
  directory: ReactNode
  controls: ReactNode
  history: ReactNode
}) {
  const sourceKey = `${page.id}:${page.version}:${sourceRefresh}`
  const evidence = usePersonalResource(useCallback(async signal => {
    try {
      const data = await request<{ version: number; trace: Trace }>(
        '/api/wiki/pages/' + encodeURIComponent(page.id) + '/sources',
        { signal },
      )
      return { key: sourceKey, data }
    } catch (err) {
      if (signal.aborted) throw err
      return { key: sourceKey, error: err instanceof Error ? err.message : String(err) }
    }
  }, [page.id, sourceKey]))
  const [compare, setCompare] = useState(false)
  useEffect(() => {
    setCompare(false)
  }, [sourceRefresh])
  const matched = evidence.data?.key === sourceKey ? evidence.data : undefined
  const loading = !matched
  const error = matched?.error
  const outdated = Boolean(matched?.data && matched.data.version !== page.version)
  const trace = outdated ? undefined : matched?.data?.trace
  return <>
    <div className="wiki-page-actions">
      <div className="wiki-page-meta">
        <strong className={page.stale ? 'wiki-attention' : 'wiki-active'}>第 {page.version} 版 · {page.stale ? '原文或审核结果待核，已停用' : '生效中'}</strong>
        <span className={muted}>{kinds[page.kind]} · {page.body.length} 字</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button className={secondary} aria-expanded={compare} onClick={() => setCompare(!compare)}>{compare ? '收起原文' : '查看原文'}</button>
        {controls}
      </div>
    </div>
    {outdated ? <p role="alert">版本已更新，请刷新知识页。</p> :
      !compare && !loading && !error && traceProblem(trace) && <p className="wiki-note">{traceProblem(trace)}请联系开发人员处理。</p>}
    <div className="wiki-review-layout">
      {directory}
      <div className="wiki-detail">
        <div className={compare ? 'wiki-columns' : 'wiki-single'}>
          {compare && <WikiSourceReader key={`source:${sourceKey}`} loading={loading} error={error} reload={evidence.reload} trace={trace} />}
          <div key={`reading:${sourceKey}`} className="wiki-pane"><div className="wiki-scroll" tabIndex={0}><Reading title={page.title} body={page.body} /></div></div>
        </div>
      </div>
    </div>
    {history}
  </>
}
function History({
  id,
  currentVersion,
  canRestore,
  hasPendingDraft,
  onRestored,
}: {
  id: string
  currentVersion?: number
  canRestore?: boolean
  hasPendingDraft?: boolean
  onRestored?: (pageId: string) => void
}) {
  const restoreTask = usePersonalTask()
  const history = usePersonalResource(useCallback(signal =>
    request<{ versions: Published[] }>('/api/wiki/pages/' + encodeURIComponent(id) + '/history', { signal }), [id]))
  function restore(targetVersion: number) {
    if (currentVersion === undefined) return
    if (!window.confirm(`确认基于第 ${targetVersion} 版创建回退待审草稿？不会自动发布。`)) return
    void restoreTask.run(async () => {
      await post('/api/wiki/pages/' + encodeURIComponent(id) + '/restore', {
        version: currentVersion,
        targetVersion,
      })
      onRestored?.(id)
    })
  }
  return <div className="grid gap-2">
    {(history.error || restoreTask.error) && <span role="alert">{restoreTask.error || history.error}</span>}
    {history.data?.versions.map(page => <details key={page.version}>
      <summary>第 {page.version} 版 · {page.title}</summary>
      <div className="grid gap-2 pt-2">
        <Snapshot page={page} />
        {canRestore && currentVersion !== undefined && page.kind === 'scenario' && page.version !== currentVersion && <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={secondary}
            disabled={restoreTask.pending || Boolean(hasPendingDraft)}
            onClick={() => restore(page.version)}
          >
            {hasPendingDraft ? '已有待审草稿' : `回退到第 ${page.version} 版（建草稿）`}
          </button>
        </div>}
      </div>
    </details>)}
    {!history.data?.versions.length && !history.loading && !history.error && '尚无发布记录'}
  </div>
}

function Editor({ draft, review, reload, sourceRefresh, visible, onEdit, conflicted }: {
  sourceRefresh: number; draft: Draft; review: Review; reload: () => void; visible: boolean
  conflicted: boolean; onEdit: (draft?: Draft) => void
}) {
  const task = usePersonalTask()
  const base = '/api/wiki/drafts/' + draft.id
  const evidence = usePersonalResource(useCallback(signal => request<{ sources: Evidence[]; trace: Trace; revision: number }>(base + '/sources', { signal }), [base, sourceRefresh]))
  const [title, setTitle] = useState(draft.page.title)
  const [body, setBody] = useState(draft.page.body)
  const [aliases, setAliases] = useState(draft.page.aliases.join('、'))
  const [links, setLinks] = useState(draft.page.links.join('、'))
  const [suggestion, setSuggestion] = useState<Suggestion>()
  const [editing, setEditing] = useState(false)
  const reading = useRef<HTMLDivElement>(null)
  const advice = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (reading.current) reading.current.scrollTop = advice.current?.offsetTop ?? 0
  }, [suggestion, editing])
  const saved = draft.page
  const [meaningChecked, setMeaningChecked] = useState(false)
  const numbered = isNumberedPolicy(saved)
  const markerIssue = policyMarkerIssue({ ...saved, body }, numbered)
  useEffect(() => setMeaningChecked(false), [draft.id, draft.revision, evidence.data, body])
  const previous = review.pages.find(page => page.id === saved.id)
  const linkedTask = review.maintenance?.tasks.find(item => item.draftId === draft.id)
  const dirty = title !== saved.title || body !== saved.body || aliases !== saved.aliases.join('、') || links !== saved.links.join('、')
  const revision = { revision: draft.revision }
  const stale = evidence.data?.sources.some(source => source.stale)
  const outdated = conflicted || (evidence.data && evidence.data.revision !== draft.revision)
  const trace = outdated ? undefined : evidence.data?.trace
  const blocked = !visible || outdated || evidence.loading || stale || evidence.error || traceProblem(trace, saved.sources.length) || !saved.sources.length ||
    evidence.data?.sources.length !== saved.sources.length ||
    (saved.kind === 'policy' && evidence.data?.sources.some(s => s.status !== 'reviewed'))
  const issues = [...new Set([
    ...review.issues.filter(issue => issue.pageId === saved.id).map(issue => issue.message),
    ...(review.autoReview?.exceptions.filter(item => item.pageId === saved.id).map(item => item.question) ?? []),
    ...(linkedTask?.conflicts ?? []),
  ])]
  const [leaving, setLeaving] = useState<() => void>()
  const cannotSave = stale || outdated || !!markerIssue || !title.trim() || !body.trim()
  useEffect(() => {
    if (!dirty && !task.pending) return
    onEdit(draft)
    function protect(event: Event) {
      event.preventDefault()
      if (!task.pending) setLeaving(() => (event as CustomEvent<() => void>).detail)
    }
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener(reviewLeave, protect)
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      window.removeEventListener(reviewLeave, protect)
      window.removeEventListener('beforeunload', beforeUnload)
      onEdit(undefined)
    }
  }, [dirty, draft.id, draft.revision, onEdit, task.pending])
  function discard() {
    setTitle(saved.title)
    setBody(saved.body)
    setAliases(saved.aliases.join('、'))
    setLinks(saved.links.join('、'))
    setLeaving(undefined)
    onEdit(undefined)
  }
  function save(then?: () => void) {
    if (cannotSave || task.pending) return
    void task.run(async () => {
      await request(base, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...revision, title, body, aliases: split(aliases), links: split(links) }) })
      discard()
      reload()
      then?.()
    })
  }
  function decide(action: 'approve' | 'reject') {
    if (dirty || !visible || outdated || task.pending) return
    const label = `确认${action === 'approve' ? '发布' : '驳回'}《${saved.title}》修订 ${draft.revision}（${saved.id}）？`
    if (window.confirm(label)) void task.run(async () => {
      await post(base + '/' + action, action === 'approve' && numbered ? { ...revision, meaningChecked } : revision)
      reload()
    })
  }

  return <fieldset disabled={task.pending} className="m-0 grid min-w-0 gap-3 border-0 p-0">
    {leaving && <section role="alertdialog" aria-label="未保存的草稿" className={panel}>
      <p>《{title}》有未保存的修改。</p>
      <button className={primary} disabled={cannotSave} onClick={() => save(leaving)}>保存并切换</button>
      <button className={secondary} onClick={() => { discard(); leaving() }}>放弃并切换</button>
      <button className={secondary} onClick={() => setLeaving(undefined)}>留在此页</button>
    </section>}
    <div className="wiki-columns">
      <WikiSourceReader {...evidence} trace={trace} />
      <section className="wiki-pane">
        <div className="wiki-pane-title">
          <strong>Wiki 正文</strong>
          <button className={secondary} onClick={() => setEditing(!editing)}>{editing ? '预览正文' : '编辑正文'}</button>
        </div>
        <div className="wiki-scroll" ref={reading} tabIndex={0}>
          {editing ? <div className="grid gap-3">
            {issues.map(issue => <p className="wiki-note" key={issue}>{issue}</p>)}
            <label>标题<input className={personalInputClass} value={title} onChange={e => setTitle(e.target.value)} /></label>
            <label>正文（Markdown）<textarea className={personalInputClass} rows={14} value={body} onChange={e => setBody(e.target.value)} /></label>
            <details><summary>别名与关联</summary>
              <label>别名，用顿号分隔<input className={personalInputClass} value={aliases} onChange={e => setAliases(e.target.value)} /></label>
              {review.pages.filter(item => item.id !== saved.id).map(item => <label className="flex gap-2" key={item.id}>
                <input type="checkbox" checked={split(links).includes(item.id)} onChange={event =>
                  setLinks((event.target.checked ? [...split(links), item.id] : split(links).filter(id => id !== item.id)).join('、'))} />
                {item.title}
              </label>)}
            </details>
          </div> : <Reading title={title} body={body} issues={issues} />}
          {previous && <BodyDiffView beforeTitle={previous.title} afterTitle={title} beforeBody={previous.body} afterBody={body} beforeVersion={previous.version} />}
          {suggestion && <div className={panel} ref={advice}>
            <strong>AI 修改建议</strong>
            <button className={secondary} onClick={() => setSuggestion(undefined)}>取消建议</button>
            <Reading title={title} body={suggestion.body} issues={suggestion.issues} />
            <button className={secondary} disabled={dirty} onClick={() => {
              setBody(suggestion.body); setAliases(suggestion.aliases.join('、')); setLinks(suggestion.links.join('、')); setSuggestion(undefined); setEditing(true)
            }}>采用修改</button>
          </div>}
        </div>
      </section>
    </div>
    {outdated ? <p role="alert">草稿已更新或被处理。本地编辑已保留，请复制核对后再放弃修改。</p> :
      !evidence.loading && blocked && <p className="wiki-note">原文尚未核实，已暂停发布。</p>}
    {markerIssue && <p className="wiki-note" role="alert">{markerIssue}</p>}
    {numbered && !blocked && !outdated && !markerIssue && <label className="flex items-start gap-2">
      <input type="checkbox" checked={meaningChecked} disabled={dirty} onChange={event => setMeaningChecked(event.target.checked)} />
      <span>来源可定位。我已逐条核对正文含义、金额、时限、适用条件与例外，确认与原文一致。</span>
    </label>}
    {task.error && <span role="alert">{task.error}</span>}
    <div className="wiki-decisions flex flex-wrap gap-2">
      <button className={secondary} disabled={!visible || dirty || outdated} onClick={() => decide('reject')}>驳回</button>
      {review.modelAvailable && <button className={secondary} disabled={dirty || Boolean(blocked)}
        onClick={() => void task.run(async () => { setSuggestion(await post<Suggestion>(base + '/suggest', revision)) })}>
        获取修改建议
      </button>}
      {dirty && <>
        <button className={primary} disabled={cannotSave} onClick={() => save()}>保存草稿</button>
        <button className={secondary} onClick={() => {
          if (window.confirm(`放弃《${title}》的本地修改并重新读取？`)) { discard(); reload() }
        }}>放弃修改</button>
      </>}
      <button className={primary} disabled={dirty || Boolean(blocked) || !!markerIssue || (numbered && !meaningChecked)} onClick={() => decide('approve')}>确认发布</button>
      {dirty && <span className={muted}>有未保存的修改</span>}
    </div>
  </fieldset>
}

function ReviewBoard({ onPendingCount }: { onPendingCount?: (count: number) => void }) {
  const task = usePersonalTask()
  const loadReview = useCallback((signal: AbortSignal) => request<Review>('/api/wiki', { signal }), [])
  const shouldPoll = useCallback((value: Review) =>
    Boolean(value.autoReview?.running || (value.maintenance && (value.maintenance.running || value.maintenance.counts.pending > 0))), [])
  const { data, reload, error } = usePersonalResource(loadReview, shouldPoll)
  const [sourceRefresh, setSourceRefresh] = useState(0)
  const [editingDraft, setEditingDraft] = useState<Draft>()
  const [selected, setSelected] = useState('')
  const [queue, setQueue] = useState<'published' | 'drafts'>()
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [history, setHistory] = useState('')
  const [summary, setSummary] = useState('')
  useEffect(() => {
    if (!data || !onPendingCount) return
    const ids = new Set([...data.drafts.map(d => d.page.id), ...data.pages.map(p => p.id)])
    const checks = data.autoReview?.exceptions.filter(item => ids.has(item.pageId)).length ?? 0
    onPendingCount(data.drafts.length + checks)
  }, [data, onPendingCount])
  if (!data) return error
    ? <div role="alert" className="p-3">{error} <button className={secondary} onClick={reload}>重新加载</button></div>
    : <p role="status" className="p-3">正在读取知识库…</p>
  const published = !editingDraft && (queue === 'published' || (queue === undefined && !data.drafts.length && data.pages.length > 0))
  const items = published ? data.pages : data.drafts.map(item => item.page)
  const keyword = query.trim().toLowerCase()
  const matches = items.filter(item =>
    [item.title, item.id, kinds[item.kind], ...item.aliases].some(value => value.toLowerCase().includes(keyword)))
  const target = reviewTarget(items, matches, selected, editingDraft?.page.id)
  const page = editingDraft?.page ?? target.page
  const current = data.pages.find(p => p.id === page?.id)
  const currentDraft = data.drafts.find(d => d.page.id === page?.id)
  const draft = editingDraft ?? currentDraft
  const conflicted = !!editingDraft && (currentDraft?.id !== editingDraft.id || currentDraft.revision !== editingDraft.revision)
  const pendingDraftIds = new Set(data.drafts.map(d => d.id))
  const pageIds = new Set([...data.drafts.map(d => d.page.id), ...data.pages.map(p => p.id)])
  const pageChecks = data.autoReview?.exceptions.filter(item => pageIds.has(item.pageId)) ?? []
  const sourceChecks = data.autoReview?.exceptions.filter(item => !pageIds.has(item.pageId)) ?? []
  function openQueue(next: 'published' | 'drafts', id = selected) {
    navigateReview(() => {
      setCreating(false)
      setQuery('')
      setQueue(next)
      setSelected(id)
    })
  }
  function openDraft(id: string) {
    openQueue('drafts', id)
  }
  function update(action: 'withdraw' | 'revise') {
    if (!current || (action === 'withdraw' && !window.confirm(`撤回《${current.title}》第 ${current.version} 版（${current.id}）后立即停止用于问答。确认撤回？`))) return
    void task.run(async () => {
      await post('/api/wiki/pages/' + current.id + '/' + action, { version: current.version })
      if (action === 'revise') openDraft(current.id)
      reload()
    })
  }
  const directory = <nav aria-label="选择知识页" className="wiki-directory">
    <label>
      <Search size={15} aria-hidden />
      <input type="search" aria-label="筛选知识页" placeholder="搜索标题、别名或编号"
        value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    {keyword && page && !target.visible && <p className={muted}>当前打开的页面不在筛选结果中。</p>}
    <div className="wiki-list">
      {matches.map(item => <button key={item.id} aria-current={item.id === page?.id ? 'page' : undefined}
        onClick={() => navigateReview(() => setSelected(item.id))}>
        <FileText size={15} aria-hidden />
        <span>{item.title}<small>{kinds[item.kind]}</small></span>
      </button>)}
      {!matches.length && <p className={muted}>没有匹配的知识页。</p>}
    </div>
  </nav>
  return <div className="wiki-board">
    <div className="wiki-toolbar">
      <div className="wiki-queues" role="group" aria-label="审核队列">
        <button aria-pressed={!creating && !published} onClick={() => openQueue('drafts')}>待审核 <span>{data.drafts.length}</span></button>
        <button aria-pressed={!creating && published} onClick={() => openQueue('published')}>已发布 <span>{data.pages.length}</span></button>
      </div>
      <button className={primary} aria-pressed={creating} disabled={task.pending} onClick={() => navigateReview(() => setCreating(value => !value))}>
        <Plus size={16} aria-hidden />从原文创建场景
      </button>
      {data.autoReview && !data.capabilities?.autoReviewEnabled && <span>自动审核已关闭，可手动扫描。</span>}
      {data.capabilities?.canScan && !data.capabilities.autoReviewEnabled && <button className={secondary} disabled={task.pending} onClick={() => void task.run(async () => {
        const result = await post<{ documents: number; passages: number; created: number }>('/api/wiki/scan')
        setSummary('扫描了 ' + result.documents + ' 份共享资料，共 ' + result.passages + ' 段，新增 ' + result.created + ' 份草稿。')
        reload()
      })}>扫描共享资料</button>}
      <button className={secondary} onClick={() => { reload(); setSourceRefresh(n => n + 1) }}><RefreshCw size={14} aria-hidden />刷新</button>
    </div>
    {data.autoReview && (data.autoReview.failure || pageChecks.length > 0) && (
      <div className="wiki-auto-banner" role="status">
        <div>
          <strong>自动审核提醒</strong>
          {data.autoReview.failure
            ? ` · ${data.autoReview.failure}`
            : ` · 有 ${pageChecks.length} 个页面需要人工核实后才能自动发布（已自动发布 ${data.autoReview.published} 页）。`}
        </div>
        {data.capabilities?.canRetry && <button className={secondary} disabled={task.pending || data.autoReview.running} onClick={() => void task.run(async () => {
          await post('/api/wiki/auto-review/retry', {})
          reload()
        })}>重新核对异常项</button>}
      </div>
    )}
    <details className="wiki-admin"><summary>资料维护与操作记录</summary><div className="wiki-tools">
      {data.autoReview && <details open={Boolean(data.autoReview.failure || pageChecks.length || sourceChecks.length)}>
        <summary>自动审核{data.autoReview.running ? '进行中' : ''} · 已自动发布 {data.autoReview.published} 页 · 待核 {pageChecks.length + sourceChecks.length} 项</summary>
        <div className="grid gap-2 pt-2">
          <p className={muted}>仅已审核且已脱敏的共享制度参与自动发布。待核样例请先核对正式原文。</p>
          {data.autoReview.failure && <p role="alert">{data.autoReview.failure}</p>}
          <details open={pageChecks.length > 0}>
            <summary>页面需要核实 · {pageChecks.length} 项</summary>
            <div className="max-h-64 space-y-2 overflow-y-auto">
              {pageChecks.map(item => {
                const pending = data.drafts.some(d => d.page.id === item.pageId)
                return <div key={item.pageId} className={muted}>
                  <strong>{item.title}</strong>　{item.question}
                  <button className={secondary}
                    onClick={() => { openQueue(pending ? 'drafts' : 'published', item.pageId) }}>查看对照</button>
                </div>
              })}
            </div>
          </details>
          {!!sourceChecks.length && <details>
            <summary>其他原文待核 · {sourceChecks.length} 项（未建页）</summary>
            <div className="max-h-64 space-y-2 overflow-y-auto">
              {sourceChecks.map(item => <p key={item.pageId} className={muted}><strong>{item.title}</strong>　{item.question}</p>)}
            </div>
          </details>}
          {data.capabilities?.canRetry && <button className={secondary} disabled={task.pending || data.autoReview.running} onClick={() => void task.run(async () => {
            await post('/api/wiki/auto-review/retry', {})
            reload()
          })}>重新核对异常项</button>}
        </div>
      </details>}
      {data.maintenance && <WikiMaintenancePanel
        maintenance={data.maintenance}
        pendingDraftIds={pendingDraftIds}
        busy={task.pending}
        onTriggerScan={() => void task.run(async () => {
          const result = await post<MaintenanceScanResult>('/api/wiki/maintenance/scan')
          setSummary(`维护巡检完成：新增任务 ${result.enqueued} 条，合并 ${result.coalesced} 条，跳过重复 ${result.skipped} 条，待处理 ${result.pendingCount} 条。`)
          reload()
        })}
        onOpenDraft={openDraft}
      />}
      {data.organizationEnabled && <WikiCatalogPanel
        onReloadReview={reload}
        onOpenDraft={openDraft}
      />}
      {data.organizationEnabled && <details><summary>知识缺口</summary><WikiGapPanel /></details>}
      <details className={data.issues.length ? 'wiki-attention' : undefined}><summary>待核实问题 · {data.issues.length}</summary>
        {!data.issues.length && <p className={muted}>暂无待核实问题。</p>}
        {data.issues.map((issue, index) => <p key={index}>{issue.pageId} · {issue.message} {issue.id &&
          <button disabled={task.pending} className={secondary} onClick={() => void task.run(async () => {
            await post('/api/wiki/issues/resolve', { id: issue.id }); reload()
          })}>标为已处理</button>}</p>)}
      </details>
      <details><summary>近期操作与版本记录</summary>
        {history && <History key={history} id={history} />}
        {data.logs.map((log, index) => <p key={index} className={muted}>
          {new Date(log.at).toLocaleString()} · {actions[log.action]} · {log.actor}　
          {log.action !== 'scan' && <button className="underline" onClick={() => setHistory(log.pageId)}>{log.pageId}</button>}
        </p>)}
      </details>
    </div>
    </details>
    {creating && <WikiScenarioCreator
      modelAvailable={data.modelAvailable}
      onCancel={() => setCreating(false)}
      onCreated={(_draftId, pageId) => {
        openDraft(pageId)
        setSummary('已生成场景草稿，请逐项核对原文后再保存或发布。')
        reload()
      }}
    />}
    {summary && <p role="status" className={muted}>{summary}</p>}
    {(task.error || error) && <span role="alert">{task.error || error}</span>}
    {!creating && !page && directory}
    {!creating && !page && !keyword && <p className={muted}>{published ? '还没有已发布的页面。' : '暂无待审草稿。扫描只创建草稿，不会自动发布。'}</p>}
    {!creating && page && !published && draft && <div className="wiki-review-layout">
      {directory}
      <div className="wiki-detail">
        <Editor key={draft.id + ':' + draft.revision} draft={draft}
          conflicted={conflicted} visible={target.visible} onEdit={setEditingDraft} sourceRefresh={sourceRefresh} review={data} reload={reload} />
      </div>
    </div>}
    {!creating && page && published && current && <PublishedReader
      page={current}
      sourceRefresh={sourceRefresh}
      directory={directory}
      controls={<>
        <button className={primary} disabled={task.pending || (current.stale && !draft)} onClick={() => draft ? openDraft(current.id) : update('revise')}>
          {draft ? '查看待审草稿' : '创建修订稿'}</button>
        <button className={secondary} disabled={task.pending} onClick={() => update('withdraw')}>撤回</button>
      </>}
      history={<details><summary>历史版本</summary>
        <History
          key={current.id + ':' + current.version}
          id={current.id}
          currentVersion={current.version}
          canRestore={current.id.startsWith(SCENARIO_PREFIX) && current.kind === 'scenario'}
          hasPendingDraft={Boolean(draft)}
          onRestored={pageId => {
            openDraft(pageId)
            setSummary('已基于历史版本创建回退待审草稿，请核对原文后批准或驳回。')
            reload()
          }}
        />
      </details>}
    />}
  </div>
}

export function WikiReview({ standalone = false, onPendingCount }: { standalone?: boolean; onPendingCount?: (count: number) => void } = {}) {
  const access = usePersonalResource(useCallback(signal => request<{ canReview: boolean }>('/api/wiki/access', { signal }), []))
  const [open, setOpen] = useState(standalone)
  if (!access.data?.canReview) return standalone ? (
    <div className="wiki-review p-5 text-sm text-[var(--subtle)]">
      {access.loading ? '正在核验审核权限…' : '当前账号未开通知识审核权限。'}
    </div>
  ) : null
  if (standalone) {
    return <div className="wiki-review wiki-review-standalone">
      <ReviewBoard onPendingCount={onPendingCount} />
    </div>
  }
  return <div className="wiki-review">
    <button className="wiki-toggle" aria-expanded={open} onClick={() => navigateReview(() => setOpen(!open))}>
      <BookOpenCheck size={16} aria-hidden />知识页审核<ChevronDown size={16} aria-hidden />
    </button>
    {open && <ReviewBoard onPendingCount={onPendingCount} />}
  </div>
}
