import { useState } from 'react'
import type { FormEvent } from 'react'
import { leaderScriptApi } from './personalApi'
import type { LeaderScriptDraft, LeaderScriptFields, LeaderScriptInput, ScriptVisibility } from './personalApi'
import { personalInputClass, WorkspaceStatus } from './PersonalWorkspace'
import { usePersonalTask } from './usePersonalResource'
import { WorkbenchDialog } from './WorkbenchDialogs'
import type { AccountUser } from './workbenchApi'

const textFields = [
  { key: 'title', label: '标题', maxLength: 120 },
  { key: 'scenario', label: '适用场景与对象', maxLength: 600, rows: 3 },
  { key: 'scriptBody', label: '核心话术', maxLength: 12_000, rows: 6 },
  { key: 'boundaries', label: '使用边界与例外', maxLength: 2_000, rows: 3 },
] as const

export function LeaderScriptDialog({ initialDraft, source, role, onClose, onChanged }: {
  initialDraft?: LeaderScriptDraft
  source?: LeaderScriptInput
  role: AccountUser['role']
  onClose: () => void
  onChanged: (message?: string) => void
}) {
  const task = usePersonalTask()
  const [draft, setDraft] = useState(initialDraft)
  const [rawText, setRawText] = useState(source?.rawText ?? '')
  const [campuses, setCampuses] = useState(initialDraft?.scope.campus?.kind === 'specific'
    ? initialDraft.scope.campus.names.join('、') : '')
  const [confirmTeam, setConfirmTeam] = useState(false)

  function extract(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void task.run(async () => {
      const next = await leaderScriptApi.extract({ ...source, rawText })
      setDraft(next)
      setCampuses(next.scope.campus?.kind === 'specific' ? next.scope.campus.names.join('、') : '')
      onChanged()
    })
  }

  function save(form: HTMLFormElement, visibility?: ScriptVisibility) {
    if (!draft || !form.reportValidity()) return
    const { id, title, scenario, scriptBody, boundaries, scope } = draft
    const names = campuses.split(/[、，,]/u).map((name) => name.trim()).filter(Boolean)
    const fields: LeaderScriptFields = { title, scenario, scriptBody, boundaries,
      scope: { ...scope, campus: names.length ? { kind: 'specific', names }
        : { kind: scope.campus?.kind === 'all' ? 'all' : 'unknown' } } }
    void task.run(async () => {
      await leaderScriptApi.edit(id, fields)
      onChanged()
      if (visibility) await leaderScriptApi.publish(id, visibility)
      onChanged(visibility === 'team' ? '话术已发布到团队知识库。' : visibility === 'personal' ? '话术已存入个人知识库。' : '话术草稿已保存。')
      onClose()
    })
  }

  return (
    <WorkbenchDialog title={draft ? '确认话术草稿' : '沉淀话术'} onClose={() => { if (!task.pending) onClose() }}>
      <WorkspaceStatus error={task.error} />
      {!draft ? (
        <form onSubmit={extract} aria-busy={task.pending}>
          {source?.scenarioHint && <p className="dialog-copy whitespace-pre-wrap [overflow-wrap:anywhere]">{source.scenarioHint}</p>}
          <label className="dialog-field">
            <span>原话</span>
            <textarea required rows={7} maxLength={12_000} value={rawText} onChange={(event) => setRawText(event.target.value)}
              disabled={task.pending} placeholder="粘贴需要整理的原话" />
          </label>
          <div className="dialog-actions">
            <button type="submit" className="button-primary" disabled={task.pending || !rawText.trim()}>
              {task.pending ? '正在提炼…' : '提炼整理'}
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); save(event.currentTarget) }} aria-busy={task.pending}>
          <fieldset disabled={task.pending || confirmTeam} className="m-0 min-w-0 border-0 p-0">
            {textFields.map((field) => {
              const props = { required: true, maxLength: field.maxLength, value: draft[field.key],
                onChange: (event: { target: { value: string } }) => setDraft({ ...draft, [field.key]: event.target.value }) }
              return <label className="dialog-field" key={field.key}>
                <span>{field.label}</span>
                {'rows' in field ? <textarea {...props} rows={field.rows} /> : <input {...props} className={personalInputClass} />}
              </label>
            })}
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="dialog-field">
                <span>适用校区</span>
                <input className={personalInputClass} value={campuses} maxLength={1_500} placeholder="多个校区用顿号分隔"
                  onChange={(event) => setCampuses(event.target.value)} />
              </label>
              <label className="dialog-field">
                <span>试听形式</span>
                <select className={personalInputClass} value={draft.scope.format ?? 'unknown'} onChange={(event) => {
                  const format = event.target.value as LeaderScriptFields['scope']['format']
                  setDraft({ ...draft, scope: { ...draft.scope, format } })
                }}>
                  <option value="unknown">待确认</option><option value="any">不限</option>
                  <option value="online">线上</option><option value="offline">线下</option>
                </select>
              </label>
            </div>
          </fieldset>
          {confirmTeam && <p className="dialog-copy">发布后，团队成员可以检索并查看这份话术。请先确认正文已脱敏。</p>}
          <div className="dialog-actions flex-wrap">
            {confirmTeam ? <>
              <button type="button" className="button-secondary" disabled={task.pending} onClick={() => setConfirmTeam(false)}>返回编辑</button>
              <button type="button" className="button-primary" disabled={task.pending} onClick={(event) => {
                if (event.currentTarget.form) save(event.currentTarget.form, 'team')
              }}>{task.pending ? '正在发布…' : '确认发布到团队'}</button>
            </> : <>
              <button type="submit" className="button-secondary" disabled={task.pending}>保存草稿</button>
              <button type="button" className="button-primary" disabled={task.pending} onClick={(event) => {
                if (event.currentTarget.form) save(event.currentTarget.form, 'personal')
              }}>存入个人知识库</button>
              {role === 'leader' && <button type="button" className="button-secondary" disabled={task.pending} onClick={(event) => {
                if (event.currentTarget.form?.reportValidity()) setConfirmTeam(true)
              }}>发布到团队知识库</button>}
            </>}
          </div>
        </form>
      )}
    </WorkbenchDialog>
  )
}
