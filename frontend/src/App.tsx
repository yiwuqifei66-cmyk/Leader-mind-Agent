import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, FormEvent, KeyboardEvent, MouseEvent } from 'react'
import {
  ArrowDown,
  ArrowUpRight,
  Bot,
  BookOpen,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ClipboardCheck,
  Copy,
  FileText,
  PanelLeft,
  PanelRight,
  Plus,
  Send,
  Settings,
  UserRound,
} from 'lucide-react'
import { requestsPractice } from './demo'
import { ConversationHistory } from './ConversationHistory'
import { PanelResizeHandle } from './PanelResizeHandle'
import { PersonalCenter } from './PersonalCenter'
import { ReferencePanel } from './ReferencePanel'
import { FeedbackDialog } from './WorkbenchDialogs'
import { useWorkbench } from './useWorkbench'
import type { DisplayAnswer, DisplayExchange } from './useWorkbench'
import { useStreamingText } from './useStreamingText'
import { citationKey, sendFeedback } from './workbenchApi'
import type { CitationReference } from './workbenchApi'
import { applyWorkbenchTheme, referenceLimits, saveWorkbenchPreferences, sidebarLimits } from './workbenchPreferences'
import type { SidebarLayout, WorkbenchPreferences } from './workbenchPreferences'

const conversationSidebarId = 'conversation-sidebar'
const referencePanelId = 'reference-panel'

const exampleQuestions = [
  { icon: ClipboardCheck, question: '预约试听前要核对什么？' },
  { icon: CalendarClock, question: '线上试听能直接安排吗？' },
  { icon: BookOpen, question: '来一道咨询审核练习题' },
]

function isNearLatest(scroller: HTMLDivElement) {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80
}

function scrollToLatest(scroller: HTMLDivElement) {
  scroller.scrollTop = scroller.scrollHeight
  return scroller.scrollTop
}

