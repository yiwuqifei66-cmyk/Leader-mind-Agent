const storageKey = 'leader-mind-agent.preferences.v1'
const defaultNickname = '本机用户'
export const nicknameLimit = 32
export const sidebarLimits = { min: 192, max: 420 }
export const referenceLimits = { min: 260, max: 560 }

export type WorkbenchTheme = 'light' | 'dark'

export interface SidebarLayout {
  sidebarOpen: boolean
  sidebarWidth: number
  referenceOpen: boolean
  referenceWidth: number
}

export interface WorkbenchPreferences {
  nickname: string
  theme: WorkbenchTheme
  rememberSidebars: boolean
  sidebars: SidebarLayout
}

const defaultSidebars: SidebarLayout = {
  sidebarOpen: true,
  sidebarWidth: 264,
  referenceOpen: true,
  referenceWidth: 360,
}
let themeFrame = 0

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function readWidth(value: unknown, fallback: number, limits: { min: number; max: number }) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(limits.min, Math.min(limits.max, Math.round(value)))
}

function preferencesKey(accountId?: string) {
  return accountId ? `${storageKey}.${accountId}` : storageKey
}

export function readWorkbenchPreferences(accountId?: string): WorkbenchPreferences {
  let stored: Record<string, unknown> = {}
  try {
    stored = record(JSON.parse(window.localStorage.getItem(preferencesKey(accountId)) ?? 'null'))
  } catch {
    // The workspace also works when browser storage is unavailable or invalid.
  }

  const rememberSidebars = stored.rememberSidebars !== false
  const layout = rememberSidebars ? record(stored.sidebars) : {}
  const nickname = typeof stored.nickname === 'string' ? stored.nickname.trim().slice(0, nicknameLimit) : ''

  const compactViewport = typeof window !== 'undefined' && window.innerWidth < 768
  return {
    nickname: nickname || defaultNickname,
    theme: stored.theme === 'dark' ? 'dark' : 'light',
    rememberSidebars,
    sidebars: {
      sidebarOpen: typeof layout.sidebarOpen === 'boolean' ? layout.sidebarOpen : !compactViewport && defaultSidebars.sidebarOpen,
      sidebarWidth: readWidth(layout.sidebarWidth, defaultSidebars.sidebarWidth, sidebarLimits),
      referenceOpen: typeof layout.referenceOpen === 'boolean' ? layout.referenceOpen : defaultSidebars.referenceOpen,
      referenceWidth: readWidth(layout.referenceWidth, defaultSidebars.referenceWidth, referenceLimits),
    },
  }
}

export function saveWorkbenchPreferences({ sidebars, ...preferences }: WorkbenchPreferences, accountId?: string) {
  try {
    window.localStorage.setItem(
      preferencesKey(accountId),
      JSON.stringify(preferences.rememberSidebars ? { ...preferences, sidebars } : preferences),
    )
  } catch {
    // Keep the choices active for the current page even without persistent storage.
  }
}

export function applyWorkbenchTheme(theme: WorkbenchTheme) {
  const root = document.documentElement
  if (root.dataset.theme === theme) return
  if (root.dataset.theme) {
    // Apply the palette together instead of animating individual controls from the old colors.
    root.dataset.themeChanging = 'true'
    window.cancelAnimationFrame(themeFrame)
    themeFrame = window.requestAnimationFrame(() => {
      themeFrame = window.requestAnimationFrame(() => {
        delete root.dataset.themeChanging
      })
    })
  }
  root.dataset.theme = theme
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0b1220' : '#f5f7fa')
}
