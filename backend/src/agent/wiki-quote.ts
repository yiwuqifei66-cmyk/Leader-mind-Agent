import type { AgentResult } from '../contracts.js'
import type { WikiContext } from '../wiki-query.js'
import type { AgentContext } from './context.js'
import { fitsKnownScope } from './evidence.js'
import { isReviewedSharedPolicy } from './wiki-scene.js'

// A reviewed side-by-side price table can answer a simple quote without model arithmetic.
export function courseQuote(context: AgentContext, wiki?: WikiContext): AgentResult | undefined {
  const q = context.topicQuestion
  if (!wiki?.guides.some(g => g.id === 'edu-review-pricing' && g.kind === 'policy')
    || !context.format || !/多少钱|价格|原价|优惠|学费|报价/u.test(q)
    || /分期|特批|连报|退|转课|减免|叠加|延期|例外|活动|过期|能否|能不能|还可以|还能|话术|回复|家长|怎么说|[0-9]/u.test(q)
    || (/线上/u.test(q) && /线下/u.test(q))) return
  const source = wiki.passages.find(hit => hit.documentId === 'team-edu-v1-course-pricing'
    && isReviewedSharedPolicy(hit) && fitsKnownScope(context, hit) && hit.text.includes('优惠有效规则'))
  if (!source) return
  const rows = source.text.split('\n').filter(line => line.trim().startsWith('|'))
    .map(line => line.trim().slice(1, -1).split('|').map(cell => cell.replaceAll('*', '').trim()))
  const header = rows[0]
  const label = context.format === 'online' ? '线上课程' : '线下课程'
  const index = header?.indexOf(label) ?? -1
  if (index < 1 || header?.length !== 3 || new Set(header).size !== 3 || !header.includes('线上课程')
    || !header.includes('线下课程') || rows.some(row => row.length !== 3)) return
  const field = (name: string) => {
    const match = rows.filter(row => row[0] === name)
    return match.length === 1 ? match[0]![index] : undefined
  }
  const standard = field('课程原价')
  const discount = field('试听优惠价')
  const rule = field('优惠有效规则')
  if (!standard || !discount || !rule || !/^[\d,]+\s*元$/u.test(standard)
    || !/^[\d,]+\s*元(?:（直降\s*[\d,]+\s*元）)?$/u.test(discount)
    || !/^[^。；\n]{2,40}内报名享受优惠价$/u.test(rule)) return
  return {
    kind: 'answered', title: label + '报价',
    steps: [label + '原价 ' + standard + '，试听优惠价 ' + discount + '。',
      rule + '。请先核对起算时间和实际报名时间，再确认是否适用。'],
    referenceIds: [source.referenceId],
  }
}