function revealColumn(column: HTMLElement | null) {
  column?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

function revealSideColumn(viewport: HTMLDivElement | null, column: HTMLElement | null, side: 'left' | 'right') {
  if (!viewport || !column) return
  const frame = viewport.getBoundingClientRect()
  const panel = column.getBoundingClientRect()
  // Keep part of the conversation in view when both columns cannot fit.
  const visibleWidth = Math.min(panel.width, Math.max(viewport.clientWidth - 128, viewport.clientWidth / 2))
  if (side === 'left') {
    viewport.scrollLeft -= Math.max(0, frame.left - (panel.right - visibleWidth))
  } else {
    viewport.scrollLeft += Math.max(0, (panel.left + visibleWidth) - frame.right)
  }
}

function BrandMark() {
  return (
    <svg className="brand-mark" aria-hidden="true" viewBox="0 0 42 42">
      <path fill="var(--accent-strong)" d="m5.2 23.2 3.9-2.6 11.2 7a1.3 1.3 0 0 0 1.4 0l11.2-7 3.9 2.6c2.3 1.5 2.3 3.7 0 5.2L23 37a3.8 3.8 0 0 1-4 0L5.2 28.4c-2.3-1.5-2.3-3.7 0-5.2Z" />
      <path fill="var(--accent)" d="M18.8 3.1a4.1 4.1 0 0 1 4.4 0l13.6 8.7c2.4 1.5 2.4 4 0 5.5L23.2 26a4.1 4.1 0 0 1-4.4 0L5.2 17.3c-2.4-1.5-2.4-4 0-5.5Z" />
      <path fill="#818cf8" d="M18.8 3.1a4.1 4.1 0 0 1 4.4 0l13.6 8.7c1.1.7 1.7 1.6 1.8 2.4H3.4c.1-.8.7-1.7 1.8-2.4Z" />
    </svg>
  )
}

function CitationRow({
  citation,
  onOpen,
}: {
  citation: CitationReference
  onOpen: (trigger: HTMLButtonElement) => void
}) {
  return (
    <button
      className="citation-row"
      type="button"
      aria-controls={referencePanelId}
      onClick={(event) => onOpen(event.currentTarget)}
    >
      <span className="citation-icon"><FileText size={30} aria-hidden="true" /></span>
      <span className="citation-text">
        <strong>{citation.title}</strong>
        <span>{citation.section}</span>
      </span>
      <span className="citation-action">
        <span className="citation-link-label">查看原文</span>
        <ChevronRight size={17} aria-hidden="true" />
      </span>
    </button>
  )
}

function ExchangeView({
  exchange,
  streamingText,
  copied,
  onCopy,
  onOpenCitation,
  onFeedback,
  onRetry,
  onResend,
  retryDisabled,
}: {
  exchange: DisplayExchange
  streamingText: string
  copied: boolean
  onCopy: (answer: DisplayAnswer) => void
  onOpenCitation: (citation: CitationReference, trigger: HTMLButtonElement) => void
  onFeedback: (assistantMessageId: string) => void
  onRetry: () => void
  onResend: () => void
  retryDisabled: boolean
}) {
  const { answer, question, status, text, error, retryable, retrying } = exchange
  const assistantMessageId = answer?.id

  return (
    <article className="exchange" aria-label="一轮问答">
      <div className="message-row question-row">
        <p className="question-bubble">{question}</p>
        <span className="avatar avatar-user" aria-hidden="true">
          <UserRound fill="currentColor" strokeWidth={1.4} />
        </span>
      </div>
      <div className="message-row answer-row">
        <span className="avatar avatar-agent" aria-hidden="true">
          <Bot strokeWidth={2.5} />
        </span>
        <div className="answer-stack">
          <section className="answer-card" aria-busy={status === 'running'}>
            {status === 'failed' ? (
              <div className="answer-error" role="status">
                <p>{error ?? '回答生成失败，请重试。'}</p>
                {retryable && (
                  <button className="button-secondary" type="button" disabled={retrying || retryDisabled} onClick={onRetry}>
                    {retrying ? '正在重试' : '重试'}
                  </button>
                )}
                {exchange.needsAnotherModel && (
                  <button className="button-secondary" type="button" disabled={!exchange.canResend || retryDisabled} onClick={onResend}>
                    用当前模型重新发送
                  </button>
                )}
              </div>
            ) : answer ? (
              <>
                <h2>{answer.title}</h2>
                {answer.steps.length > 0 && (
                  <ol className="answer-steps">
                    {answer.steps.map((step, index) => (
                      <li key={index}>
                        <span className="step-number" aria-hidden="true">{index + 1}</span>
                        <span>{step}</span>
                      </li>
                    ))}
                  </ol>
                )}
                {answer.followUp && (
                  <div className="answer-followup">
                    <h3>还需确认</h3>
                    <p>{answer.followUp}</p>
                  </div>
                )}
              </>
            ) : status === 'running' ? (
              streamingText ? <p className="streaming-answer">{streamingText}</p>
                : <p className="generating"><span className="generating-dot" aria-hidden="true" /> 正在整理回答…</p>
            ) : text ? <p className="streaming-answer">{text}</p> : <p>回答暂不可用。</p>}
          </section>
          {status === 'completed' && answer && (
            <>
              {answer.citations.map((citation) => (
                <CitationRow key={citationKey(citation)} citation={citation} onOpen={(trigger) => onOpenCitation(citation, trigger)} />
              ))}
              <div className="answer-actions">
                <button className="button-secondary" type="button" data-copied={copied} onClick={() => onCopy(answer)}>
                  {copied ? <Check size={20} aria-hidden="true" /> : <Copy size={20} aria-hidden="true" />}
                  {copied ? '已复制' : '复制清单'}
                </button>
                {assistantMessageId && (
                  <button className="button-secondary" type="button" onClick={() => onFeedback(assistantMessageId)} aria-haspopup="dialog">
                    <CircleAlert size={22} aria-hidden="true" />
                    反馈有误
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </article>
  )
}

export function App({ initialPreferences }: { initialPreferences: WorkbenchPreferences }) {
  const workbench = useWorkbench()
  const [preferences, setPreferences] = useState(initialPreferences)
  const [personalCenterSection, setPersonalCenterSection] = useState<'profile' | 'settings' | null>(null)
  const { nickname, rememberSidebars, theme, sidebars } = preferences
  const { sidebarOpen, sidebarWidth, referenceOpen, referenceWidth } = sidebars
  const [draft, setDraft] = useState('')
  const [sendPulse, setSendPulse] = useState<{ left: number; top: number; key: number } | null>(null)
  const [showLatest, setShowLatest] = useState(false)
  const [selectedReferenceKey, setSelectedReferenceKey] = useState<string | null>(null)
  const [feedbackMessageId, setFeedbackMessageId] = useState<string | null>(null)
  const [toast, setToast] = useState<{ message: string; copiedId?: string } | null>(null)
  const workspaceScrollRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const revealSidebarOnOpen = useRef(false)
  const chatViewRef = useRef<HTMLElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const chatScrollRef = useRef<HTMLDivElement>(null)
  const transcriptRef = useRef<HTMLDivElement>(null)
  const referenceToggleRef = useRef<HTMLButtonElement>(null)
  const referencePanelRef = useRef<HTMLElement>(null)
  const referenceHeadingRef = useRef<HTMLHeadingElement>(null)
  const referenceTriggerRef = useRef<HTMLElement | null>(null)
  const referenceRestoreFocusRef = useRef<HTMLElement | null>(null)
  const stickToBottom = useRef(false)
  const lastScrollTop = useRef(0)
  const exchanges = workbench.exchanges
  const streaming = exchanges.find((exchange) => exchange.status === 'running')
  const streamingText = useStreamingText(streaming?.runId, streaming?.text ?? '', streaming?.restoredCharacters ?? 0)
  const isGenerating = workbench.isSending
  const questionToSend = draft.trim()
  const localPracticeAllowed = workbench.view === 'practice' || requestsPractice(questionToSend)
  const sendDisabled = !questionToSend || isGenerating || (!localPracticeAllowed && (
    workbench.connection !== 'ready' || workbench.detailLoading || Boolean(workbench.detailError)
    || !workbench.selectedModel || workbench.hasUnacceptedQuestion
  ))
  const hasModelPicker = workbench.view === 'server'
  const modelHint = workbench.modelChoiceUnavailable ? '此对话原选的模型已不可用，请重新选择。' : workbench.modelCatalogError
  const citations = new Map<string, CitationReference>()
  for (const exchange of exchanges) {
    for (const citation of exchange.answer?.citations ?? []) {
      citations.set(citationKey(citation), citation)
    }
  }
  const conversationCitations = [...citations.values()]
  const selectedCitation = (selectedReferenceKey ? citations.get(selectedReferenceKey) : undefined)
    ?? conversationCitations.at(-1)
    ?? null
  const columnWidths = {
    '--sidebar-width': sidebarOpen ? `${sidebarWidth}px` : '0px',
    '--reference-width': referenceOpen ? `${referenceWidth}px` : '0px',
  } as CSSProperties

  useLayoutEffect(() => {
    applyWorkbenchTheme(theme)
  }, [theme])

  useLayoutEffect(() => {
    saveWorkbenchPreferences(preferences)
  }, [preferences])

  useLayoutEffect(() => {
    if (sidebarOpen && revealSidebarOnOpen.current) {
      revealSideColumn(workspaceScrollRef.current, sidebarRef.current, 'left')
    } else {
      revealColumn(chatViewRef.current)
    }
  }, [sidebarOpen])

  useLayoutEffect(() => {
    if (referenceOpen) {
      if (referenceTriggerRef.current) {
        revealSideColumn(workspaceScrollRef.current, referencePanelRef.current, 'right')
        referenceHeadingRef.current?.focus({ preventScroll: true })
      }
      return
    }
    const target = referenceRestoreFocusRef.current
    if (!target) return
    referenceRestoreFocusRef.current = null
    revealColumn(chatViewRef.current)
    if (target.isConnected) target.focus({ preventScroll: true })
    else referenceToggleRef.current?.focus({ preventScroll: true })
  }, [referenceOpen])

  useLayoutEffect(() => {
    const scroller = chatScrollRef.current
    if (!showLatest && stickToBottom.current && scroller?.clientHeight) {
      // Hiding the button makes the transcript taller; track the bottom after that layout.
      lastScrollTop.current = scrollToLatest(scroller)
    }
  }, [showLatest])

  useEffect(() => {
    const scroller = chatScrollRef.current
    const transcript = transcriptRef.current
    if (!scroller || !transcript) return

    const observer = new ResizeObserver(() => {
      if (scroller.clientHeight === 0) return
      if (stickToBottom.current) lastScrollTop.current = scrollToLatest(scroller)
      setShowLatest(!isNearLatest(scroller))
    })
    observer.observe(scroller)
    observer.observe(transcript)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!toast) return
    const timeout = window.setTimeout(() => setToast(null), 2800)
    return () => window.clearTimeout(timeout)
  }, [toast])

  function updateSidebarLayout(update: Partial<SidebarLayout>) {
    setPreferences((current) => ({ ...current, sidebars: { ...current.sidebars, ...update } }))
  }

  function toggleSidebar() {
    revealSidebarOnOpen.current = !sidebarOpen
    updateSidebarLayout({ sidebarOpen: !sidebarOpen })
  }

  function openReferencePanel(trigger: HTMLElement, citation?: CitationReference) {
    referenceTriggerRef.current = trigger
    if (citation) setSelectedReferenceKey(citationKey(citation))
    if (referenceOpen) {
      revealSideColumn(workspaceScrollRef.current, referencePanelRef.current, 'right')
      referenceHeadingRef.current?.focus({ preventScroll: true })
    }
    if (!referenceOpen) updateSidebarLayout({ referenceOpen: true })
  }

  function closeReferencePanel(trigger = referenceTriggerRef.current) {
    referenceRestoreFocusRef.current = trigger ?? referenceToggleRef.current
    updateSidebarLayout({ referenceOpen: false })
  }

  function resetChatView() {
    stickToBottom.current = false
    lastScrollTop.current = 0
    setShowLatest(false)
    setDraft('')
    setSelectedReferenceKey(null)
    referenceTriggerRef.current = referenceToggleRef.current
    referenceRestoreFocusRef.current = null
    if (chatScrollRef.current) chatScrollRef.current.scrollTop = 0
    revealColumn(chatViewRef.current)
  }

  function jumpToLatest() {
    const scroller = chatScrollRef.current
    if (!scroller) return
    stickToBottom.current = true
    scroller.focus({ preventScroll: true })
    setShowLatest(false)
  }

  function startConversation() {
    workbench.newConversation()
    resetChatView()
    window.requestAnimationFrame(() => {
      composerRef.current?.focus({ preventScroll: true })
    })
  }

  function openConversation(id: string, kind: 'server' | 'legacy') {
    if (workbench.activeId === id && workbench.view === kind) return
    workbench.selectConversation(id, kind)
    resetChatView()
  }

  function send() {
    if (sendDisabled || !workbench.sendQuestion(questionToSend)) return
    stickToBottom.current = true
    setDraft('')
  }

  function submitQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    send()
  }

  function showSendPulse(event: MouseEvent<HTMLButtonElement>) {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const button = event.currentTarget.getBoundingClientRect()
    setSendPulse({
      left: event.detail === 0 ? button.width / 2 : event.clientX - button.left,
      top: event.detail === 0 ? button.height / 2 : event.clientY - button.top,
      key: event.timeStamp,
    })
  }

  function typeQuestion(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      send()
    }
  }

  async function copyAnswer(id: string, answer: DisplayAnswer) {
    const lines = [answer.title, ...answer.steps.map((step, index) => `${index + 1}. ${step}`)]
    if (answer.followUp) lines.push('', '还需确认', answer.followUp)
    try {
      await navigator.clipboard.writeText(lines.join('\n'))
      setToast({ message: '清单已复制', copiedId: id })
    } catch {
      setToast({ message: '复制失败，请选中清单文字手动复制。' })
    }
  }

  async function submitFeedback(reason: string): Promise<boolean> {
    if (!feedbackMessageId) return false
    try {
      await sendFeedback(feedbackMessageId, reason)
    } catch {
      return false
    }
    setToast({ message: '反馈已提交' })
    setFeedbackMessageId((current) => current === feedbackMessageId ? null : current)
    return true
  }

  return (
    <div className="workbench" onKeyDown={(event) => {
      if (event.key === 'Escape' && referenceOpen && !feedbackMessageId && !personalCenterSection) {
        event.preventDefault()
        closeReferencePanel()
      }
    }}>
      <header className="topbar">
        <div className="topbar-start">
          <button
            className="panel-toggle sidebar-toggle"
            type="button"
            aria-label="对话栏"
            aria-controls={conversationSidebarId}
            aria-expanded={sidebarOpen}
            onClick={toggleSidebar}
          >
            <PanelLeft size={18} aria-hidden="true" />
            <span className="panel-toggle-label">对话栏</span>
          </button>
          <h1 id="workspace-title">对话</h1>
          {!sidebarOpen && (
            <button className="panel-toggle topbar-new" type="button" aria-label="新建对话" title="新建对话" onClick={startConversation}>
              <Plus size={20} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="topbar-end">
          <button
            className="panel-toggle reference-toggle"
            type="button"
            ref={referenceToggleRef}
            aria-label="资料栏"
            aria-controls={referencePanelId}
            aria-expanded={referenceOpen}
            onClick={(event) => {
              if (referenceOpen) closeReferencePanel(event.currentTarget)
              else openReferencePanel(event.currentTarget)
            }}
          >
            <PanelRight size={18} aria-hidden="true" />
            <span className="panel-toggle-label">资料栏</span>
          </button>
        </div>
      </header>

      <div className="workspace-scroll" ref={workspaceScrollRef}>
        <div className="workspace-body" data-sidebar-open={sidebarOpen} data-reference-open={referenceOpen} style={columnWidths}>
          <aside id={conversationSidebarId} ref={sidebarRef} className="sidebar" aria-label="工作台导航" hidden={!sidebarOpen}>
            <div className="brand"><BrandMark /><span>Leader 智能体</span></div>
            <button className="new-conversation" type="button" onClick={startConversation}>
              <Plus size={24} aria-hidden="true" /> <span>新建对话</span>
            </button>
            <ConversationHistory
              conversations={workbench.conversations}
              legacyHistory={workbench.legacyHistory}
              activeId={workbench.activeId}
              activeKind={workbench.view}
              onOpen={openConversation}
            />
            <footer className="sidebar-footer">
              <button
                className="sidebar-profile"
                type="button"
                aria-label={`个人中心：${nickname}`}
                aria-haspopup="dialog"
                title={`个人中心：${nickname}`}
                onClick={() => setPersonalCenterSection('profile')}
              >
                <span className="personal-avatar"><UserRound size={18} aria-hidden="true" /></span>
                <span className="sidebar-nickname">{nickname}</span>
              </button>
              <button
                className="sidebar-settings"
                type="button"
                aria-label="设置"
                aria-haspopup="dialog"
                title="设置"
                onClick={() => setPersonalCenterSection('settings')}
              >
                <Settings size={20} aria-hidden="true" />
              </button>
            </footer>
          </aside>
          {sidebarOpen && (
            <PanelResizeHandle side="left" panelId={conversationSidebarId} label="调整对话栏宽度" width={sidebarWidth} limits={sidebarLimits} onResize={(width) => updateSidebarLayout({ sidebarWidth: width })} />
          )}
          <main className="chat-view" ref={chatViewRef} aria-labelledby="workspace-title">
            <div
              className="chat-scroll"
              ref={chatScrollRef}
              role="region"
              aria-label="对话内容"
              tabIndex={-1}
              onScroll={({ currentTarget }) => {
                if (currentTarget.clientHeight === 0) return
                const nearLatest = isNearLatest(currentTarget)
                const top = currentTarget.scrollTop
                // The bottom can move as a reply grows. Only upward scrolling pauses following.
                if (nearLatest || top < lastScrollTop.current) stickToBottom.current = nearLatest
                lastScrollTop.current = top
                setShowLatest(!stickToBottom.current && !nearLatest)
              }}
            >
              <div className="chat-transcript" ref={transcriptRef}>
                {workbench.view === 'server' && workbench.connection === 'offline' && (
                  <div className="workbench-notice" role="status">
                    <p>{workbench.connectionError}</p>
                    <button type="button" className="button-secondary" onClick={workbench.reconnect}>重新连接</button>
                  </div>
                )}
                {workbench.detailError && (
                  <div className="workbench-notice" role="status">
                    <p>{workbench.detailError}</p>
                    <button type="button" className="button-secondary" onClick={workbench.reloadDetail}>重新加载</button>
                  </div>
                )}
                {workbench.streamInterrupted && (
                  <div className="workbench-notice" role="status">
                    <p>回答连接已中断。重新连接会恢复已有回答。</p>
                    <button type="button" className="button-secondary" onClick={workbench.resumeStream}>重新连接回答</button>
                  </div>
                )}
                {workbench.view === 'practice' && <p className="view-label">本页练习 · 刷新后清除</p>}
                {exchanges.length ? exchanges.map((exchange) => (
                  <ExchangeView
                    key={exchange.id}
                    exchange={exchange}
                    streamingText={exchange === streaming ? streamingText : ''}
                    copied={toast?.copiedId === exchange.id}
                    onCopy={(answer) => void copyAnswer(exchange.id, answer)}
                    onOpenCitation={(citation, trigger) => openReferencePanel(trigger, citation)}
                    onFeedback={setFeedbackMessageId}
                    onRetry={() => void workbench.retryExchange(exchange.id)}
                    onResend={() => {
                      if (workbench.resendExchange(exchange.id)) stickToBottom.current = true
                    }}
                    retryDisabled={isGenerating || workbench.connection !== 'ready'}
                  />
                )) : workbench.detailLoading || (workbench.view === 'server' && workbench.connection === 'connecting') ? (
                  <p className="view-label" role="status">正在加载对话…</p>
                ) : !workbench.detailError && (
                  <div className="empty-chat">
                    <div className="welcome-panel">
                      <span className="welcome-mark"><Bot aria-hidden="true" /></span>
                      <h2>开始新的对话</h2>
                      <p>可以问教务流程、试听核对和新人练习。</p>
                    </div>
                    <div className="example-questions">
                      {exampleQuestions.map(({ icon: Icon, question }) => (
                        <button key={question} type="button" className="example-question" onClick={() => {
                          setDraft(question)
                          composerRef.current?.focus()
                        }}>
                          <Icon size={20} aria-hidden="true" />
                          <span>{question}</span>
                          <ArrowUpRight className="example-arrow" size={16} aria-hidden="true" />
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <span className="sr-only" role="status">{isGenerating ? '正在生成回答' : exchanges.length ? '回答已完成' : ''}</span>
              </div>
            </div>
            {showLatest && (
              <button className="button-secondary jump-latest" type="button" onClick={jumpToLatest}>
                <ArrowDown size={18} aria-hidden="true" />
                回到最新
              </button>
            )}
            {workbench.view === 'legacy' ? (
              <p className="readonly-conversation">旧版浏览器记录 · 仅供查阅</p>
            ) : <form className="composer" data-model-picker={hasModelPicker || undefined} onSubmit={submitQuestion}>
              <label className="sr-only" htmlFor="question">输入问题</label>
              <textarea
                ref={composerRef}
                id="question"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={typeQuestion}
                placeholder="输入问题…"
                maxLength={6000}
                rows={1}
              />
              {hasModelPicker && modelHint && (
                <div className="composer-model-notice" role="status">
                  <span id="composer-model-hint">{modelHint}</span>
                  {workbench.modelCatalogError && (
                    <button type="button" className="button-secondary" onClick={workbench.reloadModels}>重载模型</button>
                  )}
                </div>
              )}
              <div className="composer-actions">
                {hasModelPicker && (
                  <div className="composer-model">
                    <select
                      aria-label="回复模型"
                      aria-describedby={modelHint ? 'composer-model-hint' : undefined}
                      disabled={!workbench.modelCatalog}
                      value={workbench.selectedModel?.id ?? ''}
                      title={workbench.selectedModel?.label}
                      onChange={(event) => workbench.selectModel(event.target.value)}
                    >
                      {!workbench.selectedModel && (
                        <option value="" disabled>
                          {workbench.modelCatalog ? '请选择模型'
                            : workbench.modelCatalogError || workbench.connection === 'offline' ? '模型不可用' : '加载模型…'}
                        </option>
                      )}
                      {workbench.modelCatalog?.models.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                    </select>
                    <ChevronDown size={15} aria-hidden="true" />
                  </div>
                )}
                <button type="submit" className="send-button" disabled={sendDisabled} onClick={showSendPulse}>
                  <Send aria-hidden="true" size={20} />
                  {isGenerating ? '生成中' : '发送'}
                  {sendPulse && (
                    <span
                      key={sendPulse.key}
                      className="send-ripple"
                      style={{ left: sendPulse.left, top: sendPulse.top }}
                      aria-hidden="true"
                      onAnimationEnd={() => setSendPulse(null)}
                    />
                  )}
                </button>
              </div>
            </form>}
          </main>
          {referenceOpen && (
            <PanelResizeHandle side="right" panelId={referencePanelId} label="调整资料栏宽度" width={referenceWidth} limits={referenceLimits} onResize={(width) => updateSidebarLayout({ referenceWidth: width })} />
          )}
          <ReferencePanel
            id={referencePanelId}
            panelRef={referencePanelRef}
            open={referenceOpen}
            citations={conversationCitations}
            selectedCitation={selectedCitation}
            onSelect={(citation) => setSelectedReferenceKey(citationKey(citation))}
            onClose={closeReferencePanel}
            headingRef={referenceHeadingRef}
          />
        </div>
      </div>

      <div className={toast ? 'toast' : 'sr-only'} role="status">{toast?.message}</div>
      {personalCenterSection && (
        <PersonalCenter
          initialSection={personalCenterSection}
          nickname={nickname}
          rememberSidebars={rememberSidebars}
          theme={theme}
          onSaveNickname={(value) => setPreferences((current) => ({ ...current, nickname: value }))}
          onRememberSidebars={(value) => setPreferences((current) => ({ ...current, rememberSidebars: value }))}
          onChangeTheme={(value) => setPreferences((current) => ({ ...current, theme: value }))}
          onClose={() => setPersonalCenterSection(null)}
        />
      )}
      {feedbackMessageId && <FeedbackDialog onClose={() => setFeedbackMessageId(null)} onSubmit={submitFeedback} />}
    </div>
  )
}
