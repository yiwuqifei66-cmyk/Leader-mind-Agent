import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, FormEvent, KeyboardEvent, MouseEvent } from 'react'
import {
  ArrowDown,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Brain,
  BookOpen,
  CalendarClock,
  ClipboardCheck,
  Globe,
  LibraryBig,
  MessageSquareWarning,
  PanelLeft,
  PanelRight,
  Paperclip,
  Plus,
  Send,
  Settings,
  UserRound,
  X,
} from 'lucide-react'
import { requestsPractice } from './demo'
import { experienceCandidateEvent } from './actionDraft'
import type { ExperienceCandidate } from './actionDraft'
import { BrandMark } from './BrandMark'
import { ConversationHistory } from './ConversationHistory'
import { formatReplyForCopy, pendingClarification } from './dialoguePresentation'
import { ExchangeView } from './ExchangeView'
import { KnowledgeWorkspace } from './KnowledgeWorkspace'
import { LeaderScriptDialog } from './LeaderScriptDialog'
import { MemoryWorkspace, RememberMessageDialog } from './MemoryWorkspace'
import { ModelPicker } from './ModelPicker'
import { PanelResizeHandle } from './PanelResizeHandle'
import { PersonalCenter } from './PersonalCenter'
import type { LeaderScriptInput, MemorySource } from './personalApi'
import { ReferenceDrawer } from './ReferenceDrawer'
import { TrialFeedbackWorkspace } from './TrialFeedbackWorkspace'
import { DeleteConversationDialog, FeedbackDialog } from './WorkbenchDialogs'
import { useWorkbench } from './useWorkbench'
import type { DisplayAnswer } from './useWorkbench'
import { citationKey, imageAttachmentName, sendFeedback } from './workbenchApi'
import type { AccountUser, CitationReference } from './workbenchApi'
import { applyWorkbenchTheme, referenceLimits, saveWorkbenchPreferences, sidebarLimits } from './workbenchPreferences'
import type { SidebarLayout, WorkbenchPreferences } from './workbenchPreferences'

const conversationSidebarId = 'conversation-sidebar'
const referencePanelId = 'reference-panel'
const questionLimit = 6000
const textFile = /\.(?:md|txt)$/iu
const workspaceTitles = { chat: '对话', knowledge: '知识库', memory: '我的记忆', feedback: '试用反馈' } as const
type WorkspacePage = keyof typeof workspaceTitles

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

