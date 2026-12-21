import { accountChangeKey, notifyOtherTabs } from './AccountSecurity'
import { passwordProblem } from '../../backend/src/password-policy'
import { canSendCredentials, protectCredentialForm } from './credentialForm'
import { Eye, EyeOff } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { App } from './App'
import { authenticationRequiredEvent, post, request, setRequestAccount } from './workbenchApi'
import type { AccountUser } from './workbenchApi'
import { readWorkbenchPreferences } from './workbenchPreferences'
import './account.css'

type AccountState = {
  registration?: 'invite' | 'closed'
  authenticationRequired: boolean
  user: AccountUser | null
  legacyAvailable: boolean
}
type Credentials = { username: string; password: string; claimLegacy?: boolean; invitation?: string }

const strengthLevels = {
  weak: { value: 28, label: '弱' },
  medium: { value: 60, label: '中等' },
  strong: { value: 100, label: '强' },
} as const

function passwordStrength(password: string, username: string): keyof typeof strengthLevels {
  const folded = password.trim().normalize('NFKC').toLowerCase()
  const characters = Array.from(folded)
  const distinct = new Set(characters).size
  const stem = folded.replace(/^[\p{N}\p{P}\p{S}]+|[\p{N}\p{P}\p{S}]+$/gu, '')
  const accountName = username.trim().normalize('NFKC').toLowerCase()
  const commonWord = /^(?:password|passw0rd|passwd|qwerty|admin|welcome|letmein|iloveyou|密码)$/u.test(stem)
  if (passwordProblem(password, username) || distinct < 5 || /^(.{1,16})\1+$/su.test(folded) || commonWord
    || (stem && stem === accountName) || (/^\p{N}+$/u.test(folded) && characters.length < 14)) return 'weak'
  if (/\p{L}/u.test(folded) && distinct >= 8
    && (characters.length >= 16 || (characters.length >= 12 && /[\p{N}\p{P}\p{S}]/u.test(folded)))) return 'strong'
  return 'medium'
}

function authError(error: unknown) {
  return error instanceof Error && !(error instanceof TypeError)
    ? error.message : '暂时无法连接工作台，请稍后重试。'
}

export function AccountGate() {
  const [state, setState] = useState<AccountState>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const sessionCheck = useRef<AbortController | undefined>(undefined)

  function applyState(next: AccountState | undefined) {
    setRequestAccount(next?.user?.id)
    setState(next)
  }

  useEffect(() => {
    function check() {
      sessionCheck.current?.abort()
      const controller = new AbortController()
      sessionCheck.current = controller
      void request<AccountState>('/api/auth/me', { signal: controller.signal }).then((next) => {
        if (controller.signal.aborted) return
        setError('')
        applyState(next)
      }).catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(authError(failure))
      })
    }
    function resetSession() {
      applyState(undefined)
      check()
    }
    function storageChanged(event: StorageEvent) {
      if (event.key === accountChangeKey) resetSession()
    }
    check()
    window.addEventListener('focus', check)
    window.addEventListener(authenticationRequiredEvent, resetSession)
    window.addEventListener('storage', storageChanged)
    return () => {
      sessionCheck.current?.abort()
      window.removeEventListener('focus', check)
      window.removeEventListener(authenticationRequiredEvent, resetSession)
      window.removeEventListener('storage', storageChanged)
    }
  }, [attempt])

  async function authenticate(mode: 'login' | 'register', credentials: Credentials) {
    const next = await post<AccountState>(`/api/auth/${mode}`, credentials)
    sessionCheck.current?.abort()
    setError('')
    applyState(next)
    notifyOtherTabs()
  }

  async function logout() {
    const next = await post<AccountState>('/api/auth/logout')
    sessionCheck.current?.abort()
    setError('')
    applyState(next)
    notifyOtherTabs()
  }

  if (state && (!state.authenticationRequired || state.user)) {
    const user = state.user
    return <App key={user?.id ?? 'anonymous'} initialPreferences={readWorkbenchPreferences(user?.id)}
      accountId={user?.id} accountName={user?.username} accountRole={user?.role} onLogout={user ? logout : undefined} />
  }

  return (
    <main className="leader-entry">
      <div className="leader-entry-shell">
        <div className="leader-entry-art">
          <div className="leader-entry-brand">
            <svg width="28" height="28" viewBox="0 0 42 42" aria-hidden="true">
              <path fill="currentColor" d="m19 4.1 2-1.2 2 1.2 14 8.7a2.1 2.1 0 0 1 0 3.6L23 25a3.8 3.8 0 0 1-4 0L5 16.4a2.1 2.1 0 0 1 0-3.6z" />
              <path d="m8 20-3 1.8a1.9 1.9 0 0 0 0 3.3l14 8.5a3.8 3.8 0 0 0 4 0l14-8.5a1.9 1.9 0 0 0 0-3.3L34 20m-26 9-3 1.8a1.9 1.9 0 0 0 0 3.3l14 8.5a3.8 3.8 0 0 0 4 0l14-8.5a1.9 1.9 0 0 0 0-3.3L34 29"
                transform="translate(0 -2) scale(1 .99)" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
            教务智能体
          </div>
          <div className="leader-entry-copy">
            <p>教务工作台</p>
            <ul>
              <li>答复附原文引用，可逐条核对来源</li>
              <li>上传的个人资料仅本人可见</li>
              <li>对话与个人记忆按账号保存，换设备也能接着用</li>
            </ul>
          </div>
        </div>
        <div className="leader-auth-panel">
          {state ? <AccountForm key={state.registration ?? 'open'} registration={state.registration} legacyAvailable={state.legacyAvailable} authenticate={authenticate} /> : (
            <div className="leader-auth-content">
              <h1>进入工作台</h1>
              {error ? <>
                <p className="leader-auth-error" role="alert">{error}</p>
                <button className="leader-auth-submit" type="button" onClick={() => {
                  setError('')
                  setAttempt((value) => value + 1)
                }}>重新连接</button>
              </> : <p role="status">正在检查登录状态…</p>}
            </div>
          )}
        </div>
      </div>
    </main>
  )
}

