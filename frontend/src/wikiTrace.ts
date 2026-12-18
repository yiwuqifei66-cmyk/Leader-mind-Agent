export interface TraceSource {
  id: string
  title: string
  version: string
  text: string
  ranges: { start: number; end: number; quote: string; sourceIndex: number; passageId: string }[]
}

export type Trace = {
  status: 'verified' | 'missing' | 'changed' | 'ambiguous'
  sources: TraceSource[]
}

function valid(source: TraceSource, range: TraceSource['ranges'][number]) {
  return Number.isInteger(range.start) && Number.isInteger(range.end) &&
    range.start >= 0 && range.end <= source.text.length && range.start < range.end &&
    range.quote.trim().length > 0 && source.text.slice(range.start, range.end) === range.quote
}

export function traceProblem(trace?: Trace, sourceCount?: number) {
  if (trace?.status === 'changed') return '原文已经更新，需重新核查。'
  if (trace?.status === 'ambiguous') return '原文有多处匹配，需重新定位。'
  if (trace?.status !== 'verified' || !trace.sources.length || !trace.sources.every(source =>
    source.ranges.length && source.ranges.every(range => valid(source, range)))) return '完整原文或引用位置缺失。'
  if (sourceCount !== undefined) {
    const indices = new Set(trace.sources.flatMap(source => source.ranges.map(range => range.sourceIndex)))
    if (indices.size !== sourceCount || [...indices].some(i => !Number.isInteger(i) || i < 0 || i >= sourceCount)) {
      return '部分引用缺少完整原文。'
    }
  }
  return ''
}

export function highlights(source: TraceSource, search: string) {
  const term = search.trim()
  if (term) {
    const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
    return Array.from(source.text.matchAll(pattern), match => ({ start: match.index!, end: match.index! + match[0].length }))
  }
  // Merge overlapping citations without duplicating any part of the document.
  const spans: { start: number; end: number }[] = []
  for (const { start, end } of source.ranges.filter(range => valid(source, range)).sort((a, b) => a.start - b.start)) {
    const last = spans.at(-1)
    if (last && start < last.end) last.end = Math.max(last.end, end)
    else spans.push({ start, end })
  }
  return spans
}