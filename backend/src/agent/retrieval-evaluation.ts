import { trialSubject, channel as scope, feeLines, priceKey, feeFact, feeQuestion, has, words } from './terms.js'
// Offline only. No access to the application database, model or search provider.
import { features } from './features.js'
import { protectQuery } from './query.js'
import type { AgentContext } from './context.js'

export interface EvaluationPassage {
  id: string
  version: string
  status: 'reviewed' | 'sample'
  visibility: 'team' | 'personal'
  business: string
  text: string
}

export interface EvaluationCase {
  id: string
  context: AgentContext
  candidate: string
  business: string
  applicable: string[]
}

const concepts = [
  words('试听', '试课', '体验课', '公开课'), words('审核', '审批', '先审', '批准'), words('预约', '安排', '排课', '约课'),
  words('线上', '在线', '远程'), words('线下', '到店', '面授'), words('退费', '退款', '退钱', '退还'),
  words('缴费', '收款', '付款', '支付', '打款'), words('报名', '报班', '入学'), words('开票', '发票', '票据'),
  words('公对公', '公司转账', '对公'), words('申请', '办理', '提交'), words('调班', '换班', '转班'),
  words('缺勤', '缺课', '没来上课'), words('交接', '移交'), words('测评', '测试'), words('改期', '改约'),
  words('时效', '周期', '多久', '几天'), words('材料', '清单', '证明'), words('扣费', '扣多少', '比例'),
]

function vector(text: string) {
  return concepts.map(pattern => Number(pattern.test(text)))
}

function cosine(left: number[], right: number[]) {
  const dot = left.reduce((sum, value, index) => sum + value * right[index]!, 0)
  return dot / (Math.hypot(...left) * Math.hypot(...right) || 1)
}

function terms(text: string) {
  const tokens: string[] = []
  let previous = ''
  for (const char of text) {
    if (char < '㐀' || char > '鿿') previous = ''
    else {
      if (previous) tokens.push(previous + char)
      previous = char
    }
  }
  return tokens
}

const modes = ['original', 'rewrite', 'vector', 'fusion', 'rerank'] as const
type Mode = typeof modes[number]

function buildIndex(snapshot: EvaluationPassage[]) {
  const ids = new Set<string>()
  for (const doc of snapshot) {
    if (!doc.id.trim() || ids.has(doc.id)) throw new Error('Invalid or duplicate passage id')
    ids.add(doc.id)
  }
  const documents = snapshot.filter(doc => doc.status === 'reviewed' && doc.visibility === 'team'
    && doc.version.trim() && terms(doc.text).length >= 4 && !['内容如下', '详情见下节', '请参见下节'].includes(doc.text.trim())).map(doc => ({ doc, tokens: terms(doc.text), values: vector(doc.text) }))
  const averageLength = documents.reduce((sum, item) => sum + item.tokens.length, 0) / documents.length
  const frequencies = new Map<string, number>()
  for (const { tokens } of documents) {
    for (const token of new Set(tokens)) frequencies.set(token, (frequencies.get(token) ?? 0) + 1)
  }

  return (query: string, mode: Mode) => {
    const queryTerms = new Set(terms(query))
    const values = vector(query)
    const candidates = documents.map(({ doc, tokens, values: embedding }) => {
      let lexical = 0
      if (mode !== 'vector') {
        for (const token of queryTerms) {
          const count = tokens.filter(item => item === token).length
          if (!count) continue
          const idf = Math.log((documents.length + 1) / (frequencies.get(token)! + 0.5))
          lexical += idf * count * 2.2 / (count + 1.2 * (0.25 + 0.75 * tokens.length / averageLength))
        }
      }
      const semantic = mode === 'original' || mode === 'rewrite' ? 0 : cosine(values, embedding)
      return { doc, lexical, semantic }
    })
    const rank = (field: 'lexical' | 'semantic') => candidates.filter(item => item[field] > 0)
      .sort((a, b) => b[field] - a[field]).slice(0, 5)
    if (mode === 'original' || mode === 'rewrite') return rank('lexical').map(item => item.doc)
    if (mode === 'vector') return rank('semantic').map(item => item.doc)

    const scores = new Map<EvaluationPassage, number>()
    for (const list of [rank('lexical'), rank('semantic')]) {
      list.forEach(({ doc }, index) => scores.set(doc, (scores.get(doc) ?? 0) + 1 / (61 + index)))
    }
    if (mode === 'rerank') {
      for (const [doc, score] of scores) {
        const missing = vector(doc.text).reduce((sum, value, i) => sum + Number(values[i] && !value), 0)
        scores.set(doc, score - missing * 0.02)
      }
    }
    return [...scores].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([doc]) => doc)
  }
}

