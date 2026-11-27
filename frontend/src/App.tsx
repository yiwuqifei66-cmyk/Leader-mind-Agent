import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import {
  ArrowDown,
  Bot,
  BookOpen,
  CalendarClock,
  Check,
  ChevronRight,
  CircleAlert,
  ClipboardCheck,
  Copy,
  FileText,
  PanelRight,
  Plus,
  Send,
  UserRound,
} from 'lucide-react'
import { requestsPractice } from './demo'
import { ConversationHistory } from './ConversationHistory'
import { ReferencePanel } from './ReferencePanel'
import { FeedbackDialog } from './WorkbenchDialogs'
import { useWorkbench } from './useWorkbench'
import type { DisplayAnswer, DisplayExchange } from './useWorkbench'
import { useStreamingText } from './useStreamingText'
import { citationKey, sendFeedback } from './workbenchApi'
import type { CitationReference } from './workbenchApi'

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

function BrandMark() {
  return (
    <svg className="brand-mark" aria-hidden="true" viewBox="0 0 42 42">
      <path fill="#13756d" d="m5.2 23.2 3.9-2.6 11.2 7a1.3 1.3 0 0 0 1.4 0l11.2-7 3.9 2.6c2.3 1.5 2.3 3.7 0 5.2L23 37a3.8 3.8 0 0 1-4 0L5.2 28.4c-2.3-1.5-2.3-3.7 0-5.2Z" />
      <path fill="#009980" d="M18.8 3.1a4.1 4.1 0 0 1 4.4 0l13.6 8.7c2.4 1.5 2.4 4 0 5.5L23.2 26a4.1 4.1 0 0 1-4.4 0L5.2 17.3c-2.4-1.5-2.4-4 0-5.5Z" />
      <path fill="#18ae94" d="M18.8 3.1a4.1 4.1 0 0 1 4.4 0l13.6 8.7c1.1.7 1.7 1.6 1.8 2.4H3.4c.1-.8.7-1.7 1.8-2.4Z" />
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
      aria-controls="reference-panel"
      onClick={(event) => onOpen(event.currentTarget)}
    >
      <span className="citation-icon"><FileText size={30} aria-hidden="true" /></span>
      <span className="citation-text">
        <strong>{citation.title}</strong>
        <span>{citation.section}</span>
      </span>
      <span className="citation-action">
        查看原文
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
  retryDisabled,
}: {
  exchange: DisplayExchange
  streamingText: string
  copied: boolean
  onCopy: (answer: DisplayAnswer) => void
  onOpenCitation: (citation: CitationReference, trigger: HTMLButtonElement) => void
  onFeedback: (assistantMessageId: string) => void
  onRetry: () => void
  retryDisabled: boolean
}) {
  const { answer, question, status, text, error, retryable, retrying } = exchange
  const assistantMessageId = answer?.id

  return (
    <article className="exchange" aria-label="一轮问答">
      <div className="message-row">
        <span className="avatar avatar-user" aria-hidden="true">
          <UserRound fill="currentColor" strokeWidth={1.4} />
        </span>
        <p className="question-bubble">{question}</p>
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
                <button className="button-secondary" type="button" onClick={() => onCopy(answer)}>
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

export function App() {
  const workbench = useWorkbench()
  const [draft, setDraft] = useState('')
  const [showLatest, setShowLatest] = useState(false)
  const [referenceOpen, setReferenceOpen] = useState(false)
  const [selectedReferenceKey, setSelectedReferenceKey] = useState<string | null>(null)
  const [feedbackMessageId, setFeedbackMessageId] = useState<string | null>(null)
  const [toast, setToast] = useState<{ message: string; copiedId?: string } | null>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const chatScrollRef = useRef<HTMLDivElement>(null)
  const transcriptRef = useRef<HTMLDivElement>(null)
  const referenceToggleRef = useRef<HTMLButtonElement>(null)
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
    workbench.connection !== 'ready' || workbench.detailLoading || Boolean(workbench.detailError) || workbench.hasUnacceptedQuestion
  ))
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

  useLayoutEffect(() => {
    if (referenceOpen) {
      referenceHeadingRef.current?.focus({ preventScroll: true })
      return
    }
    const target = referenceRestoreFocusRef.current
    if (!target) return
    referenceRestoreFocusRef.current = null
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
      // On narrow screens the transcript has no layout while the reference panel is open.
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

  function openReferencePanel(trigger: HTMLElement, citation?: CitationReference) {
    referenceTriggerRef.current = trigger
    if (citation) setSelectedReferenceKey(citationKey(citation))
    if (referenceOpen) referenceHeadingRef.current?.focus({ preventScroll: true })
    setReferenceOpen(true)
  }

  function closeReferencePanel(trigger = referenceTriggerRef.current) {
    referenceRestoreFocusRef.current = trigger ?? referenceToggleRef.current
    setReferenceOpen(false)
  }

  function resetChatView() {
    stickToBottom.current = false
    lastScrollTop.current = 0
    setShowLatest(false)
    setDraft('')
    setReferenceOpen(false)
    setSelectedReferenceKey(null)
    referenceTriggerRef.current = null
    referenceRestoreFocusRef.current = null
    if (chatScrollRef.current) chatScrollRef.current.scrollTop = 0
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
      composerRef.current?.focus()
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
      if (event.key === 'Escape' && referenceOpen && !feedbackMessageId) {
        event.preventDefault()
        closeReferencePanel()
      }
    }}>
      <aside className="sidebar" aria-label="工作台导航">
        <div className="brand"><BrandMark /><span>Leader 智能体</span></div>
        <button className="new-conversation" type="button" onClick={startConversation}>
          <Plus size={28} aria-hidden="true" /> <span>新建对话</span>
        </button>
        <ConversationHistory
          conversations={workbench.conversations}
          legacyHistory={workbench.legacyHistory}
          activeId={workbench.activeId}
          activeKind={workbench.view}
          onOpen={openConversation}
        />
      </aside>

      <main className="workspace">
        <header className="topbar">
          <h1>对话</h1>
          <button
            className="reference-toggle"
            type="button"
            ref={referenceToggleRef}
            aria-controls="reference-panel"
            aria-expanded={referenceOpen}
            onClick={(event) => {
              if (referenceOpen) closeReferencePanel(event.currentTarget)
              else openReferencePanel(event.currentTarget)
            }}
          >
            <PanelRight size={20} aria-hidden="true" />
            资料栏
          </button>
        </header>

        <div className="workspace-body" data-reference-open={referenceOpen}>
          <div className="chat-view">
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
                    retryDisabled={isGenerating || workbench.connection !== 'ready'}
                  />
                )) : workbench.detailLoading || (workbench.view === 'server' && workbench.connection === 'connecting') ? (
                  <p className="view-label" role="status">正在加载对话…</p>
                ) : !workbench.detailError && (
                  <div className="empty-chat">
                    <span className="welcome-mark"><Bot aria-hidden="true" /></span>
                    <h2>开始新的对话</h2>
                    <p>可以问教务流程、试听核对和新人练习。</p>
                    <div className="example-questions">
                      {exampleQuestions.map(({ icon: Icon, question }) => (
                        <button key={question} type="button" className="example-question" onClick={() => {
                          setDraft(question)
                          composerRef.current?.focus()
                        }}>
                          <Icon size={20} aria-hidden="true" />
                          {question}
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
            ) : <form className="composer" onSubmit={submitQuestion}>
              <label className="sr-only" htmlFor="question">输入问题</label>
              <textarea
                ref={composerRef}
                id="question"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={typeQuestion}
                placeholder="输入你的问题，也可以补充当前情况"
                maxLength={6000}
                rows={1}
              />
              <button type="submit" className="send-button" disabled={sendDisabled}>
                <Send aria-hidden="true" size={28} />
                {isGenerating ? '生成中' : '发送'}
              </button>
            </form>}
          </div>
          <ReferencePanel
            open={referenceOpen}
            citations={conversationCitations}
            selectedCitation={selectedCitation}
            onSelect={(citation) => setSelectedReferenceKey(citationKey(citation))}
            onClose={closeReferencePanel}
            headingRef={referenceHeadingRef}
          />
        </div>
      </main>

      <div className={toast ? 'toast' : 'sr-only'} role="status">{toast?.message}</div>
      {feedbackMessageId && <FeedbackDialog onClose={() => setFeedbackMessageId(null)} onSubmit={submitFeedback} />}
    </div>
  )
}
