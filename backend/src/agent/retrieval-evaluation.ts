import { isUsableKnowledgePassage, tokenize } from '../knowledge.js'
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

function vector(text: string) {
  const counts = Array<number>(512).fill(0)
  for (const token of tokenize(text)) {
    const index = [...token].reduce((value, char) => (31 * value + char.codePointAt(0)!) % counts.length, 0)
    counts[index] = counts[index]! + 1
  }
  return counts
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
    && doc.version.trim() && isUsableKnowledgePassage(doc.text)).map(doc => ({ doc, tokens: terms(doc.text), values: vector(doc.text) }))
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

// This offline benchmark measures retrieval precision, not verified answer quality.
export function evaluateRetrieval(snapshot: EvaluationPassage[], cases: EvaluationCase[], repeat = 1) {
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
    const falseHits: string[] = []
    for (let iteration = 0; iteration < repeat; iteration++) {
      for (const item of cases) {
        const query = mode === 'original' ? item.context.topicQuestion : item.candidate
        const results = search(query, mode)
        const answer = results[0]
        if (iteration) continue
        if (!item.applicable.length) {
          missing.push(item.id)
          if (answer) falseHits.push(item.id)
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
    return { mode, supported, top5, top1, missing, falseHits, correct, wrong, abstained, ms }
  })
}
