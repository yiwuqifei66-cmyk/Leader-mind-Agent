import { has, stripTokens } from './terms.js'
import type { AgentResult } from '../contracts.js'
import type { WikiContext } from '../wiki-query.js'
import type { AgentContext } from './context.js'
import { fitsKnownScope } from './evidence.js'
import { isReviewedSharedPolicy } from './wiki-scene.js'

export function quoteRequest(raw: string, previous?: string) {
  const question = raw.replace(/\s+/gu, '')
  const channels = ['线上', '线下']
  const explicit = channels.find(channel => question.includes(channel))
  const inherited = channels.find(channel => previous === channel + '课程报价')
  const short = !stripTokens(question, ['那么', '那', '换成', '改成', ...channels, '课程', '课', '班', '的', '优惠价',
    '优惠', '价格', '原价', '学费', '报价', '呢', '怎么样', '多少钱', '多少', '是多少', '怎么算', '从什么时候开始算', ...'？?。！!'])
  const price = has(question, '多少钱', '价格', '原价', '优惠价', '学费', '报价', '优惠从什么时候开始算')
  if (has(question, '包含', '包括', '涵盖', '另收', '测评', '几次', '退费', '退款', '转课', '话术', '回复', '家长', '怎么说', '文件', '清单', '到账', '记录')) return
  if (!price && !(short && inherited && has(question, '线上', '线下', '优惠'))) return
  if (!explicit && !short && !has(question, '课程', '学费')) return
  const exception = has(question, '分期', '特批', '连报', '减免', '叠加', '延期', '例外', '活动', '过期', '能否', '能不能', '还可以', '还能') || has(question, ...'0123456789')
  const channel = has(question, '线上') && has(question, '线下') ? undefined : explicit ?? (short ? inherited : undefined)
  return {
    channel, exception, followUp: (!explicit || !price) && !!channel,
    type: has(question, '起算', '什么时候') ? 'start' : has(question, '原价') ? 'standard' : 'both',
  }
}

export function quoteGuidance(clarify: boolean): AgentResult {
  return clarify
    ? { kind: 'needs_more_info', title: '请确认课程渠道', steps: [], followUp: '要咨询线上课还是线下课？', referenceIds: [] }
    : { kind: 'needs_verification', title: '请核实当前适用的课程报价',
      steps: ['请向教务负责人核对现行价格表、课程渠道、优惠起算时间和例外审批后再报价。'], referenceIds: [] }
}

// A reviewed side-by-side price table can answer a simple quote without model arithmetic.
export function courseQuote(context: AgentContext, wiki?: WikiContext): AgentResult | undefined {
  const q = context.topicQuestion
  if (!wiki?.guides.some(g => g.id === 'edu-review-pricing' && g.kind === 'policy')
    || !context.format || !quoteRequest(q)?.channel || quoteRequest(q)?.exception) return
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
  const amount = (text: string) => text.endsWith('元') && /^[\d,]+$/u.test(text.slice(0, -1).trim())
  const [price, reduction, extra] = discount?.split('（直降') ?? []
  if (!standard || !price || !rule || !amount(standard) || !amount(price) || extra !== undefined
    || (reduction !== undefined && (!reduction.endsWith('）') || !amount(reduction.slice(0, -1))))
    || !rule.endsWith('内报名享受优惠价') || rule.length < 10 || rule.length > 48 || has(rule, '。', '；')) return
  return {
    kind: 'answered', title: label + '报价',
    steps: [label + '原价 ' + standard + '，试听优惠价 ' + discount + '。',
      rule + '。请先核对起算时间和实际报名时间，再确认是否适用。'],
    referenceIds: [source.referenceId],
  }
}
