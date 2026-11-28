import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { applyWorkbenchTheme, readWorkbenchPreferences } from './workbenchPreferences'
import './styles.css'

const root = document.getElementById('root')

if (!root) throw new Error('找不到工作台的页面容器。')

const preferences = readWorkbenchPreferences()
applyWorkbenchTheme(preferences.theme)

createRoot(root).render(
  <StrictMode>
    <App initialPreferences={preferences} />
  </StrictMode>,
)
