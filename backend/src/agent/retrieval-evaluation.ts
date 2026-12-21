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
  /试听|试课|体验课|公开课/u, /审核|审批|先审|批准/u, /预约|安排|排课|约课/u,
  /线上|在线|远程/u, /线下|到店|面授/u, /退费|退款|退钱|退还/u,
  /缴费|收款|付款|支付|打款/u, /报名|报班|入学/u, /开票|发票|票据/u,
  /公对公|公司转账|对公/u, /申请|办理|提交/u, /调班|换班|转班/u,
  /缺勤|缺课|没来上课/u, /交接|移交/u, /测评|测试/u, /改期|改约/u,
  /时效|周期|多久|几天/u, /材料|清单|证明/u, /扣费|扣多少|比例/u,
]

function vector(text: string) {
  return concepts.map(pattern => Number(pattern.test(text)))
}

function cosine(left: number[], right: number[]) {
  const dot = left.reduce((sum, value, index) => sum + value * right[index]!, 0)
  return dot / (Math.hypot(...left) * Math.hypot(...right) || 1)
}

function terms(text: string) {
  return text.match(/[\p{Script=Han}]+/gu)?.flatMap(word =>
    Array.from({ length: word.length - 1 }, (_, index) => word.slice(index, index + 2))) ?? []
}

const modes = ['original', 'rewrite', 'vector', 'fusion', 'rerank'] as const
type Mode = typeof modes[number]

function buildIndex(snapshot: EvaluationPassage[]) {
  const documents = snapshot.filter(doc => doc.status === 'reviewed' && doc.visibility === 'team'
    && doc.version.trim() && doc.text.trim()).map(doc => ({ doc, tokens: terms(doc.text), values: vector(doc.text) }))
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

// An extractive answer requires coverage of every requested concept by one passage.
// Gold labels are used only after ranking and abstention.
function extract(query: string, results: EvaluationPassage[]) {
  const requested = concepts.filter(pattern => pattern.test(query))
  return requested.length >= 2 ? results.find(doc => requested.every(pattern => pattern.test(doc.text))) : undefined
}

export function evaluateRetrieval(snapshot: EvaluationPassage[], cases: EvaluationCase[], repeat = 1) {
  if (!features().evaluation) return []
  const search = buildIndex(snapshot)
  return modes.map(mode => {
    const started = performance.now()
    let top5 = 0
    let top1 = 0
    let supported = 0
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
        if (results.some(doc => item.applicable.includes(doc.id))) top5++
        if (results[0]?.business === item.business) top1++
      }
    }
    const ms = (performance.now() - started) / (repeat * cases.length)
    return { mode, supported, top5, top1, missing, falseAnswers, ms }
  })
}
