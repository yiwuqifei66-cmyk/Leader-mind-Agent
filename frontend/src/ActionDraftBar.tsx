import { BookmarkPlus, Check, CircleAlert, Copy, FilePenLine } from 'lucide-react'
import { useId, useState } from 'react'

interface ActionDraftBarProps {
  copied: boolean
  onCopy: () => void
  copyLabel?: string
  onFeedback?: () => void
  draft?: string
  onDraftChange?: (value: string) => void
  onCopyDraft: (value: string) => void
  onCandidate?: () => void
}

export function ActionDraftBar({ copied, onCopy, copyLabel = '复制清单', onFeedback, draft, onDraftChange, onCopyDraft, onCandidate }: ActionDraftBarProps) {
  const [open, setOpen] = useState(false)
  const draftId = useId()
  const evidenceHintId = useId()
  const candidateUnavailable = draft !== undefined && !onCandidate
  const CopyIcon = copied ? Check : Copy

  return (
    <>
      <div className="answer-actions" role="group" aria-label="回答操作">
        <button className="button-secondary" type="button" data-copied={copied} onClick={onCopy}>
          <CopyIcon size={16} aria-hidden="true" />{copied ? '已复制' : copyLabel}
        </button>
        {draft !== undefined && (
          <>
            <button className="button-secondary" type="button" onClick={() => setOpen(!open)}
              aria-expanded={open} aria-controls={open ? draftId : undefined}>
              <FilePenLine size={16} aria-hidden="true" />生成行动草稿
            </button>
            <button className="button-secondary" type="button" onClick={onCandidate} disabled={candidateUnavailable}
              aria-describedby={candidateUnavailable ? evidenceHintId : undefined}>
              <BookmarkPlus size={16} aria-hidden="true" />沉淀为候选经验
            </button>
          </>
        )}
        {onFeedback && (
          <button className="button-secondary" type="button" onClick={onFeedback} aria-haspopup="dialog">
            <CircleAlert size={16} aria-hidden="true" />反馈有误
          </button>
        )}
      </div>
      {candidateUnavailable && <p id={evidenceHintId} className="m-0 text-xs text-[var(--subtle)]">候选经验需要可回查的原文引用。</p>}
      {open && draft !== undefined && (
        <section id={draftId} className="overflow-hidden rounded-xl border border-solid border-[var(--line)] bg-[var(--wash)]">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
            <label htmlFor={`${draftId}-editor`} className="text-sm font-semibold">行动草稿 <span className="ml-1 text-xs font-normal text-[var(--subtle)]">Markdown</span></label>
            <button type="button" className="min-h-9 rounded-lg border border-solid border-[var(--line-strong)] bg-[var(--paper)] px-2.5 text-xs" onClick={() => onCopyDraft(draft)}>复制草稿</button>
          </div>
          <textarea id={`${draftId}-editor`} rows={7} value={draft} onChange={(event) => onDraftChange?.(event.target.value)}
            spellCheck={false} className="block w-full resize-y border-0 border-t border-solid border-[var(--line)] bg-[var(--paper)] px-3 py-2 font-mono text-sm leading-relaxed focus-visible:outline-offset-[-3px]" />
        </section>
      )}
    </>
  )
}
