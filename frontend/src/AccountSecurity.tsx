import { useEffect, useId, useState, type FormEvent } from 'react'
import { passwordProblem } from '../../backend/src/password-policy'
import { canSendCredentials } from './credentialForm'
import { authenticationRequiredEvent, post } from './workbenchApi'

export const accountChangeKey = 'leader-mind-agent.account-change'
export function notifyOtherTabs() {
  try {
    window.localStorage.setItem(accountChangeKey, crypto.randomUUID())
  } catch {
    // Other tabs can still recheck the session when they regain focus.
  }
}

function signedOut() {
  notifyOtherTabs()
  window.dispatchEvent(new Event(authenticationRequiredEvent))
}

export function AccountSecurity({ accountName }: { accountName: string }) {
  const uid = useId()
  const [editing, setEditing] = useState(false)
  const [proof, setProof] = useState('')
  const [next, setNext] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const issue = passwordProblem(next, accountName)
  function clear() {
    setProof('')
    setNext('')
    setError('')
  }
  useEffect(() => {
    window.addEventListener('pagehide', clear)
    return () => window.removeEventListener('pagehide', clear)
  }, [])
  async function act(all: boolean) {
    if (busy) return
    if (!canSendCredentials(window.location, window.isSecureContext)) {
      setError('请通过工作台的 HTTPS 地址操作账号。')
      return
    }
    if (all) {
      if (!window.confirm('确定退出所有设备，包括当前设备？')) return
    } else if (issue) {
      setError(issue)
      return
    }
    setError('')
    setBusy(true)
    try {
      if (all) await post('/api/auth/logout-all')
      else await post('/api/auth/password', { currentPassword: proof, newPassword: next })
      clear()
      signedOut()
    } catch (failure) {
      setError(failure instanceof Error && !(failure instanceof TypeError) ? failure.message : '操作未完成，请稍后重试。')
    } finally {
      setBusy(false)
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void act(false)
  }
  const form = editing && <form className="personal-nickname" onSubmit={submit}>
    <input name="username" autoComplete="username" readOnly hidden value={accountName} />
    <label htmlFor={uid + '-proof'}>当前密码</label>
    <input id={uid + '-proof'} type="password" autoComplete="current-password"
      required disabled={busy} value={proof} onChange={e => setProof(e.target.value)} />
    <label htmlFor={uid + '-new'}>新密码</label>
    <input id={uid + '-new'} type="password" autoComplete="new-password" required disabled={busy}
      aria-describedby={uid + '-hint'} value={next} onChange={e => setNext(e.target.value)} />
    <small id={uid + '-hint'}>{issue ?? '密码符合长度要求。'} 保存后所有设备都需重新登录。</small>
    <button type="submit" className="button-secondary" disabled={busy}>
      {busy ? '正在处理…' : '保存新密码并退出'}
    </button>
  </form>
  const warning = error && <p role="alert" className="text-sm text-[var(--warning)]">{error}</p>
  return <section aria-label="账号安全" className="grid gap-3">
    <div className="flex flex-wrap gap-2">
      <button type="button" className="button-secondary" aria-expanded={editing} disabled={busy}
        onClick={() => { clear(); setEditing(!editing) }}>{editing ? '取消改密' : '修改密码'}</button>
      <button type="button" className="button-secondary" disabled={busy} onClick={() => void act(true)}>退出所有设备</button>
    </div>
    {form}{warning}
  </section>
}
