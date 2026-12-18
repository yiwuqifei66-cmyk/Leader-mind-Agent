import { useCallback, useState } from 'react'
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
import { formatScenarioScope, WikiScenarioCreator, type ScenarioSourceScope } from './WikiScenarioCreator'
import { post, request } from './workbenchApi'

type Source = { documentId: string; version: string; passageId: string }
type Page = { id: string; title: string; body: string; kind: keyof typeof kinds; aliases: string[]; links: string[]; sources: Source[] }
type Published = Page & { version: number; stale: boolean }
type Draft = { id: string; revision: number; baseVersion: number; page: Page }
type Suggestion = Pick<Page, 'body' | 'aliases' | 'links'> & { issues: string[] }
type Review = {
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
type Evidence = Source & {
  ordinal?: string
  stale?: boolean
  section?: string
  title?: string
  status?: string
  scope?: ScenarioSourceScope
  text?: string
}
const SCENARIO_PREFIX = 'scenario-src-'
const GROUNDED_LINE_RE = /^-\s*\[(S\d+)\]\s*(.+?)\s*[｜|]\s*摘句\s*[：:]\s*(?:「([^」]+)」|『([^』]+)』|"([^"]+)")\s*$/u

function parseScenarioPreview(body: string) {
  const items: { section: string; ordinal: string; statement: string; quote: string }[] = []
  let section = ''
  for (const raw of body.split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line) continue
    const heading = /^##\s+(.+)$/u.exec(line)
    if (heading) { section = heading[1]!; continue }
    const match = GROUNDED_LINE_RE.exec(line)
    if (match) {
      items.push({
        section,
        ordinal: match[1]!,
        statement: match[2]!.trim(),
        quote: (match[3] ?? match[4] ?? match[5] ?? '').trim(),
      })
    }
  }
  return items
}
const kinds = { scenario: '场景', strategy: '沟通方法', policy: '制度', workflow: '流程', source: '原文索引' }
const actions: Record<string, string> = { scan: '扫描', propose: '提案', approve: '发布', reject: '驳回',
  edit: '修改', withdraw: '撤回', suggest: 'AI 整理', resolve: '处理问题' }
const secondary = 'button-secondary personal-action'
const primary = 'button-primary personal-action'
const panel = 'grid min-w-0 gap-3 rounded-xl border border-solid border-[var(--line)] p-3 text-sm [overflow-wrap:anywhere]'
const muted = 'm-0 text-xs leading-relaxed text-[var(--subtle)]'
const prose = 'm-0 whitespace-pre-wrap leading-relaxed'
const split = (text: string) => text.split(/[,，、\n]/u).map(s => s.trim()).filter(Boolean)

