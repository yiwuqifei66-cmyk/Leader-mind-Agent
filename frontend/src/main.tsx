import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { AccountGate } from './AccountGate'
import './styles.css'
import './wiki-review.css'
import './answer-loading.css'
import './answer-context.css'
import './knowledge-workspace.css'
import './memory-workspace.css'

const root = document.getElementById('root')

if (!root) throw new Error('找不到工作台的页面容器。')

createRoot(root).render(
  <StrictMode>
    <AccountGate />
  </StrictMode>,
)