// Ranking concepts never establish coverage. Derive requirements from the user alone.
const businesses = {
  handover: words('交接', '移交'), refund: words('退款', '退费', '退钱', '退还'),
  invoice: words('发票', '开票'), trial: trialSubject,
  payment: words('付款', '收款', '支付', '缴费'), class: words('转班', '调班', '换班'),
  attendance: words('缺勤', '没来上课', '缺课'), level: words('级别测试', '测评'),
}
const facets = {
  fee: [feeQuestion, { test: (line: string) => Boolean(feeFact(line)) }],
  deduction: [words('扣多少', '扣费', '比例'), words('扣除', '不扣费', '扣费比例')],
  period: [words('周期', '几天', '多久', '时效'), words('工作日', '天内', '周内')],
  materials: [words('材料', '清单', '证明'), words('需提交', '需提供', '材料包括', '无需材料')],
  approval: [words('审批', '审核', '直约', '直接安排', '直接约'), words('通过审核', '先审', '可直接安排', '需审批', '免审')],
  payment: [words('收款', '支付', '缴费', '付款', '对公'), words('核对支付记录', '公对公转账', '核对付款')],
  application: [words('申请', '办理'), words('申请由', '申请应', '申请需')],
  change: [words('改约', '改期'), words('核对原预约', '提交改约')],
  handover: [words('移交', '交接'), words('交接学习', '移交资料')],
  attendance: [words('缺勤', '没来上课', '缺课'), words('查到课记录', '联系家长')],
  booking: [words('预约测试', '测试怎么预约'), words('预约测试时段')],
} as const

function requirements(text: string) {
  const business = Object.entries(businesses).find(([, terms]) => terms.test(text))?.[0]
  const requiredFacets = Object.entries(facets).filter(([, [request]]) => request.test(text))
  const unknown = has(text, '年龄', '时长', '人数', '几岁', '地点', '名额', '次数', '上限')
  return { business, scope: scope(text), requiredFacets, unknown }
}

function extract(query: string, results: EvaluationPassage[]) {
  const request = requirements(query)
  if (!request.business || request.unknown || request.scope === 'mixed' || !request.requiredFacets.length) return
  const subject = businesses[request.business as keyof typeof businesses]
  if (request.requiredFacets.some(([name]) => name === 'fee')) {
    const prices = new Set<string>()
    for (const doc of results) {
      if (doc.business !== request.business) continue
      for (const line of feeLines(doc.text)) {
        const fact = feeFact(line)
        if (subject.test(line) && fact && fact.format === request.scope) prices.add(priceKey(fact))
      }
    }
    if (prices.size !== 1) return
  }
  return results.find(doc => doc.business === request.business && feeLines(doc.text).some(line =>
    subject.test(line) && (!request.scope || scope(line) === request.scope)
    && (!feeFact(line) || scope(line) === request.scope)
    && !has(line, '待核', '待确认', '是否', '尚未', '不确定', '另行确认', '待定', '需核实', '未明确', '另行核实', '请咨询', '未知', '不清楚')
    && request.requiredFacets.every(([, [, evidence]]) => evidence.test(line))))
}

export function evaluateRetrieval(snapshot: EvaluationPassage[], cases: EvaluationCase[], repeat = 1) {
  if (!features().evaluation) return []
  const search = buildIndex(snapshot)
  return modes.map(mode => {
    const started = performance.now()
    let top5 = 0
    let top1 = 0
    let supported = 0
    const correct: string[] = []
    const wrong: string[] = []
    const abstained: string[] = []
    const missing: string[] = []
    const falseAnswers: string[] = []
    for (let iteration = 0; iteration < repeat; iteration++) {
      for (const item of cases) {
        const query = mode === 'original' ? item.candidate : protectQuery(item.context, item.candidate)
        const results = search(query, mode)
        const answer = extract(item.context.topicQuestion, results)
        if (iteration) continue
        if (!item.applicable.length) {
          missing.push(item.id)
          if (answer) falseAnswers.push(item.id)
          continue
        }
        supported++
        if (!answer) abstained.push(item.id)
        else if (item.applicable.includes(answer.id)) correct.push(item.id)
        else wrong.push(item.id)
        if (results.some(doc => item.applicable.includes(doc.id))) top5++
        if (results[0]?.business === item.business) top1++
      }
    }
    const ms = (performance.now() - started) / (repeat * cases.length)
    return { mode, supported, top5, top1, missing, falseAnswers, correct, wrong, abstained, ms }
  })
}
