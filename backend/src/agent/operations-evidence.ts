import { has, near } from './terms.js'
import type { DisplayEvidence } from './evidence.js'
import type { SearchMatch } from './retrieval.js'

const sentenceSegmenter = new Intl.Segmenter('zh', { granularity: 'sentence' })

export function refundScreenshotEvidence(passages: SearchMatch[]): DisplayEvidence[] {
  const relevantSentences = passages.flatMap(({ title, section, text, referenceId }) => {
    const passage = [title, section, text].join('\n')
    if (!has(passage, '退款', '退费') || !passage.includes('截图')) return []
    return Array.from(sentenceSegmenter.segment(text), ({ segment }) => ({ referenceId, quote: segment.trim() }))
      .filter(({ quote }) => quote.length > 0 && quote.length <= 1_000)
  })
  const preciseTime = relevantSentences.find(({ quote }) =>
    ['时间范围', '时间区间'].some(term => near(quote, '截图', 12, term) || near(quote, term, 12, '截图')))
  const time = preciseTime ?? relevantSentences.find(({ quote }) =>
    ['看见', '看清', '显示', '标明', '核对'].some(term => near(quote, term, 6, '记录时间', '时间')))
  const sample = relevantSentences.find(({ quote }) =>
    has(quote, '合格截图样例', '审核过的截图样例', '确认过的截图样例', '审核过的样例', '确认过的样例'))

  const evidence: DisplayEvidence[] = []
  if (time) {
    const requirement = preciseTime ? '截图里的时间范围是否清楚、完整' : '截图能否看清记录时间'
    evidence.push({ ...time, displayText: '先核对' + requirement + '。' })
  }
  if (sample) {
    evidence.push({ ...sample, displayText: '看不清时，参照合格截图样例补交能看清时间和必填信息的截图。' })
  }
  return evidence
}

function withoutMarkdown(text: string): string {
  return text.replace(/[*_]|\x60/gu, '').trim()
}

export function invoiceMaterialsEvidence(passages: SearchMatch[], type: 'personal' | 'company'): DisplayEvidence[] {
  const invoice = type === 'personal' ? ['个人发票', '自然人发票'] : ['公司发票', '企业发票', '单位发票']
  for (const { text, referenceId } of passages) {
    for (const line of text.split('\n')) {
      if (!line.trimStart().startsWith('|')) continue
      const [label, materials] = line.trim().replace(/^\||\|$/gu, '').split(/(?<!\\)\|/u).map((cell) => cell.trim())
      if (!label || !invoice.includes(withoutMarkdown(label)) || !materials) continue

      const fields = materials.split(/<br\s*\/?>|(?=[①-⑳])/iu).flatMap((fragment) => {
        const quote = fragment.trim()
        const displayText = withoutMarkdown(quote)
          .replace(/^(?:[①-⑳]|\d+[.、)])\s*/u, '')
          .replace(/^([^:：]+)[:：]/u, (prefix, label) => label === '材料清单' ? '' : prefix)
          .trim()
        return displayText ? [{ referenceId, quote, displayText }] : []
      })
      if (fields.length) return fields
    }
  }
  return []
}
