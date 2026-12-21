import { BookOpen, Download, FileText, Folder, LayoutGrid, List, Pencil, Search, Upload, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { LeaderScriptDialog } from './LeaderScriptDialog'
import { canonicalKnowledgeApi, deleteKnowledgeFile, knowledgeApi, leaderScriptApi, uploadKnowledgeFile } from './personalApi'
import type { CanonicalDocument, KnowledgeDocument, KnowledgeMatch, LeaderScriptDraft } from './personalApi'
import { displayPersonalDate, personalInputClass, WorkspaceSection, WorkspaceStatus } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import { WorkbenchDialog } from './WorkbenchDialogs'
import { downloadKnowledgeFile, errorMessage, formatFileSize, knowledgeTopicLabels } from './workbenchApi'
import type { AccountUser, AttachedFileMeta, KnowledgeCategory, KnowledgeTopic } from './workbenchApi'

export type KnowledgeLocation = { id: string; passageId?: string; version: string | number; canonical?: boolean; section?: string }

export function visiblePreview<T extends Pick<KnowledgeDocument, 'id' | 'version'>>(
  location: KnowledgeLocation, document: T | undefined, error?: string,
) {
  if (error || !document || document.id !== location.id || String(document.version) !== String(location.version)) return
  return document
}

function PreviewShell({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 999px)').matches)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const query = window.matchMedia('(max-width: 999px)')
    function resize() { setCompact(query.matches) }
    query.addEventListener('change', resize)
    return () => query.removeEventListener('change', resize)
  }, [])
  useLayoutEffect(() => {
    if (!compact) heading.current?.focus({ preventScroll: true })
  }, [compact])
  useEffect(() => {
    if (compact) return
    function dismiss(event: KeyboardEvent) {
      if (event.key === 'Escape' && !document.querySelector('dialog[open]')) onClose()
    }
    window.addEventListener('keydown', dismiss)
    return () => window.removeEventListener('keydown', dismiss)
  }, [compact, onClose])

  if (compact) return <WorkbenchDialog title={title} onClose={onClose}>{children}</WorkbenchDialog>
  return (
    <aside className="kb-reader" aria-label="资料原文">
      <header>
        <h2 tabIndex={-1} ref={heading}>{title}</h2>
        <button type="button" className="button-secondary personal-action" aria-label="关闭原文" onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </header>
      {children}
    </aside>
  )
}
type PersonalFilter = 'all' | 'document' | 'leader_script'
type WorkspaceTab = 'personal' | 'team'
type TopicFilter = 'all' | KnowledgeTopic

const documentState = { processing: '处理中', ready: '可用', failed: '导入失败' }
const reviewState = { sample: '待核样例', reviewed: '已审核' }
const personalFilters: Record<PersonalFilter, string> = { all: '全部', document: '个人文档', leader_script: '个人话术' }
const topicOrder: KnowledgeTopic[] = ['consultation', 'enrollment', 'finance', 'communication', 'supervision', 'forms', 'other']
const hasImportInProgress = ({ documents }: { documents: KnowledgeDocument[] }) =>
  documents.some((document) => document.status === 'processing')

const maximumUploadBytes = 256 * 1024

type UploadItem = { id: string; file: File } & (
  { state: 'uploading' } | { state: 'failed'; error: string; retryable: boolean }
)

export function prepareUpload(file: File): UploadItem {
  const item = { id: crypto.randomUUID(), file }
  if (file.size === 0) return { ...item, state: 'failed', error: '文件为空。', retryable: false }
  if (file.size > maximumUploadBytes) return { ...item, state: 'failed', error: '文件不能超过 256 KiB。', retryable: false }
  return { ...item, state: 'uploading' }
}

function knowledgeOrigin(visibility: KnowledgeDocument['visibility'], reviewStatus?: KnowledgeDocument['reviewStatus'], category?: KnowledgeCategory) {
  if (category === 'leader_script') return `经验话术 · ${visibility === 'personal' ? '个人资料' : '团队资料'}`
  if (visibility === 'personal') return '个人资料'
  return reviewStatus ? `团队资料 · ${reviewState[reviewStatus]}` : '团队资料'
}

type FileActionTarget = {
  version: string | number
  id: string
  title: string
  downloadable?: boolean
  attachedFile?: AttachedFileMeta
}

