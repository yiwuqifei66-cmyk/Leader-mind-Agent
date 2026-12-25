import { navigateReview } from './reviewNavigation'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, FormEvent, KeyboardEvent, MouseEvent } from 'react'
import {
  ArrowDown,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Brain,
  BookOpen,
  ClipboardCheck,
  Clock3,
  Globe,
  LibraryBig,
  MessageSquare,
  MessageSquareWarning,
  PanelLeft,
  PanelRight,
  Paperclip,
  Plus,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  UserRound,
  X,
} from 'lucide-react'
import { requestsPractice } from './demo'
import { clearAccountDrafts, clearConversationDraft, draftKey, loadDraft, saveDraft, shouldConfirmAttachmentSwitch, shouldConfirmDraftOverwrite } from './draftStore'
import { experienceCandidateEvent } from './actionDraft'
import type { ExperienceCandidate } from './actionDraft'
import { BrandMark } from './BrandMark'
import { ConversationHistory } from './ConversationHistory'
import { copyActionDescriptor, formatReplyForCopy, pendingClarification } from './dialoguePresentation'
import { ExchangeView } from './ExchangeView'
import { KnowledgeWorkspace } from './KnowledgeWorkspace'
import { LeaderScriptDialog } from './LeaderScriptDialog'
import { MemoryWorkspace, RememberMessageDialog } from './MemoryWorkspace'
import { ModelPicker } from './ModelPicker'
import { PanelResizeHandle } from './PanelResizeHandle'
import { PersonalCenter } from './PersonalCenter'
import type { LeaderScriptInput, MemorySource } from './personalApi'
import { panelLayout, selectTurn, turnKey, type TurnSelection } from './answerSelection'
import { ReferenceDrawer, hasAnswerContext } from './ReferenceDrawer'
import { TrialFeedbackWorkspace } from './TrialFeedbackWorkspace'
import { WikiReview } from './WikiReview'
import { DeleteConversationDialog, FeedbackDialog } from './WorkbenchDialogs'
import { useWorkbench } from './useWorkbench'
import type { DisplayAnswer } from './useWorkbench'
import { citationKey, imageAttachmentName, request, sendFeedback } from './workbenchApi'
import type { AccountUser, CitationReference } from './workbenchApi'
import { applyWorkbenchTheme, referenceLimits, saveWorkbenchPreferences, sidebarLimits } from './workbenchPreferences'
import type { SidebarLayout, WorkbenchPreferences } from './workbenchPreferences'

const conversationSidebarId = 'conversation-sidebar'
const referencePanelId = 'reference-panel'
const questionLimit = 6000
const textFile = /\.(?:md|txt)$/iu
const workspaceTitles = { chat: '问答', knowledge: '知识库', review: '知识审核', memory: '我的记忆', feedback: '试用反馈' } as const
type WorkspacePage = keyof typeof workspaceTitles

