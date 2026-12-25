import { BookmarkPlus, Check, CircleAlert, Copy } from 'lucide-react'
import { useId } from 'react'

interface AnswerActionsProps {
  copied: boolean
  onCopy?: () => void
  copyLabel?: string
  onFeedback?: () => void
  showCandidate: boolean
  onCandidate?: () => void
}

export function AnswerActions({ copied, onCopy, copyLabel = '复制清单', onFeedback, showCandidate, onCandidate }: AnswerActionsProps) {
  const evidenceHintId = useId()
  const candidateUnavailable = showCandidate && !onCandidate
  const CopyIcon = copied ? Check : Copy

  return (
    <>
      <div className="answer-actions" role="group" aria-label="回答操作">
        {onCopy && (
          <button className="button-secondary" type="button" data-copied={copied} onClick={onCopy}>
            <CopyIcon size={16} aria-hidden="true" />{copied ? '已复制' : copyLabel}
          </button>
        )}
        {showCandidate && (
          <button className="button-secondary" type="button" onClick={onCandidate} disabled={candidateUnavailable}
            aria-describedby={candidateUnavailable ? evidenceHintId : undefined}>
            <BookmarkPlus size={16} aria-hidden="true" />沉淀为候选经验
          </button>
        )}
        {onFeedback && (
          <button className="button-secondary" type="button" onClick={onFeedback} aria-haspopup="dialog">
            <CircleAlert size={16} aria-hidden="true" />反馈有误
          </button>
        )}
      </div>
      {candidateUnavailable && <p id={evidenceHintId} className="m-0 text-xs text-[var(--subtle)]">候选经验需要可回查的原文引用。</p>}
    </>
  )
}