function KnowledgeFileActions({ document, canManage, onChanged, offerMarkdown = false }: {
  document: FileActionTarget; canManage: boolean; onChanged: () => void; offerMarkdown?: boolean;
}) {
  const fileTask = usePersonalTask()
  const input = useRef<HTMLInputElement>(null)
  if (!document.downloadable) return null
  const original = document.attachedFile

  function download(format?: 'markdown') {
    void fileTask.run(() => downloadKnowledgeFile(document.id, {
      format, fallbackName: format || !original ? `${document.title}.md` : original.fileName,
    }))
  }

  return (
    <div className="grid min-w-0 gap-1">
      {!original && canManage && <small>当前版本待补原件</small>}
      {original && <p className="m-0 text-xs text-[var(--subtle)] [overflow-wrap:anywhere]">{original.fileName} · {formatFileSize(original.size)}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="button-secondary personal-action" disabled={fileTask.pending}
          onClick={() => download(original ? undefined : 'markdown')}><Download size={15} aria-hidden="true" />
          {original ? '下载原件' : '下载当前正文（Markdown）'}
        </button>
        {original && offerMarkdown && <button type="button" className="button-secondary personal-action"
          disabled={fileTask.pending} onClick={() => download('markdown')}>下载 Markdown</button>}
        {canManage && <>
          <input ref={input} type="file" accept=".pdf,.docx,.xlsx,.md,.txt" hidden onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (!file) return
            void fileTask.run(async () => {
              await uploadKnowledgeFile(document.id, file, String(document.version))
              onChanged()
            })
          }} />
          <button type="button" className="button-secondary personal-action" disabled={fileTask.pending}
            onClick={() => input.current?.click()}>{original ? '替换原件' : '关联原件'}</button>
          {original && <button type="button" className="button-secondary personal-action" disabled={fileTask.pending}
            onClick={() => void fileTask.run(async () => {
              await deleteKnowledgeFile(document.id)
              onChanged()
            })}>移除原件</button>}
        </>}
      </div>
      <WorkspaceStatus error={fileTask.error} notice={fileTask.pending ? '正在处理文件…' : undefined} />
    </div>
  )
}

function KnowledgePreview({ location, onClose, role, onFilesChanged }: {
  location: KnowledgeLocation; onClose: () => void; role?: AccountUser['role']; onFilesChanged: () => void;
}) {
  const load = useCallback((signal: AbortSignal) => knowledgeApi.detail(location.id, signal, location.version),
    [location.id, location.version])
  const { data: result, error, loading, reload } = usePersonalResource(load)
  const data = visiblePreview(location, result, error)
  const selectedPassage = useRef<HTMLElement>(null)

  useEffect(() => {
    if (data && location.passageId) selectedPassage.current?.focus()
  }, [data, location.passageId])

  return (
    <PreviewShell title={data?.title ?? '资料原文'} onClose={onClose}>
      {loading && <WorkspaceStatus notice="正在加载资料…" />}
      <WorkspaceStatus error={error} onRetry={reload} />
      {!error && result && !data && <WorkspaceStatus error="资料版本已变化，请重新搜索后查看。" />}
      {data && (
        <div className="grid gap-3 pt-2 text-sm [overflow-wrap:anywhere]">
          <p className="m-0 text-[var(--subtle)]">版本 {data.version} · {knowledgeOrigin(data.visibility, data.reviewStatus, data.category)}</p>
          <KnowledgeFileActions document={data} canManage={data.visibility === 'personal' || role === 'leader'}
            offerMarkdown onChanged={() => { reload(); onFilesChanged() }} />
          {data.passages.length ? data.passages.map((passage) => {
            const selected = passage.passageId === location.passageId
            return (
              <section key={passage.passageId} ref={selected ? selectedPassage : undefined} tabIndex={selected ? -1 : undefined}
                className={selected ? 'rounded-lg bg-[var(--accent-wash)] p-2' : 'border-0 border-t border-solid border-[var(--line)] pt-2'}>
                <h3 className="m-0 mb-1 text-sm">{passage.section}</h3>
                <p className="m-0 whitespace-pre-wrap leading-relaxed">{passage.text}</p>
              </section>
            )
          }) : <p className="m-0 text-[var(--subtle)]">{data.error ?? '资料暂无可查看的段落。'}</p>}
        </div>
      )}
    </PreviewShell>
  )
}

