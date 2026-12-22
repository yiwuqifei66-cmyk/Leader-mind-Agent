import type { ModelClient } from '../src/agent/model-client.js'
import type { Task, Verifier } from '../src/agent/loop.js'
import type { SearchMatch } from '../src/agent/retrieval.js'
import { createAcademicAgent } from '../src/agent/index.js'

export const receipt: SearchMatch = {
  documentId: 'edu-verified-receipts', referenceId: 'edu-verified-receipts', passageId: 'r1',
  version: '1', title: '公司发票', section: '开票', source: '合成', category: 'policy', status: 'reviewed',
  visibility: 'team', scope: { campus: { kind: 'all' }, format: 'any' },
  text: '申请公司发票的前提是公对公转账。原为个人付款的，先由公司公对公转款至对应校区账户，再申请原个人款项退款。',
}
export const pass = { pass: true, issues: [] }
export const reject = { pass: false, issues: [{ field: 'steps', reason: '缺少依据' }] }
export function plan(query: string, intent: Task['intent'] = 'method') {
  return { id: 'a', intent, scene: '教务', action: 'new', query, commitmentRisk: false, missing: [], scope: { campus: null, format: null } }
}

export function fixtureModel(intent: Task['intent'] = 'reference', query?: string,
  select: (facts: SearchMatch[]) => SearchMatch | undefined = facts => facts[0]): ModelClient {
  return { async generate(request) {
    const input = JSON.parse(request.input)
    if (input.candidate) return pass
    if (!input.tasks) return { tasks: [plan(query ?? input.question, intent)] }
    const hit = select(input.facts)
    return { clarification: null, claims: hit ? [{ taskId: 'a', text: hit.text, parentText: intent === 'parent_message' ? hit.text : null, referenceIds: [hit.referenceId] }] : [] }
  } }
}

type Options = Parameters<typeof createAcademicAgent>[0]
export async function exercise(options: Partial<Options> = {}, text = receipt.text,
  task = plan('公司发票'), ids = [receipt.referenceId], signal = new AbortController().signal) {
  const stream: string[] = []
  const thinking: string[] = []
  const reviews: Parameters<Verifier>[0][] = []
  const calls: unknown[] = []
  const agent = createAcademicAgent({
    search: () => [receipt], verifyReferences: () => true,
    model: { async generate(request) {
      calls.push(JSON.parse(request.input))
      request.onThinking?.('秘密')
      return calls.length === 1 ? { tasks: [task] } : { claims: [{ taskId: task.id, text, ...(task.intent === 'parent_message' && { parentText: text }), referenceIds: ids }] }
    } },
    ...options,
    verifier: Object.hasOwn(options, 'verifier') && !options.verifier ? undefined : async (review, abort, retry, measure) => {
      reviews.push(review)
      return options.verifier ? options.verifier(review, abort, retry, measure) : pass
    },
  })
  const result = await agent.generate({ runId: 'run', question: task.query, history: [] },
    delta => stream.push(delta), signal, undefined, delta => thinking.push(delta))
  return { result, stream, thinking, reviews, calls }
}
