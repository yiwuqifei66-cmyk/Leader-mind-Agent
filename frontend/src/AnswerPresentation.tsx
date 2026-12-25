import { CircleAlert, ListChecks, Quote } from 'lucide-react'
import type { DisplayAnswer } from './useWorkbench'

// Only the named rows emitted by trialChecklistFields have a field/value contract.
const bookingLabels = new Set(['校区', '形式', '可用时段', '场次', '已约名额'])

function bookingRows(text: string) {
  const rows = []
  const seen = new Set<string>()
  for (const line of text.trim().split(/\r?\n/u)) {
    const separator = line.indexOf('：')
    const label = line.slice(0, separator).trim()
    if (separator < 1 || !bookingLabels.has(label) || seen.has(label)) return
    seen.add(label)
    const value = line.slice(separator + 1).trim()
    const warning = label === '场次' && value === '未确认，先不要约'
    rows.push({ label, value, warning })
  }
  return rows
}

export function answerPresentation(answer: DisplayAnswer, steps: string[]) {
  const { deliverable, kind, conversationMode } = answer
  if (deliverable?.kind === 'checklist') {
    const rows = bookingRows(deliverable.text)
    return rows ? { layout: 'checklist', rows } as const : { layout: 'paragraph' } as const
  }
  if (deliverable?.kind === 'parent_message' || conversationMode === 'draft') {
    return { layout: 'highlight', label: kind === 'answered' ? '家长话术' : '参考文案', icon: Quote } as const
  }
  if (kind === 'insufficient' && deliverable?.kind === 'steps' && !answer.citations.length
    && Boolean(answer.webSources?.length || answer.notices?.length)) {
    return { layout: 'highlight', label: '参考内容', icon: ListChecks } as const
  }
  if (kind === 'needs_verification' || kind === 'insufficient') {
    return { layout: 'highlight', label: '核实提醒', icon: CircleAlert } as const
  }
  if (kind === 'answered' && steps.length > 1) {
    return { layout: 'highlight', label: '建议步骤', icon: ListChecks } as const
  }
  if (kind === 'conversation' && steps.length === 1 && Array.from(steps[0] ?? '').length <= 80) {
    return { layout: 'compact' } as const
  }
  return { layout: 'paragraph' } as const
}

type Presentation = ReturnType<typeof answerPresentation>

function BookingChecklist({ rows, text }: {
  rows: Extract<Presentation, { layout: 'checklist' }>['rows']
  text: string
}) {
  return (
    <>
      <dl className="booking-fields">
        {rows.map(({ label, value, warning }) => (
          <div key={label} data-warning={warning}>
            <dt>{label}</dt>
            <dd>
              {warning && <CircleAlert size={16} aria-hidden="true" />}
              {value || <span>待填写</span>}
            </dd>
          </div>
        ))}
      </dl>
      <details className="booking-original">
        <summary>查看纯文本清单</summary>
        <p>{text}</p>
      </details>
    </>
  )
}

export function AnswerBody({ answer, steps, presentation }: {
  answer: DisplayAnswer
  steps: string[]
  presentation: Presentation
}) {
  const { deliverable, kind } = answer
  if (presentation.layout === 'checklist' && deliverable) {
    return <BookingChecklist rows={presentation.rows} text={deliverable.text} />
  }
  const plainText = deliverable && (deliverable.kind !== 'steps' || steps.join('\n') !== deliverable.text)
  const numbered = !plainText && kind !== 'conversation' && steps.length > 1
  const paragraphs = plainText ? [deliverable.text] : steps
  if (!paragraphs.length) return null
  const body = numbered ? (
    <ol className="answer-steps" role="list">
      {steps.map((step, index) => (
        <li key={index}><span className="answer-step-number" aria-hidden="true">{index + 1}</span><span className="whitespace-pre-wrap">{step}</span></li>
      ))}
    </ol>
  ) : paragraphs.map((paragraph, index) => <p className="answer-paragraph" key={index}>{paragraph}</p>)

  if (presentation.layout !== 'highlight') return body
  const Icon = presentation.icon
  return <section className="answer-highlight">
    <h3><Icon size={16} aria-hidden="true" />{presentation.label}</h3>
    {body}
  </section>
}