function CanonicalPreview({ location, onClose, onEdit, onFilesChanged }: {
  location: KnowledgeLocation; onClose: () => void; onEdit: (doc: CanonicalDocument) => void; onFilesChanged: () => void;
}) {
  const { id, section: sectionHeading } = location
  const load = useCallback((signal: AbortSignal) => canonicalKnowledgeApi.detail(id, signal), [id])
  const { data: result, error, loading, reload } = usePersonalResource(load)
  const data = visiblePreview(location, result, error)
  const targetSection = useRef<HTMLElement>(null)

  useEffect(() => {
    if (data && sectionHeading) targetSection.current?.scrollIntoView({ block: 'nearest' })
  }, [data, sectionHeading])

  return (
    <PreviewShell title={data?.title ?? '权威手册阅读'} onClose={onClose}>
      {loading && <WorkspaceStatus notice="正在加载手册…" />}
      <WorkspaceStatus error={error} onRetry={reload} />
      {!error && result && !data && <WorkspaceStatus error="资料版本已变化，请重新搜索后查看。" />}
      {data && (
        <div className="grid gap-3 pt-2 text-sm [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--subtle)]">
              <span className="rounded bg-[var(--accent-wash)] px-1.5 py-0.5 text-[var(--accent-strong)]">
                {knowledgeTopicLabels[data.topic]}
              </span>
              <span>{reviewState[data.status]}</span>
              <span>· 版本 {data.version}</span>
              <span>· {data.sectionCount} 节</span>
              <span>· 关联 {data.linkedCorpusCount} 份原始资料</span>
            </div>
            <button type="button" className="button-secondary personal-action" onClick={() => onEdit(data)}>
              <Pencil size={14} aria-hidden="true" />编辑分类
            </button>
          </div>
          {data.summary && <p className="m-0 text-xs text-[var(--subtle)]">{data.summary}</p>}
          <KnowledgeFileActions document={data} canManage offerMarkdown onChanged={() => { reload(); onFilesChanged() }} />
          {data.sections.length > 1 && (
            <nav aria-label="手册目录" className="flex flex-wrap gap-1.5 rounded-lg bg-[var(--wash)] p-2">
              {!data.sections.length && <p>手册暂无可查看的章节。</p>}
            {data.sections.map((section, index) => (
                <a key={`${section.heading}-${index}`} href={`#canonical-sec-${index}`}
                  className="rounded px-1.5 py-0.5 text-xs text-[var(--accent-strong)] no-underline hover:underline">
                  {section.heading}
                </a>
              ))}
            </nav>
          )}
          <div className="grid gap-3">
            {data.sections.map((section, index) => {
              const matched = Boolean(sectionHeading && section.heading === sectionHeading)
              return (
                <section key={`${section.heading}-${index}`} id={`canonical-sec-${index}`}
                  ref={matched ? targetSection : undefined}
                  className={matched
                    ? 'rounded-lg bg-[var(--accent-wash)] p-2.5'
                    : 'border-0 border-t border-solid border-[var(--line)] pt-2.5 first:border-t-0 first:pt-0'}>
                  <h3 className="m-0 mb-1.5 text-sm font-semibold">{section.heading}</h3>
                  <p className="m-0 whitespace-pre-wrap leading-relaxed">{section.text}</p>
                </section>
              )
            })}
          </div>
        </div>
      )}
    </PreviewShell>
  )
}

