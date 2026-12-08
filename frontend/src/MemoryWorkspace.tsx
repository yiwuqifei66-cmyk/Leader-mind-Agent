import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { memoryApi } from './personalApi'
import type { MemoryItem, MemoryJob, MemoryKind, MemorySource } from './personalApi'
import { displayPersonalDate, personalInputClass, WorkspaceSection, WorkspaceStatus } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import { WorkbenchDialog } from './WorkbenchDialogs'
import type { ConversationSummary } from './workbenchApi'

const jobState = { queued: '排队中', running: '正在提炼', completed: '已完成', failed: '提炼失败' }
const memoryState = { active: '已记住', pending: '待确认', suspended: '待复核' }
const hasRunningJobs = ({ jobs }: { jobs: MemoryJob[] }) => jobs.some((job) => job.status === 'queued' || job.status === 'running')

function MemoryFields({ kind, scope, onKind, onScope }: {
  kind: MemoryKind; scope: string; onKind: (value: MemoryKind) => void; onScope: (value: string) => void
}) {
  return (
    <div className="grid gap-2">
      <label className="grid gap-1 text-sm">类型
        <select className={personalInputClass} value={kind} onChange={(event) => onKind(event.target.value === 'fact' ? 'fact' : 'preference')}>
          <option value="preference">个人偏好</option><option value="fact">背景事实</option>
        </select>
      </label>
      <label className="grid gap-1 text-sm">适用范围
        <input value={scope} onChange={(event) => onScope(event.target.value)} className={personalInputClass} maxLength={120} required />
      </label>
    </div>
  )
}

function MemoryForm({ title, children, pending, message, error, onClose, onSubmit }: {
  title: string; children: ReactNode; pending: boolean; message: string; error?: string; onClose: () => void; onSubmit: (event: FormEvent<HTMLFormElement>) => void
}) {
  return (
    <WorkbenchDialog title={title} onClose={() => { if (!pending) onClose() }}>
      <form className="grid gap-3 pt-2" onSubmit={onSubmit}>
        {children}<WorkspaceStatus error={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="button-secondary" disabled={pending} onClick={onClose}>取消</button>
          <button type="submit" className="button-primary" disabled={pending}>{pending ? '正在保存…' : message}</button>
        </div>
      </form>
    </WorkbenchDialog>
  )
}

export function RememberMessageDialog({ messageId, text, onClose, onSaved }: {
  messageId: string; text: string; onClose: () => void; onSaved: () => void
}) {
  const task = usePersonalTask()
  const [kind, setKind] = useState<MemoryKind>('preference')
  const [scope, setScope] = useState('通用')

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!scope.trim()) return
    void task.run(async () => {
      await memoryApi.save({ messageId, kind, scope: scope.trim() })
      onSaved()
    })
  }

  return (
    <MemoryForm title="记住这点" pending={task.pending} error={task.error} message="确认记住" onSubmit={save} onClose={onClose}>
      <p className="m-0 rounded-lg bg-[var(--wash)] p-2.5 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{text.slice(0, 600).trim()}</p>
      {text.length > 600 && <p className="m-0 text-xs text-[var(--subtle)]">本次记住原话的前 600 个字符。</p>}
      <MemoryFields kind={kind} scope={scope} onKind={setKind} onScope={setScope} />
    </MemoryForm>
  )
}

function EditMemory({ item, onClose, onSaved }: { item: MemoryItem; onClose: () => void; onSaved: () => void }) {
  const task = usePersonalTask()
  const [text, setText] = useState(item.text)
  const [kind, setKind] = useState(item.kind)
  const [scope, setScope] = useState(item.scope)
  const confirm = item.status !== 'active'

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!text.trim() || !scope.trim()) return
    const fields = {
      ...(text.trim() !== item.text ? { text: text.trim() } : {}),
      ...(kind !== item.kind ? { kind } : {}),
      ...(scope.trim() !== item.scope ? { scope: scope.trim() } : {}),
      ...(confirm ? { action: 'confirm' as const } : {}),
    }
    if (!Object.keys(fields).length) { onClose(); return }
    void task.run(async () => {
      await memoryApi.update(item.id, fields)
      onSaved()
    })
  }

  return (
    <MemoryForm title={confirm ? '确认候选记忆' : '修改记忆'} pending={task.pending} error={task.error}
      message={confirm ? '确认记住' : '保存修改'} onSubmit={save} onClose={onClose}>
      <label className="grid gap-1 text-sm">记忆正文
        <textarea rows={4} maxLength={600} value={text} onChange={(event) => setText(event.target.value)} className={personalInputClass} required />
      </label>
      <MemoryFields kind={kind} scope={scope} onKind={setKind} onScope={setScope} />
    </MemoryForm>
  )
}

