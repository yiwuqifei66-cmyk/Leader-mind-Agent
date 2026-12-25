import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { RequestError, type Answer, type PassageKey } from '../src/contracts.js'
import { ModelCatalog } from '../src/model-catalog.js'
import { createAcademicAgent } from '../src/agent/index.js'
import type { PostgresEvidenceStore } from '../src/postgres/evidence.js'
import { pass, plan } from './structured-fixture.js'

function quoteClient(channel?: 'online' | 'offline') {
  return { async generate(request: { input: string }) {
    const data = JSON.parse(request.input)
    if (data.candidate) return pass
    if (data.question === '模拟故障') throw Error('outage')
    if (!data.tasks) {
      const format = channel ?? (data.question === '那线下呢？' ? 'offline' : 'online')
      const task = plan('课程报价', data.attachment ? 'attachment' : 'method')
      return { tasks: [{ ...task, scope: { campus: null, format } }] }
    }
    const hit = data.facts.find(item => item.passageId === 'p1')
    const offline = data.tasks[0].scope.format === 'offline'
    const text = offline ? '线下课程原价 800 元，优惠价 600 元，试听结束 3 小时内报名享受优惠价。'
      : '线上课程原价 700 元，优惠价 500 元，添加老师后 24 小时内报名享受优惠价。'
    return { claims: hit ? [{ taskId: 'a', text, referenceIds: [hit.id] }] : [] }
  } }
}

export const quoteModels = new ModelCatalog([{ id: 'test-model', label: '合成', client: quoteClient() }])

export async function publishQuote(evidence: PostgresEvidenceStore, key: PassageKey, owner: string,
  runId: string, sequence: number, channel: 'online' | 'offline' | null = 'online') {
  const hit = await evidence.register(owner, runId, key)
  const model = quoteClient(channel ?? undefined)
  const agent = createAcademicAgent({
    model: channel ? model : { async generate() { return { tasks: [{ ...plan('报价'), missing: ['课程'] }] } } },
    search: () => [hit],
    verifyReferences: (_, ids) => evidence.verifyReferences(owner, runId, ids.map(() => hit), []),
    verifier: async () => pass,
  })
  let text = ''
  const result = await agent.generate({ runId, question: '课程报价', history: [] },
    delta => { text += delta }, new AbortController().signal)
  if (result.kind !== 'answered') throw new RequestError(409, 'WIKI_CHANGED', '未核实')
  const { referenceIds, ...body } = result
  const answer: Answer = { ...body, id: randomUUID(), citations: [] }
  const published = await evidence.publish(owner, runId, sequence, answer, referenceIds, text, new Map([[hit.referenceId, hit]]))
  assert.deepEqual(published.citations, [{ ...key, title: hit.title, section: hit.section, status: hit.status, category: hit.category }])
  assert.deepEqual(published.segments?.[0]?.citations, [key])
  return published
}
