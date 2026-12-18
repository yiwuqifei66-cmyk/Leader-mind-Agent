import { BookOpen, Download, FileText, Pencil, Search, Upload } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { LeaderScriptDialog } from './LeaderScriptDialog'
import { WikiReview } from './WikiReview'
import { canonicalKnowledgeApi, deleteKnowledgeFile, knowledgeApi, leaderScriptApi, uploadKnowledgeFile } from './personalApi'
import type { CanonicalDocument, KnowledgeDocument, LeaderScriptDraft } from './personalApi'
import { displayPersonalDate, personalInputClass, WorkspaceSection, WorkspaceStatus } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import { WorkbenchDialog } from './WorkbenchDialogs'
import { downloadKnowledgeFile, errorMessage, formatFileSize, knowledgeTopicLabels } from './workbenchApi'
import type { AccountUser, AttachedFileMeta, KnowledgeCategory, KnowledgeTopic } from './workbenchApi'

type KnowledgeLocation = { id: string; passageId?: string; version?: string | number }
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

function prepareUpload(file: File): UploadItem {
  const item = { id: crypto.randomUUID(), file }
  if (file.size === 0) return { ...item, state: 'failed', error: '文件为空。', retryable: false }
  if (file.size > maximumUploadBytes) return { ...item, state: 'failed', error: '文件不能超过 256 KiB。', retryable: false }
  return { ...item, state: 'uploading' }
}

function knowledgeOrigin(visibility: KnowledgeDocument['visibility'], reviewStatus?: KnowledgeDocument['reviewStatus'], category?: KnowledgeCategory) {
  if (category === 'leader_script') return `Leader 经验话术 · ${visibility === 'personal' ? '个人资料' : '团队资料'}`
  if (visibility === 'personal') return '个人资料'
  return reviewStatus ? `团队资料 · ${reviewState[reviewStatus]}` : '团队资料'
}