function CanonicalEditDialog({ document, onClose, onSaved }: {
  document: CanonicalDocument; onClose: () => void; onSaved: (message: string) => void;
}) {
  const [title, setTitle] = useState(document.title)
  const [topic, setTopic] = useState<KnowledgeTopic>(document.topic)
  const [summary, setSummary] = useState(document.summary)
  const task = usePersonalTask()

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void task.run(async () => {
      await canonicalKnowledgeApi.update(document.id, { title: title.trim(), topic, summary: summary.trim() })
      onSaved(`已更新「${title.trim()}」的分类与说明。`)
    })
  }

  return (
    <WorkbenchDialog title="编辑权威资料分类" onClose={() => { if (!task.pending) onClose() }}>
      <form className="grid gap-3 pt-2 text-sm" onSubmit={submit}>
        <label className="grid gap-1">
          <span className="text-xs text-[var(--subtle)]">标题</span>
          <input className={personalInputClass} value={title} maxLength={160} required
            onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className="grid gap-1">
          <span className="text-xs text-[var(--subtle)]">所属业务板块</span>
          <select className={personalInputClass} value={topic}
            onChange={(event) => setTopic(event.target.value as KnowledgeTopic)}>
            {topicOrder.map((key) => <option key={key} value={key}>{knowledgeTopicLabels[key]}</option>)}
          </select>
        </label>
        <label className="grid gap-1">
          <span className="text-xs text-[var(--subtle)]">一句话摘要（可选）</span>
          <textarea className={personalInputClass} rows={3} maxLength={400} value={summary}
            onChange={(event) => setSummary(event.target.value)} />
        </label>
        <WorkspaceStatus error={task.error} />
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="button-secondary" disabled={task.pending} onClick={onClose}>取消</button>
          <button type="submit" className="button-primary" disabled={task.pending || !title.trim()}>
            {task.pending ? '正在保存…' : '保存修改'}
          </button>
        </div>
      </form>
    </WorkbenchDialog>
  )
}

function KnowledgeSearchResults({ query, scope, onOpenDocument, clear, filter }: {
  query: string
  scope: 'personal' | 'canonical'
  onOpenDocument: (location: KnowledgeLocation) => void
  clear: () => void
  filter: (match: KnowledgeMatch) => boolean
}) {
  const load = useCallback((signal: AbortSignal) => knowledgeApi.search(query, signal, scope), [query, scope])
  const { data, error, loading, reload } = usePersonalResource(load)
  const matches = data?.matches.filter(filter)
  return (
    <WorkspaceSection title={`搜索结果 · ${query}`}>
      <WorkspaceStatus error={error} notice={loading ? '正在搜索…' : undefined} onRetry={reload} />
      {matches && !matches.length && <p className="m-0 text-sm text-[var(--subtle)]">没有找到匹配内容。
        <button type="button" className="button-secondary personal-action" onClick={clear}>清除筛选</button>
      </p>}
      {data && <ul className="m-0 grid list-none gap-1 p-0">
        {matches?.map((match, index) => (
          <li key={`${match.documentId}-${match.version}-${match.passageId}-${index}`}>
            <button type="button" onClick={() => {
              if (scope === 'canonical' && match.passageId === 'canonical') {
                onOpenDocument({ id: match.documentId, canonical: true, section: match.section, version: match.version })
              } else {
                onOpenDocument({ id: match.documentId, passageId: match.passageId, version: match.version })
              }
            }}
              className="grid w-full gap-1 rounded-lg border-0 bg-transparent px-2 py-2 text-left hover:bg-[var(--wash)] [overflow-wrap:anywhere]">
              <strong className="text-sm">{match.title} · {match.section}</strong>
              <span className="text-xs text-[var(--subtle)]">
                {match.topic ? `${knowledgeTopicLabels[match.topic]} · 团队权威资料`
                  : knowledgeOrigin(match.visibility ?? 'team', match.status, match.category)}
              </span>
              <span className="line-clamp-2 text-sm text-[var(--subtle)]">{match.text}</span>
            </button>
          </li>
        ))}
      </ul>}
    </WorkspaceSection>
  )
}