export function App({ initialPreferences, accountId, accountName, accountRole, onLogout }: {
  initialPreferences: WorkbenchPreferences
  accountId?: string
  accountName?: string
  accountRole?: AccountUser['role']
  onLogout?: () => Promise<void>
}) {
  const workbench = useWorkbench(accountId)
  const [preferences, setPreferences] = useState(initialPreferences)
  const [personalCenterSection, setPersonalCenterSection] = useState<'profile' | 'settings' | null>(null)
  const [page, setPage] = useState<WorkspacePage>('chat')
  const [selectedMemory, setSelectedMemory] = useState<string>()
  const [sourceJump, setSourceJump] = useState<{ conversationId: string; messageId: string }>()
  const [remember, setRemember] = useState<{ id: string; text: string }>()
  const { nickname, rememberSidebars, theme, sidebars } = preferences
  const { sidebarOpen, sidebarWidth, referenceOpen, referenceWidth } = sidebars
  const referenceVisible = page === 'chat' && referenceOpen
  const [draft, setDraft] = useState('')
  const [draftAttachment, setDraftAttachment] = useState<File>()
  const [attachmentPreview, setAttachmentPreview] = useState<{ file: File; url: string }>()
  const fileInput = useRef<HTMLInputElement>(null)
  const [actionDrafts, setActionDrafts] = useState<Record<string, string>>({})
  const [candidate, setCandidate] = useState<LeaderScriptInput>()
  const [sendPulse, setSendPulse] = useState<{ left: number; top: number; key: number } | null>(null)
  const [showLatest, setShowLatest] = useState(false)
  const [referenceSelection, setReferenceSelection] = useState<{ citation: CitationReference; requestKey: number } | null>(null)
  const [feedbackMessageId, setFeedbackMessageId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null)
  const [toast, setToast] = useState<{ message: string; copiedId?: string } | null>(null)
  const workspaceScrollRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const newConversationRef = useRef<HTMLButtonElement>(null)
  const revealSidebarOnOpen = useRef(false)
  const chatViewRef = useRef<HTMLElement>(null)
  const personalViewRef = useRef<HTMLElement>(null)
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
  const activeClarification = pendingClarification(exchanges)
  const streaming = exchanges.find((exchange) => exchange.status === 'running')
  const isGenerating = workbench.isSending
  const questionToSend = draft.trim()
  const localPracticeAllowed = !draftAttachment && !workbench.temporary && (workbench.view === 'practice' || requestsPractice(questionToSend))
  const needsVision = Boolean(draftAttachment && imageAttachmentName.test(draftAttachment.name) && !workbench.selectedModel?.supportsImage)
  const sendDisabled = (!questionToSend && !draftAttachment) || isGenerating || needsVision || (!localPracticeAllowed && (
    workbench.connection !== 'ready' || workbench.detailLoading || Boolean(workbench.detailError)
    || !workbench.selectedModel || workbench.hasUnacceptedQuestion
  ))
  const hasModelPicker = workbench.view === 'server'
  useEffect(() => {
    if (!draftAttachment || !imageAttachmentName.test(draftAttachment.name)) {
      setAttachmentPreview(undefined)
      return
    }
    const url = URL.createObjectURL(draftAttachment)
    setAttachmentPreview({ file: draftAttachment, url })
    return () => URL.revokeObjectURL(url)
  }, [draftAttachment])
  const modelHint = workbench.modelChoiceUnavailable ? '此对话原选的模型已不可用，请重新选择。' : workbench.modelCatalogError
  const modelLabel = workbench.selectedModel?.label ?? (workbench.modelCatalog ? '请选择模型'
    : workbench.modelCatalogError || workbench.connection === 'offline' ? '模型不可用' : '加载模型…')
  const citations = new Map<string, CitationReference>()
  for (const exchange of exchanges) {
    for (const citation of exchange.answer?.citations ?? []) {
      citations.set(citationKey(citation), citation)
    }
  }
  const conversationCitations = [...citations.values()]
  const selectedCitation = referenceSelection && citations.has(citationKey(referenceSelection.citation))
    ? referenceSelection.citation : conversationCitations.at(-1) ?? null
  const columnWidths = {
    '--sidebar-width': sidebarOpen ? `${sidebarWidth}px` : '0px',
    '--reference-width': referenceVisible ? `${referenceWidth}px` : '0px',
  } as CSSProperties

  useLayoutEffect(() => {
    applyWorkbenchTheme(theme)
  }, [theme])

  useLayoutEffect(() => {
    saveWorkbenchPreferences(preferences, accountId)
  }, [accountId, preferences])

  useLayoutEffect(() => {
    if (sidebarOpen && revealSidebarOnOpen.current) {
      revealSideColumn(workspaceScrollRef.current, sidebarRef.current, 'left')
    } else {
      revealColumn(page === 'chat' ? chatViewRef.current : personalViewRef.current)
    }
  }, [sidebarOpen, page])

  useLayoutEffect(() => {
    if (page !== 'chat') personalViewRef.current?.focus({ preventScroll: true })
  }, [page])

  useLayoutEffect(() => {
    if (page !== 'chat' || sourceJump?.conversationId !== workbench.activeId) return
    const target = document.getElementById(`message-${sourceJump.messageId}`)
    if (!target) return
    setSourceJump(undefined)
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [exchanges, page, sourceJump, workbench.activeId])

  useLayoutEffect(() => {
    if (referenceVisible) {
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
  }, [referenceVisible])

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
    if (citation) selectReference(citation)
    if (referenceOpen) {
      revealSideColumn(workspaceScrollRef.current, referencePanelRef.current, 'right')
      referenceHeadingRef.current?.focus({ preventScroll: true })
    }
    if (!referenceOpen) updateSidebarLayout({ referenceOpen: true })
  }

  function selectReference(citation: CitationReference) {
    setReferenceSelection((current) => ({ citation, requestKey: (current?.requestKey ?? 0) + 1 }))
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
    setDraftAttachment(undefined)
    setReferenceSelection(null)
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

  function startConversation(temporary = false) {
    setPage('chat')
    workbench.newConversation(temporary)
    resetChatView()
    window.requestAnimationFrame(() => {
      composerRef.current?.focus({ preventScroll: true })
    })
  }

  function openConversation(id: string, kind: 'server' | 'legacy') {
    setPage('chat')
    if (workbench.activeId === id && workbench.view === kind) return
    workbench.selectConversation(id, kind)
    resetChatView()
  }

  async function confirmDeleteConversation(id: string) {
    const clearedActive = await workbench.deleteConversation(id)
    setSourceJump((current) => current?.conversationId === id ? undefined : current)
    setActionDrafts((current) => Object.fromEntries(Object.entries(current)
      .filter(([key]) => !key.startsWith(`[${JSON.stringify(id)},`))))
    if (clearedActive) {
      updateSidebarLayout({ referenceOpen: false })
      resetChatView()
    }
    setToast({ message: '对话已删除' })
    window.requestAnimationFrame(() => {
      const target = clearedActive && page === 'chat' ? composerRef.current : newConversationRef.current
      target?.focus({ preventScroll: true })
    })
  }

  function openWorkspacePage(next: Exclude<WorkspacePage, 'chat'>, memoryId?: string) {
    revealSidebarOnOpen.current = false
    referenceTriggerRef.current = null
    referenceRestoreFocusRef.current = null
    setSelectedMemory(memoryId)
    setPage(next)
  }

  function openMemorySource(source: MemorySource) {
    if (!source.conversationId) return
    openConversation(source.conversationId, 'server')
    if (source.messageId) setSourceJump({ conversationId: source.conversationId, messageId: source.messageId })
  }

  function send() {
    if (sendDisabled || !workbench.sendQuestion(questionToSend, draftAttachment)) return
    stickToBottom.current = true
    setDraft('')
    setDraftAttachment(undefined)
  }

  function chooseAttachment(file?: File) {
    if (!file) return
    const isImage = imageAttachmentName.test(file.name)
    if (!isImage && !textFile.test(file.name)) {
      setToast({ message: '请选择 PNG、JPEG、WebP、Markdown 或 TXT 文件。' })
      return
    }
    if (!file.size || file.size > (isImage ? 8 * 1024 * 1024 : 256 * 1024)) {
      setToast({ message: isImage ? '图片须有内容，且不超过 8 MiB。' : '文本文件须有内容，且不超过 256 KiB。' })
      return
    }
    setDraftAttachment(file)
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
    await copyText(formatReplyForCopy(answer), answer.kind === 'conversation' ? '回答已复制' : '清单已复制', id)
  }

  async function copyText(text: string, message: string, copiedId?: string) {
    try {
      await navigator.clipboard.writeText(text)
      setToast({ message, copiedId })
    } catch {
      setToast({ message: '复制失败，请选中文字手动复制。' })
    }
  }

  function fillClarification(value: string) {
    const separator = draft && !draft.endsWith('\n') ? '\n' : ''
    const updated = `${draft}${separator}${value}`
    if (updated.length > questionLimit) {
      setToast({ message: '输入已达长度上限，请缩短草稿后补充。' })
    } else if (!draft.split('\n').includes(value)) {
      setDraft(updated)
    }
    revealColumn(chatViewRef.current)
    composerRef.current?.focus({ preventScroll: true })
  }

  function prepareCandidate(detail: ExperienceCandidate, messageId: string) {
    setCandidate({ conversationId: detail.conversationId, messageId, scenarioHint: detail.situation.slice(0, 600),
      rawText: [detail.conclusion.title, ...detail.conclusion.steps].join('\n\n').slice(0, 12_000) })
    window.dispatchEvent(new CustomEvent(experienceCandidateEvent, { detail }))
  }

  async function submitFeedback(reason: string): Promise<boolean> {
    if (!feedbackMessageId) return false
    try {
      await sendFeedback(feedbackMessageId, reason)
    } catch {
      return false
    }
    setToast({ message: '已记下，可在「试用反馈」里查看。' })
    setFeedbackMessageId((current) => current === feedbackMessageId ? null : current)
    return true
  }

  return (
    <div className="workbench" onKeyDown={(event) => {
      if (event.key === 'Escape' && referenceVisible && !feedbackMessageId && !personalCenterSection && !candidate && !remember) {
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
          <h1 id="workspace-title">{page === 'chat' && workbench.temporary ? '临时对话' : workspaceTitles[page]}</h1>
          {!sidebarOpen && (
            <button className="panel-toggle topbar-new" type="button" aria-label="新建对话" title="新建对话" onClick={() => startConversation()}>
              <Plus size={20} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="topbar-end">
          {page === 'chat' ? <button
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
          </button> : <button className="panel-toggle" type="button" aria-label="返回对话" title="返回对话" onClick={() => setPage('chat')}>
            <ArrowLeft size={18} aria-hidden="true" /><span className="panel-toggle-label">返回对话</span>
          </button>}
        </div>
      </header>

      <div className="workspace-scroll" ref={workspaceScrollRef}>
        <div className="workspace-body" data-sidebar-open={sidebarOpen} data-reference-open={referenceVisible} style={columnWidths}>
          <aside id={conversationSidebarId} ref={sidebarRef} className="sidebar" aria-label="工作台导航" hidden={!sidebarOpen}>
            <div className="brand"><BrandMark /><span>Leader 智能体</span></div>
            <div className="sidebar-commands">
              <button ref={newConversationRef} className="new-conversation" type="button" onClick={() => startConversation()}>
                <Plus size={24} aria-hidden="true" /> <span>新建对话</span>
              </button>
              <nav className="sidebar-tools" aria-label="个人工作台">
                <button type="button" aria-current={page === 'knowledge' ? 'page' : undefined} onClick={() => openWorkspacePage('knowledge')}>
                  <LibraryBig size={17} aria-hidden="true" />知识库
                </button>
                <button type="button" aria-current={page === 'memory' ? 'page' : undefined} onClick={() => openWorkspacePage('memory')}>
                  <Brain size={17} aria-hidden="true" />我的记忆
                </button>
                <button type="button" aria-current={page === 'feedback' ? 'page' : undefined} onClick={() => openWorkspacePage('feedback')}>
                  <MessageSquareWarning size={17} aria-hidden="true" />试用反馈
                </button>
              </nav>
            </div>
            <ConversationHistory
              conversations={workbench.conversations}
              legacyHistory={workbench.legacyHistory}
              activeId={page === 'chat' ? workbench.activeId : ''}
              activeKind={workbench.view}
              onOpen={openConversation}
              onDelete={setDeleteTarget}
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
          {page !== 'chat' && <main className="personal-workspace" ref={personalViewRef} tabIndex={-1} aria-labelledby="workspace-title">
            <div className="personal-workspace-content">
              {page === 'knowledge' && <KnowledgeWorkspace role={accountRole} />}
              {page === 'memory' && <MemoryWorkspace conversations={workbench.memoryConversations}
                selectedId={selectedMemory} onOpenSource={openMemorySource} onMemoryChanged={workbench.invalidateMemory} />}
              {page === 'feedback' && <TrialFeedbackWorkspace conversations={workbench.memoryConversations} />}
            </div>
          </main>}
          <main className="chat-view" ref={chatViewRef} aria-labelledby="workspace-title" hidden={page !== 'chat'}>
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
                {workbench.temporary && <p className="view-label">临时对话 · 跳过个人记忆的读取和提炼</p>}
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
                {workbench.view === 'practice' && <p className="view-label">本页练习 · 刷新后清除</p>}
                {exchanges.length ? exchanges.map((exchange) => {
                  const draftKey = JSON.stringify([workbench.activeId, exchange.answer?.id ?? exchange.id])
                  return (
                    <ExchangeView
                      key={exchange.id}
                      exchange={exchange}
                      conversationId={workbench.activeId}
                      referencePanelId={referencePanelId}
                      onResumeStream={exchange === streaming && workbench.streamInterrupted ? workbench.resumeStream : undefined}
                      copied={toast?.copiedId === exchange.id}
                      actionDraft={actionDrafts[draftKey]}
                      onDraftChange={(value) => setActionDrafts((current) => ({ ...current, [draftKey]: value }))}
                      onCopyDraft={(value) => void copyText(value, '行动草稿已复制')}
                      onCandidate={accountRole && workbench.view === 'server' ? (detail) => prepareCandidate(detail, exchange.id) : undefined}
                      onFill={workbench.view === 'server' && exchange === activeClarification ? fillClarification : undefined}
                      onCopy={(answer) => void copyAnswer(exchange.id, answer)}
                      onOpenCitation={(citation, trigger) => openReferencePanel(trigger, citation)}
                      onFeedback={setFeedbackMessageId}
                      onRetry={() => void workbench.retryExchange(exchange.id)}
                      onResend={() => {
                        if (workbench.resendExchange(exchange.id)) stickToBottom.current = true
                      }}
                      onDiscard={() => {
                        if (workbench.discardUnacceptedSend(exchange.id)) setDraft((current) => current || exchange.question)
                      }}
                      onRemember={workbench.view === 'server' && !workbench.temporary && exchange.runId && exchange.question.trim()
                        ? () => setRemember({ id: exchange.id, text: exchange.question }) : undefined}
                      onOpenMemory={(id) => openWorkspacePage('memory', id)}
                      retryDisabled={isGenerating || workbench.connection !== 'ready'}
                    />
                  )
                }) : workbench.detailLoading || (workbench.view === 'server' && workbench.connection === 'connecting') ? (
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
              {draftAttachment && (
                <div className="composer-attachment">
                  {attachmentPreview?.file === draftAttachment && <img src={attachmentPreview.url} alt="待发送图片预览" />}
                  <span>{draftAttachment.name}</span>
                  <button type="button" className="button-secondary" aria-label="移除附件" onClick={() => setDraftAttachment(undefined)}>
                    <X size={16} aria-hidden="true" />
                  </button>
                </div>
              )}
              <label className="sr-only" htmlFor="question">输入问题</label>
              <textarea
                ref={composerRef}
                id="question"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={typeQuestion}
                placeholder="输入问题…"
                maxLength={questionLimit}
                rows={1}
              />
              <div className="composer-actions">
                {hasModelPicker && (
                  <>
                    <input ref={fileInput} type="file" hidden accept=".png,.jpg,.jpeg,.webp,.md,.txt" onChange={(event) => {
                      chooseAttachment(event.currentTarget.files?.[0]); event.currentTarget.value = ''
                    }} />
                    <button type="button" className="button-secondary composer-attach-button" aria-label="添加附件"
                      title="添加图片、Markdown 或 TXT" disabled={isGenerating || workbench.hasUnacceptedQuestion}
                      onClick={() => fileInput.current?.click()}>
                      <Paperclip size={18} aria-hidden="true" />
                    </button>
                    <button type="button" className="composer-web-search"
                      disabled={!workbench.webSearchAvailable} aria-pressed={workbench.webSearchEnabled}
                      title={!workbench.webSearchAvailable ? '当前环境未启用联网搜索'
                        : workbench.webSearchEnabled ? '关闭联网，仅查内部资料' : '开启联网，允许检索外部参考'}
                      onClick={workbench.toggleWebSearch}>
                      <Globe size={16} aria-hidden="true" />联网
                    </button>
                  </>
                )}
                {hasModelPicker && (
                  <ModelPicker
                    key={workbench.activeId}
                    models={workbench.availableModels}
                    selectedId={workbench.selectedModel?.id}
                    label={modelLabel}
                    describedBy={modelHint ? 'composer-model-hint' : undefined}
                    onSelect={workbench.selectModel}
                  />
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
              {needsVision && <div className="composer-model-notice" role="status">
                {workbench.modelCatalog?.models.some((model) => model.supportsImage)
                  ? '请在发送前切换到支持图片的模型。' : '目前没有已配置的视觉模型。你可以移除图片并补充文字。'}
              </div>}
              {hasModelPicker && modelHint && (
                <div className="composer-model-notice" role="status">
                  <span id="composer-model-hint">{modelHint}</span>
                  {workbench.modelCatalogError && (
                    <button type="button" className="button-secondary" onClick={workbench.reloadModels}>重载模型</button>
                  )}
                </div>
              )}
            </form>}
          </main>
          {referenceVisible && (
            <PanelResizeHandle side="right" panelId={referencePanelId} label="调整资料栏宽度" width={referenceWidth} limits={referenceLimits} onResize={(width) => updateSidebarLayout({ referenceWidth: width })} />
          )}
          <ReferenceDrawer
            id={referencePanelId}
            panelRef={referencePanelRef}
            open={referenceVisible}
            citations={conversationCitations}
            selectedCitation={selectedCitation}
            requestKey={referenceSelection?.requestKey ?? 0}
            onSelect={selectReference}
            onClose={closeReferencePanel}
            headingRef={referenceHeadingRef}
          />
        </div>
      </div>

      <div className={toast ? 'toast' : 'sr-only'} role="status">{toast?.message}</div>
      {remember && <RememberMessageDialog messageId={remember.id} text={remember.text} onClose={() => setRemember(undefined)} onSaved={() => {
        setRemember(undefined)
        setToast({ message: '已记住，可在「我的记忆」里查看。' })
      }} />}
      {candidate && accountRole && <LeaderScriptDialog role={accountRole} source={candidate} onClose={() => setCandidate(undefined)}
        onChanged={(message) => { if (message) setToast({ message }) }} />}
      {personalCenterSection && (
        <PersonalCenter
          initialSection={personalCenterSection}
          nickname={nickname}
          accountName={accountName}
          onLogout={onLogout}
          rememberSidebars={rememberSidebars}
          theme={theme}
          onSaveNickname={(value) => setPreferences((current) => ({ ...current, nickname: value }))}
          onRememberSidebars={(value) => setPreferences((current) => ({ ...current, rememberSidebars: value }))}
          onChangeTheme={(value) => setPreferences((current) => ({ ...current, theme: value }))}
          onStartTemporary={() => { setPersonalCenterSection(null); startConversation(true) }}
          onClose={() => setPersonalCenterSection(null)}
        />
      )}
      {feedbackMessageId && <FeedbackDialog onClose={() => setFeedbackMessageId(null)} onSubmit={submitFeedback} />}
      {deleteTarget && <DeleteConversationDialog title={deleteTarget.title} onClose={() => setDeleteTarget(null)}
        onDelete={() => confirmDeleteConversation(deleteTarget.id)} />}
    </div>
  )
}
