import { Download, FileText, Search, Upload } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { LeaderScriptDialog } from './LeaderScriptDialog'
import { deleteKnowledgeFile, knowledgeApi, leaderScriptApi, uploadKnowledgeFile } from './personalApi'
import type { KnowledgeDocument, LeaderScriptDraft } from './personalApi'
import { displayPersonalDate, personalInputClass, WorkspaceSection, WorkspaceStatus } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import { WorkbenchDialog } from './WorkbenchDialogs'
import { downloadKnowledgeFile, errorMessage, formatFileSize } from './workbenchApi'
import type { AccountUser, KnowledgeCategory } from './workbenchApi'

type KnowledgeLocation = { id: string; passageId?: string; version?: string | number }

const documentState = { processing: '处理中', ready: '可用', failed: '导入失败' }
const reviewState = { sample: '待核样例', reviewed: '已审核' }
const filters = { all: '全部', policy: '正式资料', leader_script: 'Leader 话术', personal: '个人资料' } as const
type DocumentFilter = keyof typeof filters
const hasImportInProgress = ({ documents }: { documents: KnowledgeDocument[] }) =>
  documents.some((document) => document.status === 'processing')

const maximumUploadBytes = 256 * 1024

type Upload = { id: string; file: File } & (
  { state: 'uploading' } | { state: 'failed'; error: string; retryable: boolean }
)