function Snapshot({ page }: { page: Page }) {
  return <div className={panel + ' wiki-snapshot'}>
    <strong>{page.title}</strong>
    <p className={prose}>{page.body}</p>
    <p className={muted}>别名　{page.aliases.join('、') || '无'}<br />关联　{page.links.join('、') || '无'}</p>
    {page.sources.length > 0 && <strong>引用来源</strong>}
    {page.sources.map(source => <span key={JSON.stringify(source)} className={muted}>
      {source.documentId} · {source.version} · {source.passageId}
    </span>)}
  </div>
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

function Editor({ draft, review, reload }: { draft: Draft; review: Review; reload: () => void }) {
  const task = usePersonalTask()
  const base = '/api/wiki/drafts/' + draft.id
  const evidence = usePersonalResource(useCallback(signal => request<{ sources: Evidence[] }>(base + '/sources', { signal }), [base]))
  const [title, setTitle] = useState(draft.page.title)
  const [body, setBody] = useState(draft.page.body)
  const [aliases, setAliases] = useState(draft.page.aliases.join('、'))
  const [links, setLinks] = useState(draft.page.links.join('、'))
  const [suggestion, setSuggestion] = useState<Suggestion>()
  const saved = draft.page
  const previous = review.pages.find(page => page.id === saved.id)
  const linkedTask = review.maintenance?.tasks.find(item => item.draftId === draft.id)
  const dirty = title !== saved.title || body !== saved.body || aliases !== saved.aliases.join('、') || links !== saved.links.join('、')
  const revision = { revision: draft.revision }
  const stale = evidence.data?.sources.some(source => source.stale)
  function decide(action: 'approve' | 'reject') {
    const label = action === 'approve' ? '发布后，老师提问时可以使用此页。确认发布？' : '确认驳回当前草稿？'
    if (window.confirm(label)) void task.run(async () => { await post(base + '/' + action, revision); reload() })
  }

  return <fieldset disabled={task.pending} className="m-0 grid min-w-0 gap-3 border-0 p-0">
    <p className={muted}>{kinds[saved.kind]} · {saved.id} · 草稿第 {draft.revision} 次修订</p>
    {linkedTask && <div className={panel}>
      <strong>增量维护来源提示</strong>
      {linkedTask.reason && <p className={muted}>{linkedTask.reason}</p>}
      {linkedTask.conflicts.length > 0 && <div className="grid gap-1">
        <span className={muted}>冲突 / 缺项提醒：</span>
        {linkedTask.conflicts.map((conflict, idx) => <p key={idx} className="m-0 text-xs text-amber-700">- {conflict}</p>)}
      </div>}
    </div>}
    {previous && <BodyDiffView
      beforeTitle={previous.title}
      afterTitle={title}
      beforeBody={previous.body}
      afterBody={body}
      beforeVersion={previous.version}
    />}
    {previous && <details><summary>对照已发布的第 {previous.version} 版</summary><Snapshot page={previous} /></details>}
    <div className={panel}>
      <strong>核对原文 · {saved.sources.length} 段</strong>
      {saved.kind === 'policy' && evidence.data?.sources.some(s => s.status !== 'reviewed') &&
        <p className={muted}>有待核或失效的原文。请先核实并导入正式版本，再核对引用。</p>}
      {evidence.error && <span role="alert">{evidence.error}</span>}
      {!saved.sources.length && '此页只有沟通建议，不能作为制度依据。'}
      {evidence.data?.sources.map((s, index) => <details key={s.documentId + s.version + s.passageId} open={s.stale || saved.sources.length <= 2}>
        <summary>
          [{s.ordinal || `S${index + 1}`}] {s.stale ? '已失效' : s.status === 'reviewed' ? '已审核' : '待核样例'} · {s.title ? `${s.title} / ` : ''}{s.section || s.documentId} · {s.version} / {s.passageId}{s.scope ? ` · ${formatScenarioScope(s.scope)}` : ''}
        </summary>
        <p className={prose}>{s.text || '请驳回旧草稿后重新扫描或重新创建场景。'}</p>
      </details>)}
    </div>
    {saved.id.startsWith(SCENARIO_PREFIX) && <div className={panel}>
      <strong>逐项出处对照</strong>
      {parseScenarioPreview(body).length === 0
        ? <p className={muted}>当前正文未识别到「- [S编号] 结论｜摘句：「原文」」条目，保存或发布时服务端会拒绝无出处条款。</p>
        : parseScenarioPreview(body).map((item, index) => <div key={index} className="grid gap-1">
          <p className={prose}>[{item.ordinal}] {item.section ? `（${item.section}）` : ''}{item.statement}</p>
          <p className={muted}>摘句：「{item.quote}」</p>
        </div>)}
    </div>}
    <label>标题<input className={personalInputClass} value={title} onChange={e => setTitle(e.target.value)} /></label>
    <label>正文（Markdown）<textarea className={personalInputClass} rows={7} value={body} onChange={e => setBody(e.target.value)} /></label>
    <label>别名，用顿号分隔<input className={personalInputClass} value={aliases} onChange={e => setAliases(e.target.value)} /></label>
    <label>关联页编号，用顿号分隔<input className={personalInputClass} value={links} onChange={e => setLinks(e.target.value)} /></label>
    <details><summary>查看可关联页面</summary>
      <div className="max-h-44 overflow-auto">{[...new Map([...review.pages, ...review.drafts.map(item => item.page)]
        .map(p => [p.id, p])).values()].filter(p => p.id !== saved.id).map(p => <p key={p.id}>{p.title} · {p.id}</p>)}</div>
    </details>
    {review.modelAvailable && <button className={secondary} disabled={dirty || stale}
      onClick={() => void task.run(async () => { setSuggestion(await post<Suggestion>(base + '/suggest', revision)); reload() })}>
      AI 整理已保存的草稿
    </button>}
    {suggestion && <div className={panel}>
      <strong>AI 建议 · 尚未保存</strong><Snapshot page={{ ...saved, ...suggestion }} />
      {suggestion.issues.map((issue, index) => <p key={index} className={muted}>{issue}</p>)}
      <button className={secondary} disabled={dirty} onClick={() => {
        setBody(suggestion.body); setAliases(suggestion.aliases.join('、')); setLinks(suggestion.links.join('、')); setSuggestion(undefined)
      }}>填入编辑区</button>
    </div>}
    {task.error && <span role="alert">{task.error}</span>}
    <div className="wiki-decisions flex flex-wrap gap-2">
      <button className={dirty ? primary : secondary} disabled={!dirty || stale} onClick={() => void task.run(async () => {
        await request(base, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...revision, title, body, aliases: split(aliases), links: split(links) }) })
        reload()
      })}>保存草稿</button>
      <button className={primary} disabled={dirty || !evidence.data || stale || (saved.kind === 'policy' && evidence.data.sources.some(s => s.status !== 'reviewed'))} onClick={() => decide('approve')}>审核并发布</button>
      <button className={secondary} onClick={() => decide('reject')}>驳回</button>
      {dirty && <span className={muted}>有未保存的修改</span>}
    </div>
  </fieldset>
}