function AccountForm({ legacyAvailable, registration, authenticate }: {
  registration?: AccountState['registration']
  legacyAvailable: boolean
  authenticate: (mode: 'login' | 'register', credentials: Credentials) => Promise<void>
}) {
  const [invitation, setInvitation] = useState('')
  const [registering, setRegistering] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [claimLegacy, setClaimLegacy] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const requirement = registering ? passwordProblem(password, username) : undefined
  const strength = registering && password ? passwordStrength(password, username) : undefined
  useEffect(() => protectCredentialForm(window, document, () => setShowPassword(false), () => {
    setPassword('')
    setInvitation('')
  }), [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setShowPassword(false)
    if (!canSendCredentials(window.location, window.isSecureContext)) {
      setError('请通过工作台的 HTTPS 地址操作账号。')
      return
    }
    if (requirement) {
      setError(requirement)
      return
    }
    if (registering && claimLegacy && !window.confirm('确认将本浏览器的旧记录关联到新账号？若共用电脑或归属不明确，请取消勾选。')) return
    setBusy(true)
    setError('')
    try {
      await authenticate(registering ? 'register' : 'login', {
        username, password, ...(registering && registration === 'invite' ? { invitation: invitation.trim() } : {}),
        ...(registering && legacyAvailable ? { claimLegacy } : {}),
      })
    } catch (failure) {
      setShowPassword(false)
      setError(authError(failure))
    } finally {
      setBusy(false)
    }
  }

  function toggleMode() {
    setInvitation('')
    setRegistering(!registering)
    setPassword('')
    setShowPassword(false)
    setClaimLegacy(false)
    setError('')
  }

  return (
    <div className="leader-auth-content">
      <h1>{registering ? '注册工作台账号' : '进入工作台'}</h1>
      <p>{registering ? registration === 'invite' ? '请用负责人核实的账号和邀请码注册。' : '创建教务工作台的专属账号。' : '登录后继续使用教务工作台。'}</p>
      <form className="leader-auth-form" onSubmit={submit} aria-busy={busy}>
        <label htmlFor="leader-username">工作台账号</label>
        <input id="leader-username" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false}
          required disabled={busy} maxLength={32} value={username} onChange={(event) => setUsername(event.target.value)} />
        {registering && <small>3–32 个字母、数字、点、下划线或短横线，以字母或数字开头。</small>}
        {registering && registration === 'invite' && <>
          <label htmlFor="leader-invitation">一次性邀请码</label>
          <input id="leader-invitation" type="password" autoComplete="one-time-code" autoCapitalize="none" spellCheck={false}
            required disabled={busy} maxLength={80} value={invitation} onChange={e => setInvitation(e.target.value)} />
          <small>仅供指定账号使用。过期后请联系负责人重新签发。</small>
        </>}
        <label htmlFor="leader-password">密码</label>
        <div className="leader-auth-password">
          <input id="leader-password" name="password" type={showPassword ? 'text' : 'password'} autoComplete={registering ? 'new-password' : 'current-password'}
            required disabled={busy} value={password} aria-describedby={registering ? 'password-policy' : undefined}
            onChange={(event) => setPassword(event.target.value)} />
          <button type="button" disabled={busy} aria-label={showPassword ? '隐藏密码' : '显示密码'} onClick={() => setShowPassword(!showPassword)}>
            {showPassword ? <EyeOff size={19} aria-hidden="true" /> : <Eye size={19} aria-hidden="true" />}
          </button>
        </div>
        {strength ? (
          <div className="leader-auth-strength" data-strength={strength}>
            <meter min={0} max={100} value={strengthLevels[strength].value} aria-label="密码强度" />
            <small>密码强度 {strengthLevels[strength].label}</small>
          </div>
        ) : null}
        {registering && <small id="password-policy">{requirement ?? '密码符合 15–128 个字符的要求。'}</small>}
        {registering && legacyAvailable && (
          <label className="leader-auth-claim">
            <input type="checkbox" disabled={busy} checked={claimLegacy} onChange={(event) => setClaimLegacy(event.target.checked)} />
            <span>将此浏览器的旧对话、附件、个人资料和记忆关联到新账号</span>
          </label>
        )}
        {error && <p className="leader-auth-error" role="alert">{error}</p>}
        <button className="leader-auth-submit" type="submit" disabled={busy}>
          {registering ? (busy ? '正在注册…' : '注册并进入') : (busy ? '正在登录…' : '登录')}
        </button>
      </form>
      {registration !== 'closed' && <p className="leader-auth-switch">
        {registering ? '已有账号？' : '还没有账号？'}
        <button type="button" disabled={busy} onClick={toggleMode}>{registering ? '返回登录' : registration === 'invite' ? '凭邀请注册' : '自助注册'}</button>
      </p>}
    </div>
  )
}