function prepareUpload(file: File): Upload {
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

function KnowledgeFileActions({ document, canManage, onChanged, offerMarkdown = false }: {
  document: KnowledgeDocument; canManage: boolean; onChanged: () => void; offerMarkdown?: boolean;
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

function KnowledgeSearchResults({ query, onOpen }: { query: string; onOpen: (location: KnowledgeLocation) => void }) {
  const load = useCallback((signal: AbortSignal) => knowledgeApi.search(query, signal), [query])
  const { data, error, loading, reload } = usePersonalResource(load)
  return (
    <WorkspaceSection title={`搜索结果 · ${query}`}>
      <WorkspaceStatus error={error} notice={loading ? '正在搜索…' : undefined} onRetry={reload} />
      {data && !data.matches.length && <p className="m-0 text-sm text-[var(--subtle)]">没有找到匹配段落。</p>}
      {data && <ul className="m-0 grid list-none gap-1 p-0">
        {data.matches.map((match) => (
          <li key={JSON.stringify([match.documentId, match.version, match.passageId])}>
            <button type="button" onClick={() => onOpen({ id: match.documentId, passageId: match.passageId, version: match.version })}
              className="grid w-full gap-1 rounded-lg border-0 bg-transparent px-2 py-2 text-left hover:bg-[var(--wash)] [overflow-wrap:anywhere]">
              <strong className="text-sm">{match.title} · {match.section}</strong>
              {(match.visibility || match.category === 'leader_script') && <span className="text-xs text-[var(--subtle)]">
                {knowledgeOrigin(match.visibility ?? 'team', match.status, match.category)}
              </span>}
              <span className="line-clamp-2 text-sm text-[var(--subtle)]">{match.text}</span>
            </button>
          </li>
        ))}
      </ul>}
    </WorkspaceSection>
  )
}

export function KnowledgeWorkspace({ role }: { role?: AccountUser['role'] }) {
  const list = usePersonalResource(knowledgeApi.list, hasImportInProgress)
  const loadDrafts = useCallback((signal: AbortSignal) => role ? leaderScriptApi.list(signal)
    : Promise.resolve({ drafts: [] }), [role])
  const drafts = usePersonalResource(loadDrafts)
  const task = usePersonalTask()
  const uploadInput = useRef<HTMLInputElement>(null)
  const uploading = useRef(false)
  const [uploads, setUploads] = useState<Upload[]>([])
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [searchRevision, setSearchRevision] = useState(0)
  const [location, setLocation] = useState<KnowledgeLocation>()
  const [removing, setRemoving] = useState<KnowledgeDocument>()
  const [scriptEditor, setScriptEditor] = useState<true | LeaderScriptDraft>()
  const [filter, setFilter] = useState<DocumentFilter>('all')
  const [scriptNotice, setScriptNotice] = useState<string>()
  const uploadBusy = uploads.some((item) => item.state === 'uploading')

  function openPreview(loc: KnowledgeLocation) {
    setLocation(loc)
  }

  function closePreview() {
    setLocation(undefined)
  }

  async function uploadItems(items: Upload[]) {
    if (uploading.current || !items.length) return
    const queue = items.map((item): Upload => item.state === 'failed' && item.retryable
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

  function renderDocuments(visibility: KnowledgeDocument['visibility']) {
    const documents = list.data?.documents.filter((item) => item.visibility === visibility && (
      filter === 'all' || filter === 'personal' || (filter === 'policy' ? item.category !== 'leader_script' : item.category === 'leader_script')
    ))
    return (
      <WorkspaceSection title={visibility === 'personal' ? '个人资料' : '团队资料'}>
        {documents?.length === 0 && <p className="m-0 py-1 text-sm text-[var(--subtle)]">暂无{visibility === 'personal' ? '个人' : '可访问的团队'}资料。</p>}
        {documents && <ul className="m-0 list-none p-0">
          {documents.map((document) => (
            <li key={document.id} className="flex flex-wrap items-center justify-between gap-2 border-0 border-t border-solid border-[var(--line)] py-2 first:border-t-0">
              <div className="flex min-w-[9rem] flex-1 items-start gap-2 [overflow-wrap:anywhere]">
                <FileText className="mt-0.5 shrink-0 text-[var(--accent-strong)]" size={16} aria-hidden="true" />
                <div>
                  <strong className="text-sm">{document.title}</strong>
                  <p className="m-0 text-xs text-[var(--subtle)]">
                    {document.category === 'leader_script' ? 'Leader 经验话术'
                      : visibility === 'team' && document.reviewStatus ? reviewState[document.reviewStatus] : documentState[document.status]}
                    {' · 版本 '}{document.version} · {document.passageCount} 段
                  </p>
                  {document.updatedAt && <p className="m-0 text-xs text-[var(--subtle)]">{displayPersonalDate(document.updatedAt)}</p>}
                  {document.error && <p className="m-0 text-xs text-[var(--warning)]">{document.error}</p>}
                  <KnowledgeFileActions document={document} canManage={visibility === 'personal' || role === 'leader'} onChanged={list.reload} />
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button type="button" className="button-secondary personal-action" onClick={() => openPreview({ id: document.id })}>查看</button>
                {visibility === 'personal' && document.status === 'failed' && (
                  <button type="button" className="button-secondary personal-action" disabled={task.pending} onClick={() => void task.run(async () => {
                    await knowledgeApi.retry(document.id)
                    list.reload()
                    setSearchRevision((revision) => revision + 1)
                  }, '已重新提交导入。')}>重试导入</button>
                )}
                {visibility === 'personal' && <button type="button" className="button-secondary personal-action" disabled={task.pending}
                  onClick={() => openRemoval(document)}>移除</button>}
                {visibility === 'team' && document.category === 'leader_script' && role === 'leader' &&
                  <button type="button" className="button-secondary personal-action" disabled={task.pending}
                    onClick={() => openRemoval(document)}>撤回</button>}
              </div>
            </li>
          ))}
        </ul>}
      </WorkspaceSection>
    )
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
      setScriptNotice(message)
      list.reload()
      setSearchRevision((revision) => revision + 1)
    }
  }

  const withdrawing = removing?.visibility === 'team'
  const removalAction = withdrawing ? '撤回' : '移除'

  return (
    <>
      <header className="grid gap-1">
        <p className="m-0 text-sm text-[var(--subtle)]">上传 Markdown 或 TXT，供后续对话检索和引用。</p>
      </header>
      <div className="flex flex-wrap gap-2">
        <input ref={uploadInput} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" multiple hidden onChange={(event) => {
          const selected = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          void uploadItems(selected.map(prepareUpload))
        }} />
        <button type="button" className="button-primary personal-action" disabled={uploadBusy}
          onClick={() => uploadInput.current?.click()}><Upload size={16} aria-hidden="true" />上传资料</button>
        {role && <button type="button" className="button-secondary personal-action" onClick={() => {
          setScriptNotice(undefined)
          setScriptEditor(true)
        }}>沉淀话术</button>}
        <form className="flex min-w-[12rem] flex-1 gap-1.5" onSubmit={updateSearch}>
          <input className={personalInputClass} type="search" aria-label="搜索知识库" placeholder="搜索资料原文"
            maxLength={500} value={query} onChange={(event) => setQuery(event.target.value)} />
          <button type="submit" className="button-secondary personal-action"><Search size={16} aria-hidden="true" />搜索</button>
        </form>
      </div>
      <WorkspaceStatus error={list.error} notice={list.loading ? '正在加载知识库…' : undefined} onRetry={list.reload} />
      <WorkspaceStatus error={!removing ? task.error : undefined} notice={task.notice} />
      <WorkspaceStatus notice={scriptNotice} />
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
      {search && <KnowledgeSearchResults key={searchRevision} query={search} onOpen={openPreview} />}
      {role && <WorkspaceSection title="待确认话术草稿">
        <WorkspaceStatus error={drafts.error} notice={drafts.loading ? '正在加载草稿…' : undefined} onRetry={drafts.reload} />
        {drafts.data?.drafts.length === 0 && <p className="m-0 text-sm text-[var(--subtle)]">暂无待确认草稿。</p>}
        {drafts.data?.drafts.length ? <ul className="m-0 grid list-none gap-2 p-0">
          {drafts.data.drafts.map((draft) => <li key={draft.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{draft.title}</span>
            <button type="button" className="button-secondary personal-action" onClick={() => {
              setScriptNotice(undefined)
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
        <div className="flex flex-wrap gap-2" role="group" aria-label="资料分类">
          {(Object.keys(filters) as DocumentFilter[]).map((value) => <button key={value} type="button"
            aria-pressed={filter === value} className={`${filter === value ? 'button-primary' : 'button-secondary'} personal-action`}
            onClick={() => setFilter(value)}>{filters[value]}</button>)}
        </div>
        {filter !== 'policy' && renderDocuments('personal')}
        {filter !== 'personal' && renderDocuments('team')}
      </>}
      {role && scriptEditor && <LeaderScriptDialog role={role} initialDraft={scriptEditor === true ? undefined : scriptEditor}
        onChanged={scriptsChanged} onClose={() => setScriptEditor(undefined)} />}
      {location && <KnowledgePreview location={location} onClose={closePreview} role={role} onFilesChanged={list.reload} />}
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
            setSearchRevision((revision) => revision + 1)
          }, `资料已${removalAction}。`)}>{task.pending ? `正在${removalAction}…` : `确认${removalAction}`}</button>
        </div>
      </WorkbenchDialog>}
    </>
  )
}