export const exampleQuestions = [
  { icon: MessageSquare, label: '回复微信', question: '家长觉得费用太高想再对比看看，帮我写一段微信回复' },
  { icon: Sparkles, label: '写朋友圈', question: '帮我写一条今天带学员突破不敢开口的朋友圈' },
  { icon: ClipboardCheck, label: '查制度', question: '查一下现行线上和线下课程的报价与优惠时限制度' },
  { icon: BookOpen, label: '新人练习', question: '来一道咨询审核练习题' },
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
  const [page, changePage] = useState<WorkspacePage>('chat')
  function setPage(next: WorkspacePage) {
    navigateReview(() => changePage(next))
  }
  const [canReview, setCanReview] = useState(false)
  const [pendingReviewCount, setPendingReviewCount] = useState(0)
  const [selectedMemory, setSelectedMemory] = useState<string>()
  const [sourceJump, setSourceJump] = useState<{ conversationId: string; messageId: string }>()
  const [remember, setRemember] = useState<{ id: string; text: string }>()
  const { nickname, rememberSidebars, theme, sidebars } = preferences
  const { sidebarOpen, sidebarWidth, referenceWidth } = sidebars
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const [drawer, setDrawer] = useState<'history' | 'reference' | null>(null)
  const [panelOverrides, setPanelOverrides] = useState(new Map<string, boolean>())
  useEffect(() => {
    const resize = () => {
      setViewportWidth(window.innerWidth)
    }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const draftsRef = useRef<Map<string, string>>(new Map())
  const previousAccountRef = useRef(accountId)
  const [draft, setDraft] = useState('')
  const [draftAttachment, setDraftAttachment] = useState<File>()
  const [attachmentPreview, setAttachmentPreview] = useState<{ file: File; url: string }>()
  const currentDraftKey = draftKey(accountId, workbench.view, workbench.activeId)
  const updateDraft = (next: string | ((current: string) => string)) => {
    setDraft((current) => {
      const value = typeof next === 'function' ? next(current) : next
      saveDraft(draftsRef.current, currentDraftKey, value)
      return value
    })
  }
  useEffect(() => {
    if (previousAccountRef.current !== accountId) {
      clearAccountDrafts(draftsRef.current, previousAccountRef.current)
      previousAccountRef.current = accountId
      setDraftAttachment(undefined)
    }
    setDraft(loadDraft(draftsRef.current, currentDraftKey))
  }, [accountId, currentDraftKey])
  const fileInput = useRef<HTMLInputElement>(null)
  const [candidate, setCandidate] = useState<LeaderScriptInput>()
  const [sendPulse, setSendPulse] = useState<{ left: number; top: number; key: number } | null>(null)
  const [showLatest, setShowLatest] = useState(false)
  const [referenceSelection, setReferenceSelection] = useState<(TurnSelection & { citation?: CitationReference; requestKey: number }) | null>(null)
  const [feedbackMessageId, setFeedbackMessageId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null)
  const [toast, setToast] = useState<{ message: string; copiedId?: string } | null>(null)
  const sidebarToggleRef = useRef<HTMLButtonElement>(null)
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
  useEffect(() => {
    if (!accountRole) {
      setCanReview(false)
      setPendingReviewCount(0)
      return
    }
    const controller = new AbortController()
    void request<{ canReview: boolean }>('/api/wiki/access', { signal: controller.signal })
      .then((access) => {
        if (controller.signal.aborted) return
        setCanReview(Boolean(access.canReview))
        if (!access.canReview) {
          setPendingReviewCount(0)
          return
        }
        return request<{ drafts: unknown[]; pages: { id: string }[]; autoReview?: { exceptions: { pageId: string }[] } }>(
          '/api/wiki', { signal: controller.signal },
        ).then((review) => {
          if (controller.signal.aborted) return
          const ids = new Set(review.pages.map((item) => item.id))
          const pageChecks = review.autoReview?.exceptions.filter((item) => ids.has(item.pageId)).length ?? 0
          setPendingReviewCount(review.drafts.length + pageChecks)
        }).catch(() => {})
      })
      .catch(() => {
        if (!controller.signal.aborted) setCanReview(false)
      })
    return () => controller.abort()
  }, [accountRole])

  const modelHint = workbench.modelChoiceUnavailable ? '此对话原选的模型已不可用，请重新选择。' : workbench.modelCatalogError
  const modelLabel = workbench.selectedModel?.label ?? (workbench.modelCatalog ? '请选择模型'
    : workbench.modelCatalogError || workbench.connection === 'offline' ? '模型不可用' : '加载模型…')
  const conversation = JSON.stringify([workbench.view, workbench.activeId])
  const latest = turnKey(exchanges.at(-1))
  const selectedTurn = selectTurn(conversation, exchanges, referenceSelection)
  const hasContext = Boolean(selectedTurn && hasAnswerContext(selectedTurn)
    && !workbench.detailLoading && !workbench.detailError)
  const turnCitations = selectedTurn?.answer?.citations ?? []
  const requestedCitation = referenceSelection?.conversation === conversation && referenceSelection.latest === latest
    ? referenceSelection.citation : undefined
  const selectedCitation = requestedCitation
    ? turnCitations.find(item => citationKey(item) === citationKey(requestedCitation)) ?? null : null
  const wantsPanel = panelOverrides.get(conversation) ?? initialPreferences.sidebars.referenceOpen
  const { historyDocked, referenceDocked } = panelLayout(viewportWidth, sidebarWidth,
    hasContext && wantsPanel ? referenceWidth : 0)
  const referenceVisible = page === 'chat' && hasContext
    && (referenceDocked ? wantsPanel : drawer === 'reference')
  const sidebarVisible = page === 'chat' && (historyDocked ? sidebarOpen : drawer === 'history')
  const overlay = (sidebarVisible && !historyDocked) || (referenceVisible && !referenceDocked)

  useLayoutEffect(() => {
    if ((drawer === 'history' && historyDocked) || (drawer === 'reference' && referenceDocked)) {
      setDrawer(null)
    }
  }, [drawer, historyDocked, referenceDocked])

  useLayoutEffect(() => {
    setDrawer(null)
    setReferenceSelection(null)
    referenceTriggerRef.current = null
  }, [conversation, latest])

  const activeConversationTitle = page === 'chat'
    ? (workbench.temporary ? '临时对话'
      : workbench.conversations.find((item) => item.id === workbench.activeId)?.title
        ?? workbench.legacyHistory.find((item) => item.id === workbench.activeId)?.title
        ?? workspaceTitles.chat)
    : workspaceTitles[page]
  const avatarInitial = nickname.trim().slice(0, 1)
  const columnWidths = {
    '--sidebar-width': sidebarVisible && historyDocked ? `${sidebarWidth}px` : '0px',
    '--reference-width': referenceVisible && referenceDocked ? `${referenceWidth}px` : '0px',
  } as CSSProperties

  useLayoutEffect(() => {
    applyWorkbenchTheme(theme)
  }, [theme])

  useLayoutEffect(() => {
    saveWorkbenchPreferences(preferences, accountId)
  }, [accountId, preferences])

  useLayoutEffect(() => {
    if (sidebarVisible && revealSidebarOnOpen.current) {
      if (!historyDocked) newConversationRef.current?.focus({ preventScroll: true })
      revealSidebarOnOpen.current = false
    } else {
      revealColumn(page === 'chat' ? chatViewRef.current : personalViewRef.current)
    }
  }, [sidebarVisible, historyDocked, page])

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
  }, [referenceVisible, selectedTurn?.id])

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
    revealSidebarOnOpen.current = !sidebarVisible
    if (historyDocked) updateSidebarLayout({ sidebarOpen: !sidebarVisible })
    else setDrawer(sidebarVisible ? null : 'history')
  }

  function setPanelOpen(open: boolean) {
    setDrawer(!referenceDocked && open ? 'reference' : null)
    setPanelOverrides(current => new Map(current).set(conversation, open))
    if (referenceDocked) updateSidebarLayout({ referenceOpen: open })
  }

  function selectReference(citation?: CitationReference, turn = selectedTurn) {
    if (!turn) return
    setReferenceSelection(current => ({
      conversation, latest, selected: turnKey(turn), citation, requestKey: (current?.requestKey ?? 0) + 1,
    }))
  }

  function openReferencePanel(trigger: HTMLElement, turn = selectedTurn, citation?: CitationReference) {
    referenceTriggerRef.current = trigger
    selectReference(citation, turn)
    setPanelOpen(true)
    if (referenceVisible) referenceHeadingRef.current?.focus({ preventScroll: true })
  }

  function closeReferencePanel(trigger = referenceTriggerRef.current) {
    referenceRestoreFocusRef.current = trigger ?? referenceToggleRef.current
    setPanelOpen(false)
  }

  function fillFromPanel(value: string) {
    if (value.length > questionLimit) {
      setToast({ message: '内容超过输入长度限制。' })
      return
    }
    if (shouldConfirmDraftOverwrite(draft, value) && !window.confirm('用这条追问替换当前草稿？')) return
    updateDraft(value)
    setDrawer(null)
    window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
  }

  function resetChatView(clearDraftText = false) {
    stickToBottom.current = false
    lastScrollTop.current = 0
    setShowLatest(false)
    if (clearDraftText) updateDraft('')
    setDraftAttachment(undefined)
    setReferenceSelection(null)
    referenceTriggerRef.current = null
    setDrawer(null)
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

  function confirmLeaveAttachment(isSame: boolean): boolean {
    if (!shouldConfirmAttachmentSwitch(Boolean(draftAttachment), isSame)) return true
    return window.confirm('切换对话会移除当前未发送的附件，确认切换吗？')
  }

  function startConversation(temporary = false) {
    if (!confirmLeaveAttachment(false)) return
    saveDraft(draftsRef.current, currentDraftKey, draft)
    navigateReview(() => {
      changePage('chat')
      workbench.newConversation(temporary)
      resetChatView(false)
      window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
    })
  }

  function openConversation(id: string, kind: 'server' | 'legacy') {
    const isSame = workbench.activeId === id && workbench.view === kind
    if (!confirmLeaveAttachment(isSame)) return
    saveDraft(draftsRef.current, currentDraftKey, draft)
    navigateReview(() => {
      changePage('chat')
      setDrawer(null)
      if (isSame) return
      workbench.selectConversation(id, kind)
      resetChatView(false)
    })
  }

  async function confirmDeleteConversation(id: string) {
    clearConversationDraft(draftsRef.current, accountId, id)
    const clearedActive = await workbench.deleteConversation(id)
    setSourceJump((current) => current?.conversationId === id ? undefined : current)
    if (clearedActive) {
      resetChatView(true)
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
    setDrawer(null)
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
    updateDraft('')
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
    const text = formatReplyForCopy(answer)
    if (!text.trim()) {
      setToast({ message: '当前回答包含混合受众或失效依据，请手动选中需要发送的文字复制。' })
      return
    }
    await copyText(text, copyActionDescriptor(answer).toast, id)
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
      updateDraft(updated)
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
      if (event.defaultPrevented || deleteTarget || feedbackMessageId || personalCenterSection || candidate || remember) return
      if (event.key === 'Escape' && drawer === 'history') {
        setDrawer(null)
        sidebarToggleRef.current?.focus()
      } else if (event.key === 'Escape' && referenceVisible) {
        event.preventDefault()
        closeReferencePanel()
      }
    }}>
      <nav className="app-rail" aria-label="主导航">
        <button type="button" className="rail-logo" aria-label="教务智能体首页" title="教务智能体" onClick={() => setPage('chat')}>
          <BrandMark />
        </button>
        <div className="rail-nav">
          <button type="button" className="rail-item" aria-current={page === 'chat' ? 'page' : undefined} onClick={() => setPage('chat')}>
            <MessageSquare size={18} aria-hidden="true" />
            <span>问答</span>
          </button>
          <button type="button" className="rail-item" aria-current={page === 'knowledge' ? 'page' : undefined} onClick={() => openWorkspacePage('knowledge')}>
            <LibraryBig size={18} aria-hidden="true" />
            <span>知识库</span>
          </button>
          {canReview && (
            <button type="button" className="rail-item" aria-current={page === 'review' ? 'page' : undefined} onClick={() => openWorkspacePage('review')}>
              <ShieldCheck size={18} aria-hidden="true" />
              <span>审核</span>
              {pendingReviewCount > 0 && <span className="rail-badge" aria-label={`${pendingReviewCount} 项待处理`}>{pendingReviewCount}</span>}
            </button>
          )}
          <button type="button" className="rail-item" aria-current={page === 'memory' ? 'page' : undefined} onClick={() => openWorkspacePage('memory')}>
            <Brain size={18} aria-hidden="true" />
            <span>记忆</span>
          </button>
          <button type="button" className="rail-item" aria-current={page === 'feedback' ? 'page' : undefined} onClick={() => openWorkspacePage('feedback')}>
            <MessageSquareWarning size={18} aria-hidden="true" />
            <span>反馈</span>
          </button>
        </div>
        <div className="rail-spacer" />
        <div className="rail-footer">
          <button
            className="rail-settings"
            type="button"
            aria-label="设置"
            aria-haspopup="dialog"
            title="设置"
            onClick={() => setPersonalCenterSection('settings')}
          >
            <Settings size={18} aria-hidden="true" />
          </button>
          <button
            className="rail-avatar"
            type="button"
            aria-label={`个人中心：${nickname}`}
            aria-haspopup="dialog"
            title={`个人中心：${nickname}`}
            onClick={() => setPersonalCenterSection('profile')}
          >
            {avatarInitial || <UserRound size={16} aria-hidden="true" />}
          </button>
        </div>
      </nav>

      <div className="workbench-main">
        <header className="topbar">
          <div className="topbar-start">
            {page === 'chat' && (
              <button
                className="panel-toggle sidebar-toggle"
                ref={sidebarToggleRef}
                type="button"
                aria-label="对话栏"
                aria-controls={conversationSidebarId}
                aria-expanded={sidebarVisible}
                onClick={toggleSidebar}
              >
                <PanelLeft size={16} aria-hidden="true" />
                <span className="panel-toggle-label">对话栏</span>
              </button>
            )}
            <h1 id="workspace-title">{activeConversationTitle}</h1>
            {page === 'chat' && turnCitations.length > 0 && (
              <span className="topbar-meta">依据 {turnCitations.length} 条</span>
            )}
            {page === 'chat' && !sidebarVisible && (
              <button className="panel-toggle topbar-new" type="button" aria-label="新建对话" title="新建对话" onClick={() => startConversation()}>
                <Plus size={18} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="topbar-end">
            {page === 'chat' ? hasContext && <button
              className="panel-toggle reference-toggle"
              type="button"
              ref={referenceToggleRef}
              aria-label="依据"
              aria-controls={referencePanelId}
              aria-expanded={referenceVisible}
              onClick={(event) => {
                if (referenceVisible) closeReferencePanel(event.currentTarget)
                else openReferencePanel(event.currentTarget)
              }}
            >
              <PanelRight size={16} aria-hidden="true" />
              <span className="panel-toggle-label">依据</span>
            </button> : <button className="panel-toggle" type="button" aria-label="返回问答" title="返回问答" onClick={() => setPage('chat')}>
              <ArrowLeft size={16} aria-hidden="true" /><span className="panel-toggle-label">返回问答</span>
            </button>}
          </div>
        </header>

        <div className="workspace-scroll">
          <div className="workspace-body" data-sidebar-open={sidebarVisible && historyDocked} data-reference-open={referenceVisible && referenceDocked} style={columnWidths}>
            {overlay && <button type="button" className="workspace-scrim" aria-label="关闭侧栏"
              onClick={() => drawer === 'reference' ? closeReferencePanel() : setDrawer(null)} />}
            <aside data-overlay={!historyDocked} id={conversationSidebarId} className="sidebar" aria-label="对话列表" hidden={!sidebarVisible}>
              <div className="sidebar-header">
                <h2 className="sidebar-title">问答</h2>
                <button
                  type="button"
                  className="sidebar-temp-btn"
                  title="新建临时对话（不读写个人记忆，消息和附件仍保存到历史）"
                  aria-label="新建临时对话"
                  onClick={() => startConversation(true)}
                >
                  <Clock3 size={15} aria-hidden="true" />
                  <span>临时</span>
                </button>
              </div>
              <div className="sidebar-commands">
                <button ref={newConversationRef} className="new-conversation" type="button" onClick={() => startConversation()}>
                  <Plus size={16} aria-hidden="true" /> <span>新建对话</span>
                </button>
              </div>
              <ConversationHistory
                conversations={workbench.conversations}
                legacyHistory={workbench.legacyHistory}
                activeId={page === 'chat' ? workbench.activeId : ''}
                activeKind={workbench.view}
                onOpen={openConversation}
                onDelete={setDeleteTarget}
              />
            </aside>
            {sidebarVisible && historyDocked && (
              <PanelResizeHandle side="left" panelId={conversationSidebarId} label="调整对话栏宽度" width={sidebarWidth} limits={sidebarLimits} onResize={(width) => updateSidebarLayout({ sidebarWidth: width })} />
            )}
            {page !== 'chat' && <main className="personal-workspace" ref={personalViewRef} tabIndex={-1} aria-labelledby="workspace-title">
              <div key={page} className={page === 'review' ? 'personal-workspace-content personal-workspace-content-wide' : 'personal-workspace-content'}>
                {page === 'knowledge' && <KnowledgeWorkspace key={accountRole} role={accountRole} />}
                {page === 'review' && <WikiReview standalone onPendingCount={setPendingReviewCount} />}
                {page === 'memory' && <MemoryWorkspace conversations={workbench.memoryConversations}
                  selectedId={selectedMemory} onOpenSource={openMemorySource} onMemoryChanged={workbench.invalidateMemory} />}
                {page === 'feedback' && <TrialFeedbackWorkspace conversations={workbench.memoryConversations} />}
              </div>
            </main>}
          <main className="chat-view" ref={chatViewRef} aria-labelledby="workspace-title" hidden={page !== 'chat'} inert={overlay}>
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
                {workbench.temporary && <p className="view-label">临时对话 · 不读写个人记忆。消息和附件仍会保存，可在历史记录中删除。</p>}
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
                {exchanges.length ? exchanges.map((exchange) => (
                  <ExchangeView
                    key={exchange.id}
                    exchange={exchange}
                    conversationId={workbench.activeId}
                    referencePanelId={referencePanelId}
                    onResumeStream={exchange === streaming && workbench.streamInterrupted ? workbench.resumeStream : undefined}
                    copied={toast?.copiedId === exchange.id}
                    onCandidate={accountRole && workbench.view === 'server' ? (detail) => prepareCandidate(detail, exchange.id) : undefined}
                    onFill={workbench.view === 'server' && exchange === activeClarification ? fillClarification : undefined}
                    onCopy={(answer) => void copyAnswer(exchange.id, answer)}
                    onOpenCitation={(citation, trigger) => openReferencePanel(trigger, exchange, citation)}
                    onOpenContext={trigger => openReferencePanel(trigger, exchange)}
                    onFeedback={setFeedbackMessageId}
                    onRetry={() => void workbench.retryExchange(exchange.id)}
                    onResend={() => {
                      if (workbench.resendExchange(exchange.id)) stickToBottom.current = true
                    }}
                    onDiscard={() => {
                      if (workbench.discardUnacceptedSend(exchange.id)) updateDraft((current) => current || exchange.question)
                    }}
                    onRemember={workbench.view === 'server' && !workbench.temporary && exchange.runId && exchange.question.trim()
                      ? () => setRemember({ id: exchange.id, text: exchange.question }) : undefined}
                    onOpenMemory={(id) => openWorkspacePage('memory', id)}
                    retryDisabled={isGenerating || workbench.connection !== 'ready'}
                  />
                )) : workbench.detailLoading || (workbench.view === 'server' && workbench.connection === 'connecting') ? (
                  <p className="view-label" role="status">正在加载对话…</p>
                ) : !workbench.detailError && (
                  <div className="empty-chat">
                    <div className="welcome-panel">
                      <span className="welcome-mark"><Bot aria-hidden="true" /></span>
                      <h2>开始新的对话</h2>
                      <p>可以回复微信、写朋友圈、查制度或做新人练习。</p>
                    </div>
                    <div className="example-questions">
                      {exampleQuestions.map(({ icon: Icon, label, question }) => (
                        <button key={question} type="button" className="example-question" onClick={() => {
                          if (shouldConfirmDraftOverwrite(draft, question) && !window.confirm('用这条示例替换当前草稿？')) return
                          updateDraft(question)
                          composerRef.current?.focus()
                        }}>
                          <Icon size={20} aria-hidden="true" />
                          <span><strong>{label}</strong> · {question}</span>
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
                onChange={(event) => updateDraft(event.target.value)}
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
                      title={workbench.selectedModel?.id === 'local-rules' ? '本地规则不调用远程模型或网页搜索'
                        : !workbench.webSearchAvailable ? '当前环境未启用联网搜索'
                        : workbench.webSearchEnabled ? '关闭联网，仅查内部资料' : '开启联网，允许检索外部参考'}
                      onClick={workbench.toggleWebSearch}>
                      <Globe size={16} aria-hidden="true" />{workbench.webSearchEnabled ? '联网开' : '联网关'}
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
              {hasModelPicker && !modelHint && <small className="text-[var(--subtle)]">
                {workbench.selectedModel?.id === 'local-rules' ? '当前为本地规则模式，无法生成分析答复；请切换可用模型或直接查阅资料库手册。'
                  : workbench.webSearchEnabled ? '远程模型可使用对话上下文和附件，并可搜索网页。'
                    : '远程模型可使用对话上下文和附件，不搜索网页。'}
              </small>}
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
          {referenceVisible && referenceDocked && (
            <PanelResizeHandle side="right" panelId={referencePanelId} label="调整资料栏宽度" width={referenceWidth} limits={referenceLimits} onResize={(width) => updateSidebarLayout({ referenceWidth: width })} />
          )}
            <ReferenceDrawer
              id={referencePanelId}
              panelRef={referencePanelRef}
              open={referenceVisible}
              key={JSON.stringify([conversation, turnKey(selectedTurn)])}
              exchange={selectedTurn}
              onBack={() => selectReference()}
              onFill={fillFromPanel}
              citations={turnCitations}
              selectedCitation={selectedCitation}
              requestKey={referenceSelection?.requestKey ?? 0}
              onSelect={citation => selectReference(citation)}
              onClose={closeReferencePanel}
              headingRef={referenceHeadingRef}
            />
          </div>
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
          onLogout={onLogout ? async () => {
            clearAccountDrafts(draftsRef.current, accountId)
            setDraft('')
            setDraftAttachment(undefined)
            await onLogout()
          } : undefined}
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
