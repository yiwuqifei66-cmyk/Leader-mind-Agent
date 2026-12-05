import { FileText, Search, Upload } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { knowledgeApi } from './personalApi'
import type { KnowledgeDocument } from './personalApi'
import { displayPersonalDate, personalInputClass, WorkspaceSection, WorkspaceStatus } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import { WorkbenchDialog } from './WorkbenchDialogs'
import { errorMessage } from './workbenchApi'

type KnowledgeLocation = { id: string; passageId?: string; version?: string | number }

const documentState = { processing: '处理中', ready: '可用', failed: '导入失败' }
const reviewState = { sample: '待核样例', reviewed: '已审核' }
const hasImportInProgress = ({ documents }: { documents: KnowledgeDocument[] }) =>
  documents.some((document) => document.status === 'processing')

type Upload = { id: string; file: File; state: 'uploading' | 'failed'; error?: string }

function knowledgeOrigin(visibility: KnowledgeDocument['visibility'], reviewStatus?: KnowledgeDocument['reviewStatus']) {
  if (visibility === 'personal') return '个人资料'
  return reviewStatus ? `团队资料 · ${reviewState[reviewStatus]}` : '团队资料'
}

function KnowledgePreview({ location, onClose }: { location: KnowledgeLocation; onClose: () => void }) {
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
          <p className="m-0 text-[var(--subtle)]">{data.name} · 版本 {data.version} · {knowledgeOrigin(data.visibility, data.reviewStatus)}</p>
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
              {match.visibility && <span className="text-xs text-[var(--subtle)]">{knowledgeOrigin(match.visibility, match.status)}</span>}
              <span className="line-clamp-2 text-sm text-[var(--subtle)]">{match.text}</span>
            </button>
          </li>
        ))}
      </ul>}
    </WorkspaceSection>
  )
}

export function KnowledgeWorkspace() {
  const list = usePersonalResource(knowledgeApi.list, hasImportInProgress)
  const task = usePersonalTask()
  const uploadInput = useRef<HTMLInputElement>(null)
  const uploading = useRef(false)
  const [uploads, setUploads] = useState<Upload[]>([])
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [searchRevision, setSearchRevision] = useState(0)
  const [location, setLocation] = useState<KnowledgeLocation>()
  const [removing, setRemoving] = useState<KnowledgeDocument>()
  const uploadBusy = uploads.some((item) => item.state === 'uploading')

  function openPreview(loc: KnowledgeLocation) {
    setLocation(loc)
  }

  function closePreview() {
    setLocation(undefined)
  }

  async function uploadItems(items: Upload[]) {
    if (uploading.current || !items.length) return
    uploading.current = true
    const ids = new Set(items.map(({ id }) => id))
    setUploads((current) => [...current.filter(({ id }) => !ids.has(id)), ...items.map((item) => ({ ...item, state: 'uploading' as const }))])
    try {
      for (const item of items) {
        try {
          await knowledgeApi.upload(item.file)
          setUploads((current) => current.filter(({ id }) => id !== item.id))
          list.reload()
          setSearchRevision((revision) => revision + 1)
        } catch (error) {
          setUploads((current) => current.map((entry) => entry.id === item.id
            ? { ...entry, state: 'failed', error: errorMessage(error) } : entry))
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
    const documents = list.data?.documents.filter((item) => item.visibility === visibility)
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
                    {visibility === 'team' && document.reviewStatus ? reviewState[document.reviewStatus] : documentState[document.status]}
                    {' · 版本 '}{document.version} · {document.passageCount} 段
                  </p>
                  {document.updatedAt && <p className="m-0 text-xs text-[var(--subtle)]">{displayPersonalDate(document.updatedAt)}</p>}
                  {document.error && <p className="m-0 text-xs text-[var(--warning)]">{document.error}</p>}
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
                  onClick={() => setRemoving(document)}>移除</button>}
              </div>
            </li>
          ))}
        </ul>}
      </WorkspaceSection>
    )
  }

  function closeRemoval() {
    if (task.pending) return
    setRemoving(undefined)
  }

  return (
    <>
      <header className="grid gap-1">
        <p className="m-0 text-sm text-[var(--subtle)]">上传 Markdown 或 TXT，供后续对话检索和引用。</p>
      </header>
      <div className="flex flex-wrap gap-2">
        <input ref={uploadInput} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" multiple hidden onChange={(event) => {
          const selected = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          void uploadItems(selected.map((file) => ({ id: crypto.randomUUID(), file, state: 'uploading' })))
        }} />
        <button type="button" className="button-primary personal-action" disabled={uploadBusy}
          onClick={() => uploadInput.current?.click()}><Upload size={16} aria-hidden="true" />上传资料</button>
        <form className="flex min-w-[12rem] flex-1 gap-1.5" onSubmit={updateSearch}>
          <input className={personalInputClass} type="search" aria-label="搜索知识库" placeholder="搜索资料原文"
            maxLength={500} value={query} onChange={(event) => setQuery(event.target.value)} />
          <button type="submit" className="button-secondary personal-action"><Search size={16} aria-hidden="true" />搜索</button>
        </form>
      </div>
      <WorkspaceStatus error={list.error} notice={list.loading ? '正在加载知识库…' : undefined} onRetry={list.reload} />
      <WorkspaceStatus error={!removing ? task.error : undefined} notice={task.notice} />
      {uploads.length > 0 && <WorkspaceSection title="上传队列">
        <ul className="m-0 grid list-none gap-2 p-0">
          {uploads.map((item) => <li key={item.id} className="flex flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]">
            <span className="min-w-0 flex-1">{item.file.name} · {item.state === 'uploading' ? '正在上传' : item.error}</span>
            {item.state === 'failed' && <button type="button" className="button-secondary personal-action" disabled={uploadBusy}
              onClick={() => void uploadItems([item])}>重试上传</button>}
          </li>)}
        </ul>
      </WorkspaceSection>}
      {search && <KnowledgeSearchResults key={searchRevision} query={search} onOpen={openPreview} />}
      {list.data && renderDocuments('personal')}
      {list.data && renderDocuments('team')}
      {location && <KnowledgePreview location={location} onClose={closePreview} />}
      {removing && <WorkbenchDialog title="移除个人资料" onClose={closeRemoval}>
        <p className="text-sm [overflow-wrap:anywhere]">移除「{removing.title}」后，它不再供对话检索和预览。</p>
        <WorkspaceStatus error={task.error} />
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="button-secondary" onClick={closeRemoval} disabled={task.pending}>取消</button>
          <button type="button" className="button-primary" disabled={task.pending} onClick={() => void task.run(async () => {
            await knowledgeApi.remove(removing.id)
            setRemoving(undefined)
            list.reload()
            setSearchRevision((revision) => revision + 1)
          }, '资料已移除。')}>{task.pending ? '正在移除…' : '确认移除'}</button>
        </div>
      </WorkbenchDialog>}
    </>
  )
}