export function MemoryWorkspace({ conversations, selectedId, onOpenSource, onMemoryChanged }: {
  conversations: ConversationSummary[]; selectedId?: string; onOpenSource: (source: MemorySource) => void; onMemoryChanged: (id: string) => void
}) {
  const items = usePersonalResource(memoryApi.list)
  const jobs = usePersonalResource(memoryApi.jobs, hasRunningJobs)
  const task = usePersonalTask()
  const [tab, setTab] = useState<'active' | 'review'>('active')
  const [conversationId, setConversationId] = useState('')
  const [excerpt, setExcerpt] = useState('')
  const [ownWords, setOwnWords] = useState(false)
  const [editing, setEditing] = useState<MemoryItem>()
  const [removing, setRemoving] = useState<MemoryItem>()
  const previousJobs = useRef<string | undefined>(undefined)
  const focusedId = useRef<string | undefined>(undefined)
  const selectedItemRef = useRef<HTMLLIElement>(null)
  const jobStates = jobs.data?.jobs.map(({ id, status }) => `${id}:${status}`).sort().join('|')

  useEffect(() => {
    if (jobStates === undefined) return
    const previous = previousJobs.current
    previousJobs.current = jobStates
    if (previous !== undefined && jobStates !== previous) items.reload()
  }, [jobStates, items.reload])

  useEffect(() => {
    const selected = items.data?.items.find((item) => item.id === selectedId)
    if (!selected || selectedId === focusedId.current) return
    const wantedTab = selected.status === 'active' ? 'active' : 'review'
    if (tab !== wantedTab) { setTab(wantedTab); return }
    focusedId.current = selectedId
    selectedItemRef.current?.focus()
  }, [items.data, selectedId, tab])

  function extract(input: { conversationId: string } | { text: string }) {
    void task.run(async () => {
      await memoryApi.extract(input)
      if ('text' in input) { setExcerpt(''); setOwnWords(false) }
      jobs.reload()
      items.reload()
    }, '提炼任务已提交，可在下方查看进度。')
  }

  const visibleItems = items.data?.items.filter((item) => (item.status === 'active') === (tab === 'active'))

  return (
    <>
      <header className="grid gap-1">
        <p className="m-0 text-sm text-[var(--subtle)]">核对已记住的偏好、背景和候选来源。</p>
      </header>
      <WorkspaceStatus error={!removing ? task.error : undefined} notice={task.notice} />
      <WorkspaceSection title="记忆条目">
        <div className="mb-2 flex flex-wrap gap-2" role="group" aria-label="记忆状态筛选">
          <button type="button" className="button-secondary personal-action" aria-pressed={tab === 'active'} onClick={() => setTab('active')}>已记住</button>
          <button type="button" className="button-secondary personal-action" aria-pressed={tab === 'review'} onClick={() => setTab('review')}>待确认</button>
        </div>
        <WorkspaceStatus error={items.error} notice={items.loading ? '正在加载记忆…' : undefined} onRetry={items.reload} />
        {visibleItems?.length === 0 && <p className="m-0 text-sm text-[var(--subtle)]">{tab === 'active' ? '还没有已记住的条目。' : '没有待确认或待复核的记忆。'}</p>}
        {visibleItems && <ul className="m-0 grid list-none gap-2 p-0">
          {visibleItems.map((item) => (
            <li key={item.id} ref={item.id === selectedId ? selectedItemRef : undefined} tabIndex={item.id === selectedId ? -1 : undefined}
              className="grid gap-1.5 rounded-lg border border-solid border-[var(--line)] p-2.5 [overflow-wrap:anywhere]">
              <p className="m-0 text-sm font-semibold whitespace-pre-wrap">{item.text}</p>
              <p className="m-0 text-xs text-[var(--subtle)]">{memoryState[item.status]} · {item.kind === 'fact' ? '背景事实' : '个人偏好'} · {item.scope} · 版本 {item.version} · {displayPersonalDate(item.updatedAt)}</p>
              {item.confirmedAt && <p className="m-0 text-xs text-[var(--subtle)]">本人确认于 {displayPersonalDate(item.confirmedAt)}</p>}
              {item.sources.length > 0 && (
                <details className="text-sm text-[var(--subtle)]">
                  <summary className="cursor-pointer">来源（{item.sources.length}）</summary>
                  <ul className="my-1 grid gap-1.5 pl-5">
                    {item.sources.map((source, index) => (
                      <li key={index}>
                        <span className="mr-1 text-xs">{source.kind === 'message' ? '站内发言' : source.kind === 'paste' ? '粘贴的本人发言' : '本人确认'} ·</span>
                        {source.quote}
                        {source.conversationId && <button type="button" className="ml-1 rounded-md border-0 bg-transparent px-1 text-sm text-[var(--accent-strong)] underline" onClick={() => onOpenSource(source)}>查看来源</button>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <div className="flex flex-wrap gap-1.5">
                <button type="button" className="button-secondary personal-action" onClick={() => setEditing(item)}>{item.status === 'active' ? '修改' : '核对并确认'}</button>
                <button type="button" className="button-secondary personal-action" disabled={task.pending} onClick={() => {
                  task.clearError()
                  setRemoving(item)
                }}>删除</button>
              </div>
            </li>
          ))}
        </ul>}
      </WorkspaceSection>

      <WorkspaceSection title="提炼过往对话">
        <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); if (conversationId) extract({ conversationId }) }}>
          <label className="grid gap-1 text-sm">站内对话
            <select className={personalInputClass} value={conversationId} onChange={(event) => setConversationId(event.target.value)}>
              <option value="">选择一段已有对话</option>
              {conversations.map(({ id, title }) => <option value={id} key={id}>{title}</option>)}
            </select>
          </label>
          <button type="submit" className="button-secondary personal-action justify-self-start" disabled={task.pending || !conversationId}>提炼所选对话</button>
        </form>
        <form className="mt-3 grid gap-2 border-0 border-t border-solid border-[var(--line)] pt-3" onSubmit={(event) => {
          event.preventDefault()
          if (ownWords && excerpt.trim()) extract({ text: excerpt.trim() })
        }}>
          <label className="grid gap-1 text-sm">粘贴旧聊天中的本人发言
            <textarea rows={3} maxLength={6000} className={personalInputClass} value={excerpt} onChange={(event) => { setExcerpt(event.target.value); setOwnWords(false) }} />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={ownWords} onChange={(event) => setOwnWords(event.target.checked)} />我确认这些文字是我的发言
          </label>
          <button type="submit" className="button-secondary personal-action justify-self-start" disabled={task.pending || !ownWords || !excerpt.trim()}>提炼粘贴内容</button>
        </form>
      </WorkspaceSection>

      <WorkspaceSection title="提炼任务">
        <WorkspaceStatus error={jobs.error} notice={jobs.loading ? '正在查询提炼任务…' : undefined} onRetry={jobs.reload} />
        {jobs.data?.jobs.length === 0 && <p className="m-0 text-sm text-[var(--subtle)]">暂无提炼任务。</p>}
        {jobs.data && <ul className="m-0 grid list-none gap-1 p-0">
          {jobs.data.jobs.map((job) => (
            <li key={job.id} className="flex flex-wrap items-center gap-2 py-1 text-sm [overflow-wrap:anywhere]">
              <strong>{jobState[job.status]}</strong><span className="text-[var(--subtle)]">{displayPersonalDate(job.createdAt)}</span>
              {job.summary && <details className="basis-full text-[var(--subtle)]">
                <summary className="cursor-pointer">查看提炼摘要</summary>
                <p className="m-0 whitespace-pre-wrap pl-2">{job.summary}</p>
              </details>}
              {job.error && <span className="text-[var(--warning)]">{job.error}</span>}
              {job.status === 'failed' && <button type="button" className="button-secondary personal-action" disabled={task.pending}
                onClick={() => void task.run(async () => { await memoryApi.retry(job.id); jobs.reload() }, '已重新提交提炼。')}>重试提炼</button>}
            </li>
          ))}
        </ul>}
      </WorkspaceSection>
      {editing && <EditMemory item={editing} onClose={() => setEditing(undefined)} onSaved={() => {
        onMemoryChanged(editing.id)
        setEditing(undefined)
        items.reload()
      }} />}
      {removing && <MemoryForm title="删除记忆" pending={task.pending} message="确认删除" error={task.error}
        onClose={() => setRemoving(undefined)} onSubmit={(event) => {
          event.preventDefault()
          void task.run(async () => {
            await memoryApi.remove(removing.id)
            onMemoryChanged(removing.id)
            setRemoving(undefined)
            items.reload()
          }, '记忆已删除。')
        }}>
        <p className="m-0 text-sm [overflow-wrap:anywhere]">删除「{removing.text}」后，后续对话将不再使用它。</p>
      </MemoryForm>}
    </>
  )
}
