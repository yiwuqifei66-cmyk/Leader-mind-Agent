import { ArrowUpRight, CircleAlert, ListChecks, Quote } from 'lucide-react'
import { isSegmentedDisplayAnswer } from './dialoguePresentation'
import type { DisplayAnswer } from './useWorkbench'
import type { AnswerSegment, WebSource } from './workbenchApi'

function segmentBadgeLabel(segment: AnswerSegment): string {
  if (segment.sourceKind === 'internal_policy') {
    if (segment.verified === false) return '依据已失效 · 需重新核实'
    if (segment.audience === 'parent') return '家长回复 · 公司依据'
    if (segment.audience === 'student') return '学员回复 · 公司依据'
    return '内部依据 · 公司制度'
  }
  if (segment.sourceKind === 'web_reference') return '网络参考 · 非公司制度'
  if (segment.sourceKind === 'general_reference') return '通用参考 · 非公司制度'
  if (segment.sourceKind === 'verification') return '待核实说明'
  return '对话回复'
}

function segmentTone(segment: AnswerSegment): 'ok' | 'warn' | 'accent' {
  if (segment.sourceKind === 'internal_policy') return segment.verified === false ? 'warn' : 'ok'
  if (segment.sourceKind === 'web_reference') return 'accent'
  return 'warn'
}

function SegmentedBody({ segments, webSources }: { segments: AnswerSegment[]; webSources?: WebSource[] }) {
  const byWebId = new Map((webSources ?? []).filter(({ url }) => /^https?:\/\//iu.test(url) && URL.canParse(url)).map((w) => [w.id, w]))
  return (
    <div className="answer-segments">
      {segments.map((segment) => {
        const scopedWeb = (segment.webSourceIds ?? []).flatMap((id) => {
          const hit = byWebId.get(id)
          return hit ? [hit] : []
        })
        return (
          <section
            key={segment.id}
            className="answer-segment"
            data-source={segment.sourceKind}
            data-audience={segment.audience}
          >
            <span className="answer-segment-tag" data-tone={segmentTone(segment)}>
              {segmentBadgeLabel(segment)}
            </span>
            <p className="answer-paragraph">{segment.text}</p>
            {scopedWeb.length > 0 && (
              <ul className="answer-segment-links" aria-label="本段网络参考">
                {scopedWeb.map((source) => (
                  <li key={source.id}>
                    <a href={source.url} target="_blank" rel="noopener noreferrer">
                      <span>{source.title}</span><ArrowUpRight size={14} aria-hidden="true" />
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}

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
  if (isSegmentedDisplayAnswer(answer) && answer.segments?.length) {
    return <SegmentedBody segments={answer.segments} webSources={answer.webSources} />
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