type FileActionTarget = {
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
      {original && <p className="m-0 text-xs text-[var(--subtle)] [overflow-wrap:anywhere]">{original.fileName} · {formatFileSize(original.size)}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="button-secondary personal-action" disabled={fileTask.pending}
          onClick={() => download(original ? undefined : 'markdown')}><Download size={15} aria-hidden="true" />
          {original ? '下载原件' : '下载 Markdown'}
        </button>
        {original && offerMarkdown && <button type="button" className="button-secondary personal-action"
          disabled={fileTask.pending} onClick={() => download('markdown')}>下载 Markdown</button>}
        {canManage && <>
          <input ref={input} type="file" accept=".pdf,.docx,.xlsx,.md,.txt" hidden onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (!file) return
            void fileTask.run(async () => {
              await uploadKnowledgeFile(document.id, file)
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
  const { data, error, loading, reload } = usePersonalResource(load)
  const selectedPassage = useRef<HTMLElement>(null)

  useEffect(() => {
    if (data && location.passageId) selectedPassage.current?.focus()
  }, [data, location.passageId])

  return (
    <WorkbenchDialog title={data?.title ?? '资料原文'} onClose={onClose}>
      {loading && <WorkspaceStatus notice="正在加载资料…" />}
      <WorkspaceStatus error={error} onRetry={reload} />
      {data && (
        <div className="grid gap-3 pt-2 text-sm [overflow-wrap:anywhere]">
          <p className="m-0 text-[var(--subtle)]">版本 {data.version} · {knowledgeOrigin(data.visibility, data.reviewStatus, data.category)}</p>
          <KnowledgeFileActions document={data} canManage={data.visibility === 'personal' || role === 'leader'}
            offerMarkdown onChanged={() => { reload(); onFilesChanged() }} />
          {location.version !== undefined && String(location.version) !== String(data.version) ? (
            <WorkspaceStatus error="搜索结果对应的版本已更新，请重新搜索后查看。" />
          ) : data.passages.length ? data.passages.map((passage) => {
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
    </WorkbenchDialog>
  )
}

function CanonicalPreviewDialog({ id, sectionHeading, onClose, onEdit, onFilesChanged }: {
  id: string; sectionHeading?: string; onClose: () => void; onEdit: (doc: CanonicalDocument) => void; onFilesChanged: () => void;
}) {
  const load = useCallback((signal: AbortSignal) => canonicalKnowledgeApi.detail(id, signal), [id])
  const { data, error, loading, reload } = usePersonalResource(load)
  const targetSection = useRef<HTMLElement>(null)

  useEffect(() => {
    if (data && sectionHeading) targetSection.current?.scrollIntoView({ block: 'nearest' })
  }, [data, sectionHeading])

  return (
    <WorkbenchDialog title={data?.title ?? '权威手册阅读'} onClose={onClose}>
      {loading && <WorkspaceStatus notice="正在加载手册…" />}
      <WorkspaceStatus error={error} onRetry={reload} />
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
              <span>· 关联后台 AI 切片 {data.linkedCorpusCount} 份</span>
            </div>
            <button type="button" className="button-secondary personal-action" onClick={() => onEdit(data)}>
              <Pencil size={14} aria-hidden="true" />编辑分类
            </button>
          </div>
          {data.summary && <p className="m-0 text-xs text-[var(--subtle)]">{data.summary}</p>}
          <KnowledgeFileActions document={data} canManage offerMarkdown onChanged={() => { reload(); onFilesChanged() }} />
          {data.sections.length > 1 && (
            <nav aria-label="手册目录" className="flex flex-wrap gap-1.5 rounded-lg bg-[var(--wash)] p-2">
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
    </WorkbenchDialog>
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

function KnowledgeSearchResults({ query, scope, onOpenDocument, onOpenCanonical }: {
  query: string
  scope: 'personal' | 'canonical'
  onOpenDocument: (location: KnowledgeLocation) => void
  onOpenCanonical?: (id: string, section?: string) => void
}) {
  const load = useCallback((signal: AbortSignal) => knowledgeApi.search(query, signal, scope), [query, scope])
  const { data, error, loading, reload } = usePersonalResource(load)
  return (
    <WorkspaceSection title={`搜索结果 · ${query}`}>
      <WorkspaceStatus error={error} notice={loading ? '正在搜索…' : undefined} onRetry={reload} />
      {data && !data.matches.length && <p className="m-0 text-sm text-[var(--subtle)]">没有找到匹配内容。</p>}
      {data && <ul className="m-0 grid list-none gap-1 p-0">
        {data.matches.map((match, index) => (
          <li key={`${match.documentId}-${match.version}-${match.passageId}-${index}`}>
            <button type="button" onClick={() => {
              if (scope === 'canonical' && match.passageId === 'canonical' && onOpenCanonical) {
                onOpenCanonical(match.documentId, match.section)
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
  const [canonicalPreview, setCanonicalPreview] = useState<{ id: string; section?: string }>()
  const [editingCanonical, setEditingCanonical] = useState<CanonicalDocument>()
  const [removing, setRemoving] = useState<KnowledgeDocument>()
  const [scriptEditor, setScriptEditor] = useState<true | LeaderScriptDraft>()
  const [personalFilter, setPersonalFilter] = useState<PersonalFilter>('all')
  const [topicFilter, setTopicFilter] = useState<TopicFilter>('all')
  const [notice, setNotice] = useState<string>()
  const uploadBusy = uploads.some((item) => item.state === 'uploading')
  const activeTab: WorkspaceTab = isLeader ? tab : 'personal'

  function switchTab(next: WorkspaceTab) {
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
    setSearch(query.trim())
    setSearchRevision((revision) => revision + 1)
  }

  function openRemoval(document: KnowledgeDocument) {
    task.clearError()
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

  return (
    <>
      <header className="knowledge-header grid gap-2">
        <p className="m-0 text-sm text-[var(--subtle)]">
          {activeTab === 'personal'
            ? '上传 Markdown 或 TXT 个人资料，供后续对话检索和引用；团队制度与协议可在对话中直接查阅和下载。'
            : '按业务板块管理团队权威手册、原件附件与已发布团队话术；后台 AI 检索切片自动关联，无需逐条维护。'}
        </p>
        {isLeader && (
          <div className="flex flex-wrap gap-2" role="tablist" aria-label="知识库视图">
            <button type="button" role="tab" aria-selected={activeTab === 'personal'}
              className={`${activeTab === 'personal' ? 'button-primary' : 'button-secondary'} personal-action`}
              onClick={() => switchTab('personal')}>我的资料</button>
            <button type="button" role="tab" aria-selected={activeTab === 'team'}
              className={`${activeTab === 'team' ? 'button-primary' : 'button-secondary'} personal-action`}
              onClick={() => switchTab('team')}>团队资料管理</button>
          </div>
        )}
      </header>

      <div className="knowledge-actions flex flex-wrap gap-2">
        {activeTab === 'personal' && <>
          <input ref={uploadInput} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" multiple hidden onChange={(event) => {
            const selected = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ''
            void uploadItems(selected.map(prepareUpload))
          }} />
          <button type="button" className="button-primary personal-action" disabled={uploadBusy}
            onClick={() => uploadInput.current?.click()}><Upload size={16} aria-hidden="true" />上传资料</button>
        </>}
        {role && <button type="button" className="button-secondary personal-action" onClick={() => {
          setNotice(undefined)
          setScriptEditor(true)
        }}>沉淀话术</button>}
        <form className="flex min-w-[12rem] flex-1 gap-1.5" onSubmit={updateSearch}>
          <input className={personalInputClass} type="search" aria-label="搜索知识库"
            placeholder={activeTab === 'personal' ? '搜索我的个人资料与话术' : '搜索团队权威手册与话术'}
            maxLength={500} value={query} onChange={(event) => setQuery(event.target.value)} />
          <button type="submit" className="button-secondary personal-action"><Search size={16} aria-hidden="true" />搜索</button>
        </form>
      </div>
      {role && <WikiReview />}

      <WorkspaceStatus error={!removing ? task.error : undefined} notice={task.notice} />
      <WorkspaceStatus notice={notice} />

      {activeTab === 'personal' ? <>
        <WorkspaceStatus error={list.error} notice={list.loading ? '正在加载我的资料…' : undefined} onRetry={list.reload} />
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
        {search && <KnowledgeSearchResults key={`personal-${searchRevision}`} query={search} scope="personal" onOpenDocument={setLocation} />}
        {role && <WorkspaceSection title="待确认话术草稿">
          <WorkspaceStatus error={drafts.error} notice={drafts.loading ? '正在加载草稿…' : undefined} onRetry={drafts.reload} />
          {drafts.data?.drafts.length === 0 && <p className="m-0 text-sm text-[var(--subtle)]">暂无待确认草稿。</p>}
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
        {list.data && <>
          <div className="flex flex-wrap gap-2" role="group" aria-label="个人资料筛选">
            {(Object.keys(personalFilters) as PersonalFilter[]).map((value) => (
              <button key={value} type="button" aria-pressed={personalFilter === value}
                className={`${personalFilter === value ? 'button-primary' : 'button-secondary'} personal-action`}
                onClick={() => setPersonalFilter(value)}>{personalFilters[value]}</button>
            ))}
          </div>
          <WorkspaceSection title="我的资料">
            {personalDocuments?.length === 0 && (
              <p className="m-0 py-1 text-sm text-[var(--subtle)]">暂无个人资料。可点击上方「上传资料」导入 Markdown 或 TXT。</p>
            )}
            {personalDocuments && personalDocuments.length > 0 && <ul className="m-0 list-none p-0">
              {personalDocuments.map((document) => (
                <li key={document.id} className="flex flex-wrap items-center justify-between gap-2 border-0 border-t border-solid border-[var(--line)] py-2 first:border-t-0">
                  <div className="flex min-w-[9rem] flex-1 items-start gap-2 [overflow-wrap:anywhere]">
                    <FileText className="mt-0.5 shrink-0 text-[var(--accent-strong)]" size={16} aria-hidden="true" />
                    <div className="grid gap-1">
                      <strong className="text-sm">{document.title}</strong>
                      <p className="m-0 text-xs text-[var(--subtle)]">
                        {document.category === 'leader_script' ? 'Leader 经验话术' : documentState[document.status]}
                        {' · 版本 '}{document.version} · {document.passageCount} 段
                      </p>
                      {document.updatedAt && <p className="m-0 text-xs text-[var(--subtle)]">{displayPersonalDate(document.updatedAt)}</p>}
                      {document.error && <p className="m-0 text-xs text-[var(--warning)]">{document.error}</p>}
                      <KnowledgeFileActions document={document} canManage onChanged={list.reload} />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button type="button" className="button-secondary personal-action" onClick={() => setLocation({ id: document.id })}>查看</button>
                    {document.status === 'failed' && (
                      <button type="button" className="button-secondary personal-action" disabled={task.pending} onClick={() => void task.run(async () => {
                        await knowledgeApi.retry(document.id)
                        list.reload()
                        setSearchRevision((revision) => revision + 1)
                      }, '已重新提交导入。')}>重试导入</button>
                    )}
                    <button type="button" className="button-secondary personal-action" disabled={task.pending}
                      onClick={() => openRemoval(document)}>移除</button>
                  </div>
                </li>
              ))}
            </ul>}
          </WorkspaceSection>
        </>}
      </> : <>
        <WorkspaceStatus error={canonical.error} notice={canonical.loading ? '正在加载团队权威资料…' : undefined} onRetry={canonical.reload} />
        {search && <KnowledgeSearchResults key={`canonical-${searchRevision}`} query={search} scope="canonical"
          onOpenDocument={setLocation} onOpenCanonical={(id, section) => setCanonicalPreview({ id, section })} />}
        {canonical.data && <>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="业务板块筛选">
            <button type="button" aria-pressed={topicFilter === 'all'}
              className={`${topicFilter === 'all' ? 'button-primary' : 'button-secondary'} personal-action`}
              onClick={() => setTopicFilter('all')}>全部（{canonicalDocuments.length}）</button>
            {topicOrder.filter((topic) => (topicCounts.get(topic) ?? 0) > 0).map((topic) => (
              <button key={topic} type="button" aria-pressed={topicFilter === topic}
                className={`${topicFilter === topic ? 'button-primary' : 'button-secondary'} personal-action`}
                onClick={() => setTopicFilter(topic)}>{knowledgeTopicLabels[topic]}（{topicCounts.get(topic)}）</button>
            ))}
          </div>

          {groupedCanonical.length === 0 ? (
            <WorkspaceSection title="团队权威手册">
              <p className="m-0 py-1 text-sm text-[var(--subtle)]">
                暂无已整理的团队权威手册。可在服务端运行 <code>npm run knowledge:build-canonical</code> 归拢现有语料，或用 <code>npm run knowledge:import-canonical</code> 导入正式手册。
              </p>
            </WorkspaceSection>
          ) : groupedCanonical.map(({ topic, items }) => (
            <WorkspaceSection key={topic} title={`${knowledgeTopicLabels[topic]}（${items.length}）`}>
              <ul className="m-0 list-none p-0">
                {items.map((doc) => (
                  <li key={doc.id} className="flex flex-wrap items-start justify-between gap-2 border-0 border-t border-solid border-[var(--line)] py-2.5 first:border-t-0">
                    <div className="flex min-w-[11rem] flex-1 items-start gap-2 [overflow-wrap:anywhere]">
                      <BookOpen className="mt-0.5 shrink-0 text-[var(--accent-strong)]" size={16} aria-hidden="true" />
                      <div className="grid gap-1">
                        <strong className="text-sm">{doc.title}</strong>
                        {doc.summary && <p className="m-0 text-xs text-[var(--subtle)]">{doc.summary}</p>}
                        <p className="m-0 text-xs text-[var(--subtle)]">
                          {reviewState[doc.status]} · 版本 {doc.version} · {doc.sectionCount} 节 · 已关联后台 AI 切片 {doc.linkedCorpusCount} 份
                        </p>
                        <KnowledgeFileActions document={doc} canManage onChanged={canonical.reload} />
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <button type="button" className="button-secondary personal-action"
                        onClick={() => setCanonicalPreview({ id: doc.id })}>阅读手册</button>
                      <button type="button" className="button-secondary personal-action"
                        onClick={() => setEditingCanonical(doc)}>编辑分类</button>
                    </div>
                  </li>
                ))}
              </ul>
            </WorkspaceSection>
          ))}

          <WorkspaceSection title={`已发布团队话术（${teamScripts.length}）`}>
            {teamScripts.length === 0 ? (
              <p className="m-0 py-1 text-sm text-[var(--subtle)]">暂无已发布到团队的话术。可点上方「沉淀话术」提炼并发布。</p>
            ) : <ul className="m-0 list-none p-0">
              {teamScripts.map((document) => (
                <li key={document.id} className="flex flex-wrap items-center justify-between gap-2 border-0 border-t border-solid border-[var(--line)] py-2 first:border-t-0">
                  <div className="flex min-w-[9rem] flex-1 items-start gap-2 [overflow-wrap:anywhere]">
                    <FileText className="mt-0.5 shrink-0 text-[var(--accent-strong)]" size={16} aria-hidden="true" />
                    <div className="grid gap-1">
                      <strong className="text-sm">{document.title}</strong>
                      <p className="m-0 text-xs text-[var(--subtle)]">Leader 经验话术 · 版本 {document.version} · {document.passageCount} 段</p>
                      <KnowledgeFileActions document={document} canManage onChanged={canonical.reload} />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button type="button" className="button-secondary personal-action" onClick={() => setLocation({ id: document.id })}>查看</button>
                    <button type="button" className="button-secondary personal-action" disabled={task.pending}
                      onClick={() => openRemoval(document)}>撤回</button>
                  </div>
                </li>
              ))}
            </ul>}
          </WorkspaceSection>
        </>}
      </>}

      {role && scriptEditor && <LeaderScriptDialog role={role} initialDraft={scriptEditor === true ? undefined : scriptEditor}
        onChanged={scriptsChanged} onClose={() => setScriptEditor(undefined)} />}
      {location && <KnowledgePreview location={location} onClose={() => setLocation(undefined)} role={role}
        onFilesChanged={() => { list.reload(); if (isLeader) canonical.reload() }} />}
      {canonicalPreview && <CanonicalPreviewDialog id={canonicalPreview.id} sectionHeading={canonicalPreview.section}
        onClose={() => setCanonicalPreview(undefined)}
        onEdit={(doc) => { setCanonicalPreview(undefined); setEditingCanonical(doc) }}
        onFilesChanged={canonical.reload} />}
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
