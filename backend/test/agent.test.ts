import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import type { ModelClient } from '../src/agent/model-client.js'
import type { Search, SearchMatch } from '../src/agent/retrieval.js'
import { createApp } from '../src/app.js'
import type { AgentInput, AgentResult, Answer, Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'

const firstQuestion = '预约试听前要核对什么？'
const consultation: SearchMatch = {
  documentId: 'consultation', version: '1', passageId: 'p1', referenceId: 'current-consultation-ref',
  title: '教务流程', section: '咨询审核 · 预约试听', source: '教务脱敏样例', status: 'sample',
  text: '预约试听前，核对学习目标、已说明事项及顾虑。确认校区和试听形式，再向教务确认待核实内容。',
}
const training: SearchMatch = {
  documentId: 'training', version: '1', passageId: 'p1', referenceId: 'current-training-ref',
  title: '新人培训', section: '新人带教', source: '教务脱敏样例', status: 'sample',
  text: '实操带教包括咨询审核、模拟演练和试听答疑。',
}

function turn(question: string, result: AgentResult): { question: string; answer: Answer } {
  const { referenceIds: _referenceIds, ...answer } = result
  return { question, answer: { ...answer, id: randomUUID(), citations: [] } }
}

test('uses a second targeted search if the first hit is irrelevant, and sends verified text only', async () => {
  const calls: { runId: string; query: string }[] = []
  const search: Search = (runId, query) => {
    calls.push({ runId, query })
    return calls.length === 1 ? [training] : [consultation, { ...consultation, referenceId: 'duplicate-ref' }]
  }
  const model: ModelClient = {
    async generate({ instructions, input, schema }) {
      assert.match(instructions, /虚构编号/)
      assert.equal(schema.type, 'object')
      const payload = JSON.parse(input) as { passages: SearchMatch[] }
      assert.deepEqual(payload.passages.map(({ referenceId }) => referenceId), [consultation.referenceId])
      return {
        sufficient: true, title: '试课准备', steps: ['核对学习目标。'],
        referenceIds: [consultation.referenceId], debug: 'model debug string',
      }
    },
  }
  const runId = randomUUID()
  const deltas: string[] = []
  const result = await createAcademicAgent({ search, model, chunkDelay: 0 }).generate(
    { runId, question: '试课前要准备什么？', history: [] }, (text) => deltas.push(text), new AbortController().signal,
  )
  assert.equal(calls.length, 2)
  assert.ok(calls.every((call) => call.runId === runId))
  assert.notEqual(calls[0]?.query, calls[1]?.query)
  assert.deepEqual(result.referenceIds, [consultation.referenceId])
  assert.equal(result.kind, 'needs_more_info')
  assert.match(deltas.join(''), /核对学习目标/)
  assert.match(deltas.join(''), /脱敏演示资料/)
  assert.doesNotMatch(deltas.join(''), /model debug string/)
})

test('accumulates separate trial supplements and resets when the topic changes', async () => {
  const queries: string[] = []
  const agent = createAcademicAgent({
    search: (_runId, query) => { queries.push(query); return [consultation] }, chunkDelay: 0,
  })
  const history: AgentInput['history'] = []
  const ask = async (question: string) => {
    const result = await agent.generate({ runId: randomUUID(), question, history }, () => {}, new AbortController().signal)
    history.push(turn(question, result))
    return result
  }
  assert.match((await ask(firstQuestion)).followUp ?? '', /校区.*线上.*线下/)
  const withCampus = await ask('我在东区校区')
  assert.equal(withCampus.kind, 'needs_more_info')
  assert.match(withCampus.followUp ?? '', /线上.*线下/)
  assert.doesNotMatch(withCampus.followUp ?? '', /校区/)
  const complete = await ask('线上')
  assert.equal(complete.kind, 'answered')
  assert.equal(complete.followUp, undefined)
  assert.match(queries.at(-1) ?? '', /试听/)
  assert.match(queries.at(-1) ?? '', /东区校区/)
  assert.doesNotMatch(queries.at(-1) ?? '', /我在/)
  const corrected = await ask('改成线下')
  assert.equal(corrected.kind, 'answered')
  assert.match(queries.at(-1) ?? '', /线下/)
  assert.doesNotMatch(queries.at(-1) ?? '', /线上/)

  const changedTopic = await ask('退款需要核对哪些材料？')
  assert.equal(changedTopic.kind, 'insufficient')
  assert.deepEqual(changedTopic.referenceIds, [])
  assert.doesNotMatch(queries.at(-1) ?? '', /东区|试听/)
})

test('distinguishes no material, missing campus-specific evidence, and an actual record request', async () => {
  const calls: string[] = []
  const agent = createAcademicAgent({
    search: (_runId, query) => { calls.push(query); return [consultation] }, chunkDelay: 0,
    model: { async generate() { assert.fail('This case must not call the model') } },
  })
  const ask = (question: string) => agent.generate(
    { runId: randomUUID(), question, history: [] }, () => {}, new AbortController().signal,
  )
  const campus = await ask('帮我查一下东区校区的线上试听规定。')
  assert.equal(campus.kind, 'insufficient')
  assert.match(campus.steps.join('\n'), /未确认东区校区的具体规则/)
  assert.deepEqual(campus.referenceIds, [consultation.referenceId])
  assert.equal(calls.length, 2)

  const actual = await ask('这位学员预约的试听是几点？')
  assert.equal(actual.kind, 'needs_verification')
  assert.match(actual.steps.join('\n'), /试听预约记录/)
  assert.equal(calls.length, 2)

  const noEvidence = await ask('火星移民怎么做？')
  assert.equal(noEvidence.kind, 'insufficient')
  assert.deepEqual(noEvidence.referenceIds, [])
  assert.ok(calls.length <= 4)
})

test('rejects fabricated references and malformed model results before any SSE delta', async () => {
  const input = { runId: randomUUID(), question: firstQuestion, history: [] }
  for (const [raw, code] of [
    [{ sufficient: true, title: '伪造引用', steps: ['未经支持的结论'], referenceIds: ['other-run-ref'] }, 'UNVERIFIED_ANSWER'],
    [{ sufficient: true, title: '缺少引用', steps: ['未经支持的结论'], referenceIds: [] }, 'UNVERIFIED_ANSWER'],
    [{ sufficient: true, title: '字段无效', steps: [42], referenceIds: [consultation.referenceId] }, 'INVALID_AGENT_RESULT'],
  ] as const) {
    const agent = createAcademicAgent({ search: () => [consultation], model: { async generate() { return raw } } })
    await assert.rejects(agent.generate(input, () => assert.fail('Invalid result must not stream'), new AbortController().signal), { code })
  }
})

test('passes cancellation through to the model without sending a partial result', async () => {
  const controller = new AbortController()
  const running = Promise.withResolvers<void>()
  const agent = createAcademicAgent({
    search: () => [consultation],
    model: {
      async generate(_request, signal) {
        assert.equal(signal, controller.signal)
        running.resolve()
        await delay(10_000, undefined, { signal })
      },
    },
  })
  const result = agent.generate({ runId: randomUUID(), question: firstQuestion, history: [] },
    () => assert.fail('Cancelled result must not stream'), controller.signal)
  const rejection = assert.rejects(result, { name: 'AbortError' })
  await running.promise
  controller.abort()
  await rejection
})

test('does not stream a model-supplied title when the model found no supported steps', async () => {
  const agent = createAcademicAgent({
    search: () => [consultation], chunkDelay: 0,
    model: { async generate() { return { sufficient: false, title: '虚构规则', steps: [], referenceIds: [] } } },
  })
  const deltas: string[] = []
  const result = await agent.generate(
    { runId: randomUUID(), question: '东区校区，线上，预约试听前要核对什么？', history: [] },
    (text) => deltas.push(text), new AbortController().signal,
  )
  assert.equal(result.kind, 'insufficient')
  assert.equal(result.title, '现有资料不足')
  assert.doesNotMatch(deltas.join(''), /虚构规则/)
})

test('new Agent runs in the existing API and cites the original imported passage', async () => {
  const db = openDatabase(':memory:')
  const knowledge = new KnowledgeStore(db)
  knowledge.importMarkdown(readFileSync(new URL('../fixtures/knowledge/consultation-review.v1.md', import.meta.url), 'utf8'))
  const app = createApp({ db, chunkDelay: 0 })
  try {
    const session = await app.inject({ method: 'POST', url: '/api/workbench/session' })
    const cookie = String(session.headers['set-cookie']).split(';')[0]
    assert.ok(cookie)
    const id = randomUUID()
    await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie }, payload: { id } })
    const sent = await app.inject({ method: 'POST', url: `/api/conversations/${id}/messages`, headers: { cookie },
      payload: { requestId: randomUUID(), question: firstQuestion } })
    assert.equal(sent.statusCode, 202)
    const { runId } = sent.json<Submission>()
    const events = await app.inject({ url: `/api/runs/${runId}/events`, headers: { cookie } })
    assert.match(events.body, /event: delta/)
    assert.match(events.body, /event: final/)
    const snapshot = await app.inject({ url: `/api/runs/${runId}`, headers: { cookie } })
    const run = snapshot.json<Run>()
    assert.equal(run.status, 'completed')
    assert.equal(run.answer?.kind, 'needs_more_info')
    const cite = run.answer?.citations[0]
    assert.equal(cite?.documentId, 'consultation-review')
    assert.equal(cite?.version, '1')
    assert.equal(cite?.passageId, 'p1')
    const preview = await app.inject({ url: '/api/knowledge/consultation-review/preview?version=1&passageId=p1', headers: { cookie } })
    assert.equal(preview.statusCode, 200)
    assert.match(preview.json().text, /预约试听前/)
  } finally {
    await app.close()
    db.close()
  }
})
