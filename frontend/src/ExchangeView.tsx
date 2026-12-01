import { BookmarkPlus, ChevronRight, FileText } from 'lucide-react'
import { ActionDraftBar } from './ActionDraftBar'
import { MissingInfoCard } from './MissingInfoCard'
import { RunTracePanel } from './RunTracePanel'
import { createActionDraft, createExperienceCandidate } from './actionDraft'
import type { ExperienceCandidate } from './actionDraft'
import type { DisplayAnswer, DisplayExchange } from './useWorkbench'
import { attachmentUrl, citationKey } from './workbenchApi'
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
  onDiscard: () => void
  onRemember?: () => void
  onOpenMemory: (id: string) => void
  retryDisabled: boolean
}

const followUpHeadings = {
  answered: '还需确认',
  attachment_read: '还需确认',
  conversation: '还需确认',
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
  onCandidate, onFill, onCopy, onOpenCitation, onFeedback, onRetry, onResend, onDiscard, onRemember, onOpenMemory, retryDisabled,
}: ExchangeViewProps) {
  const { answer, question, status, text, error, retryable, retrying, trace, runId, attachment, uploadingFile } = exchange
  const assistantMessageId = answer?.id
  const running = status === 'running'
  const candidate = answer && createExperienceCandidate(answer, question, conversationId, runId)
  const kind = answer?.kind
  const unresolved = kind === 'needs_more_info' || kind === 'insufficient' || kind === 'needs_verification'
    ? unresolvedStatuses[kind] : undefined
  const evidence = answer?.attachmentEvidence
  const fields = evidence?.fields
  const effective = evidence?.effectiveConditions
  const observations = [fields?.campus && `校区：${fields.campus}`,
    fields?.format && `形式：${fields.format === 'online' ? '线上' : '线下'}`,
    fields?.reviewStatus && `原件显示：${fields.reviewStatus}`].filter(Boolean)
  const corrections = [effective?.campus && effective.campus !== fields?.campus && `校区：${effective.campus}`,
    effective?.format && effective.format !== fields?.format && `形式：${effective.format === 'online' ? '线上' : '线下'}`].filter(Boolean)

  return (
    <article className="exchange" aria-label="一轮问答">
      <div className="grid min-w-0 justify-items-end gap-1">
        <div className="question-bubble" id={`message-${exchange.id}`} tabIndex={-1}>
          {question && <div>{question}</div>}
          {attachment && <a className="underline underline-offset-4" href={attachmentUrl(conversationId, attachment.attachmentId)}
            target="_blank" rel="noreferrer">{attachment.name}</a>}
          {!attachment && uploadingFile && <div role="status">{status === 'running' ? '正在上传 · ' : ''}{uploadingFile}</div>}
        </div>
        {onRemember && <button type="button" className="inline-flex min-h-8 items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-xs text-[var(--subtle)] hover:bg-[var(--wash)]"
          aria-haspopup="dialog" onClick={onRemember}><BookmarkPlus size={14} aria-hidden="true" />记住这点</button>}
      </div>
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
                {exchange.canDiscard && <button className="button-secondary" type="button" onClick={onDiscard}>
                  取消本次发送
                </button>}
              </div>
            ) : answer ? (
              answer.kind === 'conversation' ? (
                <div className="space-y-2">
                  {answer.steps.map((paragraph, index) => <p key={index} className="streaming-answer">{paragraph}</p>)}
                </div>
              ) : <>
                {unresolved && <span className="mb-1.5 inline-block rounded bg-[var(--wash)] px-1.5 py-0.5 text-xs font-semibold text-[var(--subtle)]">{unresolved}</span>}
                <h2>{answer.title}</h2>
                {answer.steps.length > 0 && (
                  <ol className="answer-steps">
                    {answer.steps.map((step, index) => <li key={index}>{step}</li>)}
                  </ol>
                )}
                {evidence && (
                  <details className="mt-3 rounded-lg bg-[var(--wash)] p-2.5 text-sm">
                    <summary>附件来源 · {evidence.name}</summary>
                    {observations.length > 0 && <p>{observations.join(' · ')}</p>}
                    {corrections.length > 0 && <p>本轮采用 {corrections.join(' · ')}</p>}
                    {answer.kind !== 'attachment_read' && evidence.excerpts.map(({ text, startLine }, index) =>
                      <p key={index}>{startLine ? `第 ${startLine} 行 · ` : ''}{text}</p>)}
                  </details>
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
                    <span className="citation-text">
                      <strong>{citation.title}</strong><span>{citation.section}</span>
                      {'visibility' in citation && citation.visibility && <span>{citation.visibility === 'personal' ? '个人资料' : '团队资料'}</span>}
                    </span>
                    <span className="citation-action">
                      <span className="citation-link-label">查看原文</span><ChevronRight size={17} aria-hidden="true" />
                    </span>
                  </button>
                ))}
              </div>
            )}
            {answer.usedMemories && answer.usedMemories.length > 0 && (
              <details className="rounded-lg border border-solid border-[var(--line)] bg-[var(--wash)] px-2.5 py-1.5 text-xs">
                <summary className="cursor-pointer">使用了我的记忆（{answer.usedMemories.length}）</summary>
                <ul className="my-1 grid list-none gap-1 p-0">
                  {answer.usedMemories.map((memory) => (
                    <li key={memory.id} className="flex flex-wrap items-baseline gap-2">
                      <button type="button" className="min-h-8 rounded-md border-0 bg-transparent px-1 text-left text-[var(--accent-strong)] underline [overflow-wrap:anywhere]"
                        onClick={() => onOpenMemory(memory.id)}>{memory.text}</button>
                      <span className="text-[var(--subtle)]">{memory.scope}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <ActionDraftBar
              key={assistantMessageId ?? exchange.id}
              copied={copied}
              onCopy={() => onCopy(answer)}
              copyLabel={answer.kind === 'conversation' ? '复制回答' : undefined}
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
