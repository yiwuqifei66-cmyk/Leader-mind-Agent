import { ArrowUpRight, BookmarkPlus, ChevronRight, CircleAlert, Download, FileText, Globe } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { AnswerActions } from './AnswerActions'
import { AnswerBody, answerPresentation } from './AnswerPresentation'
import { AnswerLoading, AnswerLoadingClock } from './AnswerLoading'
import { BrandMark } from './BrandMark'
import { MissingInfoCard } from './MissingInfoCard'
import { hasAnswerContext } from './ReferenceDrawer'
import { RunTracePanel } from './RunTracePanel'
import { createExperienceCandidate } from './actionDraft'
import type { ExperienceCandidate } from './actionDraft'
import { externalReplySegments, formatReplyForCopy, isMixedInternalAndExternalReply, isMixedSourceAnswer, isSegmentedDisplayAnswer, replySections } from './dialoguePresentation'
import { useStreamingText } from './useStreamingText'
import type { DisplayAnswer, DisplayExchange } from './useWorkbench'
import { usePersonalTask } from './usePersonalResource'
import { attachmentUrl, citationKey, downloadKnowledgeFile, formatFileSize, knowledgeTopicLabels, traceLabels } from './workbenchApi'
import type { CitationReference } from './workbenchApi'

interface ExchangeViewProps {
  exchange: DisplayExchange
  conversationId: string
  referencePanelId: string
  onResumeStream?: () => void
  copied: boolean
  onCandidate?: (candidate: ExperienceCandidate) => void
  onFill?: (text: string) => void
  onCopy: (answer: DisplayAnswer) => void
  onOpenCitation: (citation: CitationReference, trigger: HTMLButtonElement) => void
  onOpenContext?: (trigger: HTMLElement) => void
  onFeedback: (assistantMessageId: string) => void
  onRetry: () => void
  onResend: () => void
  onDiscard: () => void
  onRemember?: () => void
  onOpenMemory: (id: string) => void
  retryDisabled: boolean
}