function ReviewBoard() {
  const task = usePersonalTask()
  const loadReview = useCallback((signal: AbortSignal) => request<Review>('/api/wiki', { signal }), [])
  const shouldPoll = useCallback((value: Review) =>
    Boolean(value.autoReview?.running || (value.maintenance && (value.maintenance.running || value.maintenance.counts.pending > 0))), [])
  const { data, reload, error } = usePersonalResource(loadReview, shouldPoll)
  const [selected, setSelected] = useState('')
  const [queue, setQueue] = useState<'published' | 'drafts'>()
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [history, setHistory] = useState('')
  const [summary, setSummary] = useState('')
  if (!data) return error
    ? <div role="alert" className="p-3">{error} <button className={secondary} onClick={reload}>重新加载</button></div>
    : <p role="status" className="p-3">正在读取知识库…</p>
  const published = queue === 'published' || (queue === undefined && !data.drafts.length && data.pages.length > 0)
  const items = published ? data.pages : data.drafts.map(item => item.page)
  const keyword = query.trim().toLowerCase()
  const matches = items.filter(item =>
    [item.title, item.id, kinds[item.kind], ...item.aliases].some(value => value.toLowerCase().includes(keyword)))
  const page = items.find(p => p.id === selected) ?? items[0]
  const current = data.pages.find(p => p.id === page?.id)
  const draft = data.drafts.find(d => d.page.id === page?.id)
  const pendingDraftIds = new Set(data.drafts.map(d => d.id))
  const pageIds = new Set([...data.drafts.map(d => d.page.id), ...data.pages.map(p => p.id)])
  const pageChecks = data.autoReview?.exceptions.filter(item => pageIds.has(item.pageId)) ?? []
  const sourceChecks = data.autoReview?.exceptions.filter(item => !pageIds.has(item.pageId)) ?? []
  function openQueue(next: 'published' | 'drafts', id = selected) {
    setCreating(false)
    setQuery('')
    setQueue(next)
    setSelected(id)
  }
  function openDraft(id: string) {
    openQueue('drafts', id)
  }
  function update(action: 'withdraw' | 'revise') {
    if (!current || (action === 'withdraw' && !window.confirm('撤回后立即停止用于问答。确认撤回？'))) return
    void task.run(async () => {
      await post('/api/wiki/pages/' + current.id + '/' + action, { version: current.version })
      if (action === 'revise') openDraft(current.id)
      reload()
    })
  }
  return <div className="wiki-board">
    <div className="wiki-toolbar">
      <div className="wiki-queues" role="group" aria-label="审核队列">
        <button aria-pressed={!creating && !published} onClick={() => openQueue('drafts')}>待审核 <span>{data.drafts.length}</span></button>
        <button aria-pressed={!creating && published} onClick={() => openQueue('published')}>已发布 <span>{data.pages.length}</span></button>
      </div>
      <button className={primary} aria-pressed={creating} disabled={task.pending} onClick={() => setCreating(value => !value)}>
        <Plus size={16} aria-hidden />从原文创建场景
      </button>
      {!data.autoReview && <button className={secondary} disabled={task.pending} onClick={() => void task.run(async () => {
        const result = await post<{ documents: number; passages: number; created: number }>('/api/wiki/scan')
        setSummary('扫描了 ' + result.documents + ' 份共享资料，共 ' + result.passages + ' 段，新增 ' + result.created + ' 份草稿。')
        reload()
      })}>扫描共享资料</button>}
      <button className={secondary} onClick={reload}><RefreshCw size={14} aria-hidden />刷新</button>
    </div>
    <div className="wiki-tools">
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
          <button className={secondary} disabled={task.pending || data.autoReview.running} onClick={() => void task.run(async () => {
            await post('/api/wiki/auto-review/retry', {})
            reload()
          })}>重新核对异常项</button>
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
    {!creating && !page && <p className={muted}>{published ? '还没有已发布的页面。' : '暂无待审草稿。扫描只创建草稿，不会自动发布。'}</p>}
    {!creating && page && <div className="wiki-review-layout">
      <nav aria-label="选择知识页" className="wiki-directory">
        <label>
          <Search size={15} aria-hidden />
          <input type="search" aria-label="筛选知识页" placeholder="搜索标题、别名或编号"
            value={query} onChange={event => setQuery(event.target.value)} />
        </label>
        {keyword && !matches.includes(page) && <p className={muted}>当前打开的页面不在筛选结果中。</p>}
        <div className="wiki-list">
          {matches.map(item => <button key={item.id} aria-current={item.id === page.id ? 'page' : undefined}
            onClick={() => setSelected(item.id)}>
            <FileText size={15} aria-hidden />
            <span>{item.title}<small>{kinds[item.kind]}</small></span>
          </button>)}
          {!matches.length && <p className={muted}>没有匹配的知识页。</p>}
        </div>
      </nav>
      <div className="wiki-detail">
        {!published && draft && <Editor key={draft.id + draft.revision} draft={draft} review={data} reload={reload} />}
        {published && current && <>
          <div className="wiki-page-actions">
            <strong className={current.stale ? 'wiki-attention' : 'wiki-active'}>第 {current.version} 版 · {current.stale ? '原文或审核结果待核，已停用' : '生效中'}</strong>
            <div className="flex flex-wrap gap-2">
              <button className={primary} disabled={task.pending || current.stale || !!draft} onClick={() => update('revise')}>
                {draft ? '已有待审草稿' : '创建修订稿'}</button>
              <button className={secondary} disabled={task.pending} onClick={() => update('withdraw')}>撤回</button>
            </div>
          </div>
          <Snapshot page={current} />
          <History
            key={current.id + current.version}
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
        </>}
      </div>
    </div>}
  </div>
}

export function WikiReview() {
  const access = usePersonalResource(useCallback(signal => request<{ canReview: boolean }>('/api/wiki/access', { signal }), []))
  const [open, setOpen] = useState(false)
  if (!access.data?.canReview) return null
  return <div className="wiki-review">
    <button className="wiki-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <BookOpenCheck size={16} aria-hidden />知识页审核<ChevronDown size={16} aria-hidden />
    </button>
    {open && <ReviewBoard />}
  </div>
}
