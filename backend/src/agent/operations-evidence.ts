import type { DisplayEvidence } from './evidence.js'
import type { SearchMatch } from './retrieval.js'

const sentenceSegmenter = new Intl.Segmenter('zh', { granularity: 'sentence' })

export function refundScreenshotEvidence(passages: SearchMatch[]): DisplayEvidence[] {
  const relevantSentences = passages.flatMap(({ title, section, text, referenceId }) => {
    const passage = [title, section, text].join('\n')
    if (!/退款|退费/u.test(passage) || !/截图/u.test(passage)) return []
    return Array.from(sentenceSegmenter.segment(text), ({ segment }) => ({ referenceId, quote: segment.trim() }))
      .filter(({ quote }) => quote.length > 0 && quote.length <= 1_000)
  })
  const preciseTime = relevantSentences.find(({ quote }) => /截图.{0,12}时间(?:范围|区间)|时间(?:范围|区间).{0,12}截图/u.test(quote))
  const time = preciseTime ?? relevantSentences.find(({ quote }) => /(?:看见|看清|显示|标明|核对).{0,6}(?:记录)?时间/u.test(quote))
  const sample = relevantSentences.find(({ quote }) => /合格截图样例|(?:审核|确认)过的(?:截图)?样例/u.test(quote))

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
  const invoice = type === 'personal' ? /^(?:个人|自然人)发票$/u : /^(?:公司|企业|单位)发票$/u
  for (const { text, referenceId } of passages) {
    for (const line of text.split('\n')) {
      if (!line.trimStart().startsWith('|')) continue
      const [label, materials] = line.trim().replace(/^\||\|$/gu, '').split(/(?<!\\)\|/u).map((cell) => cell.trim())
      if (!label || !invoice.test(withoutMarkdown(label)) || !materials) continue

      const fields = materials.split(/<br\s*\/?>|(?=[①-⑳])/iu).flatMap((fragment) => {
        const quote = fragment.trim()
        const displayText = withoutMarkdown(quote)
          .replace(/^(?:[①-⑳]|\d+[.、)])\s*/u, '')
          .replace(/^材料清单[：:]\s*/u, '')
          .trim()
        return displayText ? [{ referenceId, quote, displayText }] : []
      })
      if (fields.length) return fields
    }
  }
  return []
}