export function KnowledgeWorkspace({ role }: { role?: AccountUser['role'] }) {
  const isLeader = role === 'leader'
  const [tab, setTab] = useState<WorkspaceTab>('personal')
  const loadPersonal = useCallback((signal: AbortSignal) => knowledgeApi.list(signal, 'personal'), [])
  const list = usePersonalResource(loadPersonal, hasImportInProgress)
  const loadCanonical = useCallback((signal: AbortSignal) => isLeader
    ? canonicalKnowledgeApi.list(signal)
    : Promise.resolve(undefined), [isLeader])
  const canonical = usePersonalResource(loadCanonical)
  const loadDrafts = useCallback((signal: AbortSignal) => role ? leaderScriptApi.list(signal)
    : Promise.resolve({ drafts: [] }), [role])
  const drafts = usePersonalResource(loadDrafts)
  const task = usePersonalTask()
  const uploadInput = useRef<HTMLInputElement>(null)
  const uploading = useRef(false)
  const [uploads, setUploads] = useState<UploadItem[]>([])
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [searchRevision, setSearchRevision] = useState(0)
  const [location, setLocation] = useState<KnowledgeLocation>()
  const [grid, setGrid] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const scrollBeforeOpen = useRef(0)

  function openPreview(next: KnowledgeLocation) {
    if (!location) scrollBeforeOpen.current = scroller.current?.scrollTop ?? 0
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setLocation(next)
  }

  function closePreview() {
    setLocation(undefined)
  }

  useLayoutEffect(() => {
    if (location || !trigger.current) return
    if (scroller.current) scroller.current.scrollTop = scrollBeforeOpen.current
    trigger.current.focus({ preventScroll: true })
    trigger.current = null
  }, [location])
  const [editingCanonical, setEditingCanonical] = useState<CanonicalDocument>()
  const [removing, setRemoving] = useState<KnowledgeDocument>()
  const [scriptEditor, setScriptEditor] = useState<true | LeaderScriptDraft>()
  const [personalFilter, setPersonalFilter] = useState<PersonalFilter>('all')
  const [topicFilter, setTopicFilter] = useState<TopicFilter>('all')
  const [notice, setNotice] = useState<string>()
  const uploadBusy = uploads.some((item) => item.state === 'uploading')
  const activeTab: WorkspaceTab = isLeader ? tab : 'personal'

  function switchTab(next: WorkspaceTab) {
    closePreview()
    setTab(next)
    setQuery('')
    setSearch('')
    setNotice(undefined)
  }

  async function uploadItems(items: UploadItem[]) {
    if (uploading.current || !items.length) return
    const queue = items.map((item): UploadItem => item.state === 'failed' && item.retryable
      ? { id: item.id, file: item.file, state: 'uploading' } : item)
    const ids = new Set(queue.map(({ id }) => id))
    setUploads((current) => [...current.filter(({ id }) => !ids.has(id)), ...queue])
    uploading.current = true
    try {
      for (const item of queue) {
        if (item.state === 'failed') continue
        try {
          await knowledgeApi.upload(item.file)
          setUploads((current) => current.filter(({ id }) => id !== item.id))
          list.reload()
          setSearchRevision((revision) => revision + 1)
        } catch (error) {
          setUploads((current) => current.map((entry) => entry.id === item.id
            ? { ...entry, state: 'failed', error: errorMessage(error), retryable: true } : entry))
        }
      }
    } finally {
      uploading.current = false
    }
  }

  function updateSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    closePreview()
    setSearch(query.trim())
    setSearchRevision((revision) => revision + 1)
  }

  function openRemoval(document: KnowledgeDocument) {
    task.clearError()
    closePreview()
    setRemoving(document)
  }

  function closeRemoval() {
    if (task.pending) return
    setRemoving(undefined)
  }

  function scriptsChanged(message?: string) {
    drafts.reload()
    if (message) {
      setNotice(message)
      list.reload()
      if (isLeader) canonical.reload()
      setSearchRevision((revision) => revision + 1)
    }
  }

  const personalDocuments = list.data?.documents.filter((item) => {
    if (personalFilter === 'all') return true
    return personalFilter === 'leader_script' ? item.category === 'leader_script' : item.category !== 'leader_script'
  })

  const canonicalDocuments = canonical.data?.documents ?? []
  const topicCounts = new Map<KnowledgeTopic, number>()
  for (const doc of canonicalDocuments) {
    topicCounts.set(doc.topic, (topicCounts.get(doc.topic) ?? 0) + 1)
  }
  const filteredCanonical = topicFilter === 'all'
    ? canonicalDocuments
    : canonicalDocuments.filter((doc) => doc.topic === topicFilter)
  const groupedCanonical = topicOrder
    .map((topic) => ({ topic, items: filteredCanonical.filter((doc) => doc.topic === topic) }))
    .filter(({ items }) => items.length > 0)
  const teamScripts = canonical.data?.teamScripts ?? []

  const withdrawing = removing?.visibility === 'team'
  const removalAction = withdrawing ? '撤回' : '移除'

  const personal = activeTab === 'personal'
  const draftCount = drafts.data?.drafts.length ?? 0
  const showDocuments = personal ? personalDocuments ?? [] : topicFilter === 'all' ? teamScripts : []
  const count = showDocuments.length + (personal ? 0 : filteredCanonical.length)
  const emptyLibrary = personal && list.data?.documents.length === 0 && !draftCount
  const viewClass = grid ? 'kb-items kb-cards' : 'kb-items'

  function resetFilters() {
    closePreview()
    setQuery('')
    setSearch('')
    setPersonalFilter('all')
    setTopicFilter('all')
  }

  return (
    <>
      <div className="kb-shell" data-reading={Boolean(location)}>
        <nav className="kb-categories" aria-label="资料分类">
          <h2>资料分类</h2>
          <button type="button" aria-pressed={personal && personalFilter === 'all'} onClick={() => {
            switchTab('personal')
            setPersonalFilter('all')
          }}><Folder size={17} aria-hidden />我的资料<span>{list.data?.documents.length}</span></button>
          {personal && !emptyLibrary && (['document', 'leader_script'] as const).map(filter => (
            <button key={filter} type="button" aria-pressed={personalFilter === filter}
              onClick={() => { closePreview(); setPersonalFilter(filter) }}>
              <FileText size={16} aria-hidden />{personalFilters[filter]}
              <span>{list.data?.documents.filter(item => (item.category === 'leader_script') === (filter === 'leader_script')).length}</span>
            </button>
          ))}
          {isLeader && <button type="button" aria-pressed={!personal && topicFilter === 'all'} onClick={() => {
            switchTab('team')
            setTopicFilter('all')
          }}><BookOpen size={17} aria-hidden />团队资料管理<span>{canonical.data && canonicalDocuments.length + teamScripts.length}</span></button>}
          {!personal && topicOrder.filter(topic => topicCounts.has(topic)).map(topic => (
            <button key={topic} type="button" aria-pressed={topicFilter === topic}
              onClick={() => { closePreview(); setTopicFilter(topic) }}>
              {knowledgeTopicLabels[topic]}<span>{topicCounts.get(topic)}</span>
            </button>
          ))}
        </nav>
        <div className="kb-browser">
          <div className="knowledge-actions flex flex-wrap gap-2">
            {activeTab === 'personal' && <>
              <input ref={uploadInput} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" multiple hidden onChange={(event) => {
                const selected = Array.from(event.currentTarget.files ?? [])
                event.currentTarget.value = ''
                void uploadItems(selected.map(prepareUpload))
              }} />
              <button type="button" className="button-primary personal-action" disabled={uploadBusy}
                onClick={() => uploadInput.current?.click()}><Upload size={15} aria-hidden="true" />上传资料</button>
            </>}
            {role && <button type="button" className="button-secondary personal-action" onClick={() => {
              setNotice(undefined)
              setScriptEditor(true)
            }}>沉淀话术</button>}
            <form className="flex min-w-[12rem] flex-1 gap-1.5" onSubmit={updateSearch}>
              <input className={personalInputClass} type="search" aria-label="搜索知识库"
                placeholder={activeTab === 'personal' ? '搜索我的个人资料与话术' : '搜索团队权威手册与话术'}
                maxLength={500} value={query} onChange={(event) => setQuery(event.target.value)} />
              <button type="submit" className="button-secondary personal-action"><Search size={15} aria-hidden="true" />搜索</button>
            </form>
          </div>
          <div className="kb-heading">
            <h2>{personal ? personalFilter === 'all' ? '我的资料' : personalFilters[personalFilter]
              : topicFilter === 'all' ? '团队资料管理' : knowledgeTopicLabels[topicFilter]}</h2>
            {search ? <button className="button-secondary personal-action" onClick={resetFilters}>清除筛选</button>
              : <span>{count} 份</span>}
            {!search && count > 0 && <div className="kb-switch" role="group" aria-label="资料视图">
              <button type="button" aria-label="列表视图" aria-pressed={!grid} onClick={() => setGrid(false)}><List size={17} /></button>
              <button type="button" aria-label="卡片视图" aria-pressed={grid} onClick={() => setGrid(true)}><LayoutGrid size={17} /></button>
            </div>}
          </div>
          <div className="kb-scroll" ref={scroller}>
            <WorkspaceStatus error={!removing ? task.error : undefined} notice={task.notice} />
            <WorkspaceStatus notice={notice} />
            {personal ? <>
              <WorkspaceStatus error={list.error} notice={list.loading ? '正在加载我的资料…' : undefined} onRetry={list.reload} />
              <WorkspaceStatus error={drafts.error} onRetry={drafts.reload} />
              {uploads.length > 0 && <WorkspaceSection title="上传队列">
                <ul className="m-0 grid list-none gap-2 p-0">
                  {uploads.map((item) => <li key={item.id} className="flex flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]">
                    <span className="min-w-0 flex-1">{item.file.name} · {item.state === 'uploading' ? '正在上传' : item.error}</span>
                    {item.state === 'failed' && <>
                      {item.retryable && <button type="button" className="button-secondary personal-action" disabled={uploadBusy}
                        onClick={() => void uploadItems([item])}>重试上传</button>}
                      <button type="button" className="button-secondary personal-action" aria-label={`移除上传条目 ${item.file.name}`}
                        onClick={() => setUploads((current) => current.filter(({ id }) => id !== item.id))}>移除</button>
                    </>}
                  </li>)}
                </ul>
              </WorkspaceSection>}
              {role && draftCount > 0 && <WorkspaceSection title={`待确认话术草稿（${draftCount}）`}>
                {drafts.data?.drafts.length ? <ul className="m-0 grid list-none gap-2 p-0">
                  {drafts.data.drafts.map((draft) => <li key={draft.id} className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{draft.title}</span>
                    <button type="button" className="button-secondary personal-action" onClick={() => {
                      setNotice(undefined)
                      setScriptEditor(draft)
                    }}>继续编辑</button>
                    <button type="button" className="button-secondary personal-action" disabled={task.pending}
                      onClick={() => void task.run(async () => {
                        await leaderScriptApi.discard(draft.id)
                        drafts.reload()
                      }, '话术草稿已丢弃。')}>丢弃</button>
                  </li>)}
                </ul> : null}
              </WorkspaceSection>}
            </> : <WorkspaceStatus error={canonical.error} notice={canonical.loading ? '正在加载团队权威资料…' : undefined} onRetry={canonical.reload} />}
            {search ? <KnowledgeSearchResults key={`${activeTab}-${searchRevision}`} query={search}
              scope={personal ? 'personal' : 'canonical'} onOpenDocument={openPreview} clear={resetFilters}
              filter={match => personal
                ? personalFilter === 'all' || (match.category === 'leader_script') === (personalFilter === 'leader_script')
                : topicFilter === 'all' || match.topic === topicFilter} /> : <>
              {count === 0 && (personal ? list.data : canonical.data) && <div className="kb-empty">
                <div aria-hidden className="kb-mascot"><img src="/leader-assistant.png" alt="" /><span /></div>
                {personal && list.data?.documents.length === 0 ? <>
                  <h3>上传第一份个人资料</h3>
                  <p>上传 Markdown 或 TXT，供后续问答检索和引用。每份不超过 256 KiB。</p>
                  <button type="button" className="button-primary personal-action" disabled={uploadBusy}
                    onClick={() => uploadInput.current?.click()}><Upload size={16} />上传资料</button>
                </> : !personal && !canonicalDocuments.length && !teamScripts.length
                  ? <p>暂无团队资料，请联系管理员导入手册。</p>
                  : <><p>该分类暂无资料。</p><button className="button-secondary personal-action" onClick={resetFilters}>清除筛选</button></>}
              </div>}
              {!personal && groupedCanonical.map(({ topic, items }) => (
                <div key={topic}>
                  <h3>{knowledgeTopicLabels[topic]}（{items.length}）</h3>
                  <ul className={viewClass}>
                    {items.map(doc => (
                      <li key={doc.id}>
                        <button type="button" aria-pressed={location?.id === doc.id && !!location.canonical}
                          onClick={() => openPreview({ id: doc.id, version: doc.version, canonical: true })}>
                          <span className="kb-doc-icon"><BookOpen size={19} /></span>
                          <span className="kb-info">
                            <strong>{doc.title}</strong>
                            {doc.summary && <small>{doc.summary}</small>}
                            <small>版本 {doc.version} · {doc.sectionCount} 节 · 关联 {doc.linkedCorpusCount} 份原始资料</small>
                          </span>
                          <span className={doc.status === 'reviewed' ? 'ui-tag ui-tag-ok' : 'ui-tag ui-tag-warn'}>{reviewState[doc.status]}</span>
                        </button>
                        <button type="button" className="button-secondary personal-action"
                          onClick={() => { closePreview(); setEditingCanonical(doc) }}>编辑分类</button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {!personal && showDocuments.length > 0 && <h3>已发布团队话术（{teamScripts.length}）</h3>}
              {showDocuments.length > 0 && <ul className={viewClass}>
                {showDocuments.map(document => (
                  <li key={document.id}>
                    <button type="button" aria-pressed={location?.id === document.id && !location.canonical}
                      onClick={() => openPreview({ id: document.id, version: document.version })}>
                      <span className="kb-doc-icon"><FileText size={19} /></span>
                      <span className="kb-info">
                        <strong>{document.title}</strong>
                        <small>{document.category === 'leader_script' ? '经验话术' : '个人资料'} · 版本 {document.version} · {document.passageCount} 段
                          {document.updatedAt && ` · ${displayPersonalDate(document.updatedAt)}`}</small>
                        {document.error && <small>{document.error}</small>}
                      </span>
                      <span className={document.status === 'failed' ? 'ui-tag ui-tag-risk' : document.status === 'processing' ? 'ui-tag ui-tag-warn' : 'ui-tag ui-tag-ok'}>
                        {documentState[document.status]}
                      </span>
                    </button>
                    {personal && document.status === 'failed' && <button type="button" className="button-secondary personal-action"
                      disabled={task.pending} onClick={() => void task.run(async () => {
                        await knowledgeApi.retry(document.id)
                        list.reload()
                        setSearchRevision(revision => revision + 1)
                      }, '已重新提交导入。')}>重试导入</button>}
                    <button type="button" className="button-secondary personal-action" disabled={task.pending}
                      onClick={() => openRemoval(document)}>{personal ? '移除' : '撤回'}</button>
                  </li>
                ))}
              </ul>}
            </>}
          </div>
        </div>
        {location && (location.canonical
          ? isLeader && <CanonicalPreview key={JSON.stringify(location)} location={location} onClose={closePreview}
            onEdit={doc => { closePreview(); setEditingCanonical(doc) }} onFilesChanged={canonical.reload} />
          : <KnowledgePreview key={JSON.stringify(location)} location={location} onClose={closePreview} role={role}
            onFilesChanged={() => { list.reload(); if (isLeader) canonical.reload() }} />)}
      </div>
      {role && scriptEditor && <LeaderScriptDialog role={role} initialDraft={scriptEditor === true ? undefined : scriptEditor}
        onChanged={scriptsChanged} onClose={() => setScriptEditor(undefined)} />}
      {editingCanonical && <CanonicalEditDialog document={editingCanonical}
        onClose={() => setEditingCanonical(undefined)}
        onSaved={(message) => {
          setEditingCanonical(undefined)
          setNotice(message)
          canonical.reload()
          setSearchRevision((revision) => revision + 1)
        }} />}
      {removing && <WorkbenchDialog title={withdrawing ? '撤回团队话术' : '移除个人资料'} onClose={closeRemoval}>
        <p className="text-sm [overflow-wrap:anywhere]">{removalAction}「{removing.title}」后，它不再供对话检索和预览。</p>
        <WorkspaceStatus error={task.error} />
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="button-secondary" onClick={closeRemoval} disabled={task.pending}>取消</button>
          <button type="button" className="button-primary" disabled={task.pending} onClick={() => void task.run(async () => {
            if (withdrawing) await leaderScriptApi.withdraw(removing.id)
            else await knowledgeApi.remove(removing.id)
            setRemoving(undefined)
            list.reload()
            if (isLeader) canonical.reload()
            setSearchRevision((revision) => revision + 1)
          }, `资料已${removalAction}。`)}>{task.pending ? `正在${removalAction}…` : `确认${removalAction}`}</button>
        </div>
      </WorkbenchDialog>}
    </>
  )
}
