import { ChevronRight, FileText } from 'lucide-react'
import { ActionDraftBar } from './ActionDraftBar'
import { MissingInfoCard } from './MissingInfoCard'
import { RunTracePanel } from './RunTracePanel'
import { createActionDraft, createExperienceCandidate } from './actionDraft'
import type { ExperienceCandidate } from './actionDraft'
import type { DisplayAnswer, DisplayExchange } from './useWorkbench'
import { citationKey } from './workbenchApi'
import type { CitationReference } from './workbenchApi'

interface ExchangeViewProps {
  exchange: DisplayExchange
  conversationId: string
  referencePanelId: string
  streamingText: string
  copied: boolean
  actionDraft?: string
  onDraftChange: (value: string) => void
  onCopyDraft: (value: string) => void
  onCandidate: (candidate: ExperienceCandidate) => void
  onFill?: (text: string) => void
  onCopy: (answer: DisplayAnswer) => void
  onOpenCitation: (citation: CitationReference, trigger: HTMLButtonElement) => void
  onFeedback: (assistantMessageId: string) => void
  onRetry: () => void
  onResend: () => void
  retryDisabled: boolean
}

const followUpHeadings = {
  answered: '还需确认',
  insufficient: '证据缺口与核实方向',
  needs_verification: '人工核实方向',
} as const

const unresolvedStatuses = {
  needs_more_info: '待补充',
  insufficient: '证据不足',
  needs_verification: '待人工核实',
} as const

export function ExchangeView({
  exchange, conversationId, referencePanelId, streamingText, copied, actionDraft, onDraftChange, onCopyDraft,
  onCandidate, onFill, onCopy, onOpenCitation, onFeedback, onRetry, onResend, retryDisabled,
}: ExchangeViewProps) {
  const { answer, question, status, text, error, retryable, retrying, trace, runId } = exchange
  const assistantMessageId = answer?.id
  const running = status === 'running'
  const candidate = answer && createExperienceCandidate(answer, question, conversationId, runId)
  const unresolved = answer?.kind && answer.kind !== 'answered' ? unresolvedStatuses[answer.kind] : undefined

  return (
    <article className="exchange" aria-label="一轮问答">
      <p className="question-bubble">{question}</p>
      <div className="answer-stack">
        <div>
          <RunTracePanel key={runId ?? exchange.id} steps={trace} running={running} showFallback={Boolean(streamingText)} />
          <section className="answer-content" aria-busy={running}>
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
                {unresolved && <span className="mb-1.5 inline-block rounded bg-[var(--wash)] px-1.5 py-0.5 text-xs font-semibold text-[var(--subtle)]">{unresolved}</span>}
                <h2>{answer.title}</h2>
                {answer.steps.length > 0 && (
                  <ol className="answer-steps">
                    {answer.steps.map((step, index) => <li key={index}>{step}</li>)}
                  </ol>
                )}
                {answer.kind === 'needs_more_info' ? (
                  <MissingInfoCard followUp={answer.followUp} clarifications={answer.clarifications} onFill={onFill} />
                ) : answer.followUp && (
                  <div className="answer-followup">
                    <h3>{followUpHeadings[answer.kind ?? 'answered']}</h3>
                    <p>{answer.followUp}</p>
                  </div>
                )}
              </>
            ) : running ? (
              streamingText ? <p className="streaming-answer">{streamingText}</p>
                : !trace?.length && <p className="generating"><span className="generating-dot" aria-hidden="true" /> 正在整理回答…</p>
            ) : text ? <p className="streaming-answer">{text}</p> : <p>回答暂不可用。</p>}
          </section>
        </div>
        {status === 'completed' && answer && (
          <>
            {answer.citations.length > 0 && (
              <div className="answer-sources">
                {answer.citations.map((citation) => (
                  <button key={citationKey(citation)} className="citation-row" type="button" aria-controls={referencePanelId}
                    onClick={(event) => onOpenCitation(citation, event.currentTarget)}>
                    <span className="citation-icon"><FileText size={14} aria-hidden="true" /></span>
                    <span className="citation-text"><strong>{citation.title}</strong><span>{citation.section}</span></span>
                    <span className="citation-action">
                      <span className="citation-link-label">查看原文</span><ChevronRight size={17} aria-hidden="true" />
                    </span>
                  </button>
                ))}
              </div>
            )}
            <ActionDraftBar
              key={assistantMessageId ?? exchange.id}
              copied={copied}
              onCopy={() => onCopy(answer)}
              onFeedback={assistantMessageId ? () => onFeedback(assistantMessageId) : undefined}
              draft={answer.kind === 'answered' ? actionDraft ?? createActionDraft(answer) : undefined}
              onDraftChange={onDraftChange}
              onCopyDraft={onCopyDraft}
              onCandidate={candidate ? () => onCandidate(candidate) : undefined}
            />
          </>
        )}
      </div>
    </article>
  )
}