const followUpHeadings = {
  answered: '待确认',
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

const emptyStreamSnapshot = () => undefined
const subscribeToEmptyStream = () => () => {}

export function ExchangeView({
  exchange, conversationId, referencePanelId, onResumeStream, copied,
  onCandidate, onFill, onCopy, onOpenCitation, onOpenContext, onFeedback, onRetry, onResend, onDiscard, onRemember, onOpenMemory, retryDisabled,
}: ExchangeViewProps) {
  const { answer, question, status, text, error, retryable, retrying, trace, runId, attachment, uploadingFile } = exchange
  const { replyStream } = exchange
  const download = usePersonalTask()
  const getSnapshot = replyStream?.getSnapshot ?? emptyStreamSnapshot
  const snapshot = useSyncExternalStore(replyStream?.subscribe ?? subscribeToEmptyStream, getSnapshot, getSnapshot)
  const running = status === 'running'
  const failed = status === 'failed'
  const interrupted = Boolean(onResumeStream)
  const active = running && !interrupted
  const structuredAnswer = answer?.kind === 'conversation' ? undefined : answer
  const sections = answer ? replySections(answer) : undefined
  const deliverable = structuredAnswer?.deliverable
  const steps = sections?.steps ?? []
  const heading = structuredAnswer?.conclusion ?? structuredAnswer?.title
  const singleBody = deliverable?.text ?? (steps.length === 1 ? steps[0] : undefined)
  const showHeading = heading && heading.trim() !== singleBody?.trim()
  const webSources = answer?.webSources?.filter(({ url }) => /^https?:\/\//iu.test(url) && URL.canParse(url)) ?? []
  const webOnly = answer?.kind === 'insufficient' && webSources.length > 0 && answer.citations.length === 0
  const draftOnly = answer?.kind === 'insufficient' && answer.deliverable?.kind === 'parent_message' && !answer.citations.length
  const generalOnly = answer?.kind === 'insufficient' && !webOnly && !draftOnly
    && answer.citations.length === 0 && Boolean(answer.deliverable) && Boolean(answer.notices?.length)
  const partialInternal = Boolean(structuredAnswer && structuredAnswer.kind === 'answered' && isMixedSourceAnswer(structuredAnswer))
  const mixedAudienceCopy = Boolean(answer && isMixedInternalAndExternalReply(answer))
  const studentOnlyCopy = Boolean(answer && externalReplySegments(answer).length > 0
    && externalReplySegments(answer).every((seg) => seg.audience === 'student'))
  const copyTextAvailable = Boolean(answer && formatReplyForCopy(answer).trim())
  const copyLabel = mixedAudienceCopy ? (studentOnlyCopy ? '复制学员回复' : '复制家长回复')
    : deliverable?.kind === 'parent_message' ? '复制文案'
    : (webOnly || generalOnly) ? '复制参考'
    : answer?.kind === 'conversation' ? '复制回答' : undefined
  const card = running || failed || Boolean(answer)
  const liveCompletion = status === 'completed' && Boolean(exchange.isLiveCompletion)
  const finalBody = answer?.kind === 'conversation' ? answer.steps
    : [showHeading ? heading : undefined, ...(deliverable ? [deliverable.text] : steps), answer?.followUp]
  const bodyText = running ? snapshot?.text ?? text ?? ''
    : text || (liveCompletion ? finalBody.filter(Boolean).join('\n\n') : '')
  const { visibleText, isStreaming, skipToEnd } = useStreamingText(
    bodyText, snapshot?.restoredLength ?? 0, running || liveCompletion, runId ?? exchange.id,
  )
  const finishing = liveCompletion && isStreaming
  const completedAnswer = status === 'completed' && !finishing ? answer : undefined
  const presentation = completedAnswer && answerPresentation(completedAnswer, steps)
  const latestPhase = trace?.at(-1)?.phase
  const waiting = (running || finishing) && !failed && !visibleText
  const streaming = (running || finishing) && !failed && Boolean(visibleText)
  const assistantMessageId = answer?.id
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

  let progress = '正在准备回答'
  if (running && latestPhase === 'verifying_citations') progress = `正在${traceLabels[latestPhase]}`
  else if (snapshot?.text || text || finishing) progress = '正在生成回答'
  else if (latestPhase) progress = `正在${traceLabels[latestPhase]}`
  else if (!runId) progress = uploadingFile && !attachment ? '正在上传附件' : '正在发送问题'

  return (
    <article className="exchange" aria-label="一轮问答">
      <div className="grid min-w-0 justify-items-end gap-1">
        <div className="question-bubble" id={`message-${exchange.id}`} tabIndex={-1}>
          {question && <div>{question}</div>}
          {attachment && <a className="underline underline-offset-4" href={attachmentUrl(conversationId, attachment.attachmentId)}
            target="_blank" rel="noreferrer">{attachment.name}</a>}
          {!attachment && uploadingFile && <div>{uploadingFile}</div>}
        </div>
        {onRemember && <button type="button" className="inline-flex min-h-8 items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-xs text-[var(--subtle)] hover:bg-[var(--wash)]"
          aria-haspopup="dialog" onClick={onRemember}><BookmarkPlus size={14} aria-hidden="true" />记住这点</button>}
      </div>
      <div className="answer-stack">
        <div className={card ? 'answer-shell answer-card' : 'answer-shell'} data-layout={presentation?.layout}>
          {card && (
            <header className="answer-card-header">
              <div className="answer-card-top">
                <div className="answer-identity">
                  {streaming || presentation?.layout === 'compact' ? (
                    <img
                      className="answer-identity-mascot"
                      src="/leader-assistant.png"
                      alt=""
                      width={24}
                      height={24}
                      decoding="async"
                    />
                  ) : (
                    <BrandMark />
                  )}
                  <span>教务智能体</span>
                </div>
                {waiting ? (
                  <AnswerLoadingClock key={exchange.id} paused={interrupted} />
                ) : (active || finishing) && streaming ? (
                  <p className="answer-progress" role="status">
                    <span className="answer-progress-dots" aria-hidden="true"><span /><span /><span /></span>
                    {progress}
                  </p>
                ) : null}
                {structuredAnswer && !failed && !finishing && (
                  unresolved ? (
                    <span
                      className="answer-card-status"
                      data-tone={webOnly ? 'accent' : kind === 'insufficient' && !draftOnly && !generalOnly ? 'risk' : 'warn'}
                    >
                      <span className="ui-dot" aria-hidden="true" />
                      {draftOnly ? '沟通参考' : webOnly ? '仅网络参考' : generalOnly ? '通用参考' : unresolved}
                    </span>
                  ) : partialInternal ? (
                    <span className="answer-card-status" data-tone="warn">
                      <span className="ui-dot" aria-hidden="true" />
                      部分有内部依据
                    </span>
                  ) : structuredAnswer.citations.length > 0 ? (
                    <span className="answer-card-status" data-tone="ok">
                      <span className="ui-dot" aria-hidden="true" />
                      有据可答
                    </span>
                  ) : null
                )}
              </div>
              {showHeading && !failed && !finishing && (
                <h2>{heading}</h2>
              )}
              {presentation && presentation.layout !== 'compact' && (
                <img className="answer-decoration" src="/leader-assistant.png" width={76} height={76} alt="" />
              )}
            </header>
          )}
          {interrupted && (
            <div className="answer-interruption">
              <p role="status">回答连接已中断。</p>
              <button type="button" className="button-secondary" onClick={onResumeStream}>重新连接回答</button>
            </div>
          )}
          <section className="answer-content" aria-busy={active || finishing}>
            {isStreaming && !failed && Boolean(visibleText) && <div className="answer-playback-actions">
              <button type="button" className="answer-skip" onClick={skipToEnd}>立即显示全部</button>
            </div>}
            {failed ? (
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
            ) : running || finishing ? (
              visibleText ? <p className="streaming-answer">{visibleText}</p>
                : <AnswerLoading
                    trace={trace}
                    runId={runId}
                    uploadingFile={uploadingFile}
                    hasAttachment={Boolean(attachment)}
                    hasBodyText={Boolean(bodyText)}
                    interrupted={interrupted}
                  />
            ) : answer && presentation ? (
              <>
                <AnswerBody answer={answer} steps={steps} presentation={presentation} />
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
                    <CircleAlert size={17} aria-hidden="true" />
                    <div>
                      <h3>{webOnly ? '参考说明与待确认' : followUpHeadings[answer.kind ?? 'answered']}</h3>
                      <p>{answer.followUp}</p>
                    </div>
                  </div>
                )}
              </>
            ) : text ? <p className="streaming-answer">{text}</p> : <p>回答暂不可用。</p>}
          </section>
          {(Boolean(trace?.length) || completedAnswer) && (
            <footer className="answer-footer">
              {completedAnswer && sections && sections.notices.length > 0 && (
                <section aria-label="资料说明" className="space-y-1 break-words text-xs text-[var(--subtle)]">
                  {sections.notices.map((notice) => <p key={notice} className="m-0">{notice}</p>)}
                </section>
              )}
              {completedAnswer?.files?.length ? (
                <ul aria-label="可下载文件" className="m-0 grid list-none gap-2 p-0">
                  {completedAnswer.files.map((file) => (
                    <li key={file.documentId} className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-solid border-[var(--line)] p-2">
                      <FileText size={16} aria-hidden="true" />
                      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        <strong className="text-sm">{file.fileName}</strong>
                        <p className="m-0 text-xs text-[var(--subtle)]">
                          {file.fileName.split('.').at(-1)?.toUpperCase()} · {formatFileSize(file.size)}
                          {file.status !== 'reviewed' && <span className="ui-tag ui-tag-warn ml-2">待核参考</span>}
                        </p>
                      </div>
                      <button type="button" className="button-secondary personal-action" disabled={download.pending}
                        aria-label={`下载 ${file.fileName}`}
                        onClick={() => void download.run(() => downloadKnowledgeFile(file.documentId, { fallbackName: file.fileName }))}>
                        <Download size={15} aria-hidden="true" />下载
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              {download.error && <p role="alert" className="m-0 text-sm text-[var(--warning)]">{download.error}</p>}
              {completedAnswer && onOpenContext && hasAnswerContext(exchange) && (
                <button type="button" className="answer-context-link" aria-controls={referencePanelId}
                  onClick={(event) => onOpenContext(event.currentTarget)}>
                  <FileText size={15} aria-hidden="true" />
                  {completedAnswer.citations.length ? `本轮依据 · ${completedAnswer.citations.length} 条` : '本轮信息'}
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              )}
              {completedAnswer && completedAnswer.citations.length > 0 && (
                <div className="answer-sources">
                  {completedAnswer.citations.map((citation) => {
                    const hasCanonical = 'canonicalDocumentId' in citation && Boolean(citation.canonicalDocumentId)
                    const displayTitle = hasCanonical && 'canonicalTitle' in citation && citation.canonicalTitle
                      ? citation.canonicalTitle : citation.title
                    const displaySection = hasCanonical && 'canonicalSection' in citation && citation.canonicalSection
                      ? citation.canonicalSection : citation.section
                    const topicLabel = 'canonicalTopic' in citation && citation.canonicalTopic
                      ? knowledgeTopicLabels[citation.canonicalTopic] : undefined
                    const downloadId = hasCanonical && 'canonicalDownloadable' in citation && citation.canonicalDownloadable
                      ? citation.canonicalDocumentId
                      : ('documentId' in citation && 'downloadable' in citation && citation.downloadable ? citation.documentId : undefined)
                    const downloadName = hasCanonical && 'canonicalDownloadable' in citation && citation.canonicalDownloadable
                      ? (citation.canonicalFileName ?? `${displayTitle}.md`)
                      : ('fileName' in citation ? citation.fileName ?? `${displayTitle}.md` : `${displayTitle}.md`)
                    return (
                      <div key={citationKey(citation)} className="flex min-w-0 max-w-full items-stretch gap-1">
                        <button className="citation-row min-w-0 flex-1" type="button" aria-controls={referencePanelId}
                          onClick={(event) => onOpenCitation(citation, event.currentTarget)}>
                          <span className="citation-icon"><FileText size={14} aria-hidden="true" /></span>
                          <span className="citation-text">
                            <strong>{displayTitle}</strong><span>{displaySection}</span>
                            {topicLabel ? <span>{topicLabel}</span>
                              : 'visibility' in citation && citation.visibility && <span>{citation.visibility === 'personal' ? '个人资料' : '团队资料'}</span>}
                          </span>
                          <span className="citation-action">
                            <span className="citation-link-label">查看原文</span><ChevronRight size={17} aria-hidden="true" />
                          </span>
                        </button>
                        {downloadId && (
                          <button type="button" className="button-secondary personal-action shrink-0" disabled={download.pending}
                            title="下载当前生效资料" aria-label={`下载 ${downloadName}`}
                            onClick={() => void download.run(() => downloadKnowledgeFile(downloadId, { fallbackName: downloadName }))}>
                            <Download size={15} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
              {completedAnswer && webSources.length > 0 && !(isSegmentedDisplayAnswer(completedAnswer)
                && webSources.every((ws) => completedAnswer.segments?.some((seg) => seg.webSourceIds?.includes(ws.id)))) && (
                <section className="web-sources" aria-label="网络参考来源">
                  <h3><Globe size={15} aria-hidden="true" />网络参考来源</h3>
                  {completedAnswer.kind === 'conversation' && <p>外部资料仅供参考，正式办理与报价以公司现行制度为准。</p>}
                  <ul>
                    {webSources.map(({ id, url, title, siteName, snippet }) => (
                      <li key={id}>
                        <a href={url} target="_blank" rel="noopener noreferrer">
                          <span>{title}</span><ArrowUpRight size={15} aria-hidden="true" />
                        </a>
                        <p>{siteName || new URL(url).hostname}{snippet && ` · ${snippet}`}</p>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {trace && trace.length > 0 && <RunTracePanel key={runId ?? exchange.id} steps={trace} />}
              {completedAnswer?.usedMemories && completedAnswer.usedMemories.length > 0 && (
                <details className="rounded-lg border border-solid border-[var(--line)] bg-[var(--wash)] px-2.5 py-1.5 text-xs">
                  <summary className="cursor-pointer">使用了我的记忆（{completedAnswer.usedMemories.length}）</summary>
                  <ul className="my-1 grid list-none gap-1 p-0">
                    {completedAnswer.usedMemories.map((memory) => (
                      <li key={memory.id} className="flex flex-wrap items-baseline gap-2">
                        <button type="button" className="min-h-8 rounded-md border-0 bg-transparent px-1 text-left text-[var(--accent-strong)] underline [overflow-wrap:anywhere]"
                          onClick={() => onOpenMemory(memory.id)}>{memory.text}</button>
                        <span className="text-[var(--subtle)]">{memory.scope}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {completedAnswer && <AnswerActions
                key={assistantMessageId ?? exchange.id}
                copied={copied}
                onCopy={copyTextAvailable ? () => onCopy(completedAnswer) : undefined}
                copyLabel={copyLabel}
                onFeedback={assistantMessageId ? () => onFeedback(assistantMessageId) : undefined}
                showCandidate={completedAnswer.kind === 'answered' && !partialInternal}
                onCandidate={candidate && onCandidate ? () => onCandidate(candidate) : undefined}
              />}
            </footer>
          )}
        </div>
      </div>
    </article>
  )
}
