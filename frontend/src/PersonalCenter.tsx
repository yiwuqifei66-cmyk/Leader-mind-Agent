import { AccountSecurity } from './AccountSecurity'
import { Moon, Sun, UserRound } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { MemorySettingsPanel } from './MemorySettingsPanel'
import { WorkbenchDialog } from './WorkbenchDialogs'
import { nicknameLimit } from './workbenchPreferences'
import type { WorkbenchTheme } from './workbenchPreferences'

interface PersonalCenterProps {
  initialSection: 'profile' | 'settings'
  nickname: string
  accountName?: string
  onLogout?: () => Promise<void>
  rememberSidebars: boolean
  theme: WorkbenchTheme
  onSaveNickname: (nickname: string) => void
  onRememberSidebars: (remember: boolean) => void
  onChangeTheme: (theme: WorkbenchTheme) => void
  onStartTemporary: () => void
  onClose: () => void
}

const themes = [
  { value: 'light', label: '白天模式', icon: Sun },
  { value: 'dark', label: '黑夜模式', icon: Moon },
] as const

export function PersonalCenter({
  initialSection,
  nickname,
  accountName,
  onLogout,
  rememberSidebars,
  theme,
  onSaveNickname,
  onRememberSidebars,
  onChangeTheme,
  onStartTemporary,
  onClose,
}: PersonalCenterProps) {
  const nicknameId = useId()
  const themeGroup = useId()
  const rememberLabel = useId()
  const rememberDescription = useId()
  const memorySwitch = useRef<HTMLInputElement>(null)
  const [nicknameDraft, setNicknameDraft] = useState(nickname)
  const [nicknameSaved, setNicknameSaved] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutError, setLogoutError] = useState('')
  const normalizedNickname = nicknameDraft.trim()
  const canSave = Boolean(normalizedNickname && normalizedNickname !== nickname)

  function saveNickname(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSave) return
    onSaveNickname(normalizedNickname)
    setNicknameDraft(normalizedNickname)
    setNicknameSaved(true)
  }

  async function logout() {
    if (!onLogout) return
    setLoggingOut(true)
    setLogoutError('')
    try {
      await onLogout()
    } catch (error) {
      setLogoutError(error instanceof Error ? error.message : '退出登录失败，请重试。')
      setLoggingOut(false)
    }
  }

  return (
    <WorkbenchDialog title="个人中心" onClose={onClose} initialFocus={initialSection === 'settings' ? memorySwitch : undefined}>
      <section className="personal-profile" aria-label="个人信息">
        <div className="personal-identity">
          <span className="personal-avatar"><UserRound size={24} aria-hidden="true" /></span>
          <div>
            <strong>{nickname}</strong>
            <p>{accountName ? `登录账号 ${accountName}` : '仅保存在当前浏览器'}</p>
          </div>
        </div>
        <form className="personal-nickname" onSubmit={saveNickname}>
          <label htmlFor={nicknameId}>昵称</label>
          <div className="personal-nickname-field">
            <input
              id={nicknameId}
              value={nicknameDraft}
              maxLength={nicknameLimit}
              onChange={(event) => {
                setNicknameDraft(event.target.value)
                setNicknameSaved(false)
              }}
            />
            <button className="button-secondary" type="submit" disabled={!canSave}>保存昵称</button>
          </div>
          <span className="personal-save-status" role="status">{nicknameSaved ? '昵称已保存' : ''}</span>
        </form>
      </section>

      <label className="personal-memory">
        <span>
          <strong id={rememberLabel}>记住左右侧栏</strong>
          <span id={rememberDescription}>刷新后恢复两侧栏的宽度和展开状态。</span>
        </span>
        <input
          ref={memorySwitch}
          className="personal-switch"
          type="checkbox"
          role="switch"
          aria-labelledby={rememberLabel}
          aria-describedby={rememberDescription}
          checked={rememberSidebars}
          onChange={(event) => onRememberSidebars(event.target.checked)}
        />
      </label>

      <fieldset className="personal-theme">
        <legend>外观</legend>
        <div className="personal-theme-options">
          {themes.map(({ value, label, icon: Icon }) => (
            <label className="personal-theme-choice" key={value}>
              <input
                type="radio"
                name={themeGroup}
                value={value}
                checked={theme === value}
                onChange={() => onChangeTheme(value)}
              />
              <span><Icon size={18} aria-hidden="true" />{label}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <MemorySettingsPanel onStartTemporary={onStartTemporary} />
      {onLogout && accountName && <AccountSecurity accountName={accountName} />}
      {onLogout && (
        <div>
          <button type="button" className="button-secondary" disabled={loggingOut} onClick={() => void logout()}>
            {loggingOut ? '正在退出…' : '退出登录'}
          </button>
          {logoutError && <p className="mb-0 mt-2 text-sm text-[var(--warning)]" role="alert">{logoutError}</p>}
        </div>
      )}
    </WorkbenchDialog>
  )
}
