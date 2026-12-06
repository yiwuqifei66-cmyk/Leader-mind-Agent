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
const checklistQuote = '预约试听前核对学员的学习目标和可预约时段。'
const consultation: SearchMatch = {
  documentId: 'consultation', version: '1', passageId: 'p1', referenceId: 'current-consultation-ref',
  title: '教务流程', section: '咨询审核 · 预约试听', source: '教务脱敏样例', status: 'sample',
  text: checklistQuote,
}
const training: SearchMatch = {
  documentId: 'training', version: '1', passageId: 'p1', referenceId: 'current-training-ref',
  title: '新人培训', section: '新人带教', source: '教务脱敏样例', status: 'sample',
  text: '实操带教包括咨询审核、模拟演练和试听答疑。',
}

function rule(id: string, text: string, scope?: SearchMatch['scope'], status: SearchMatch['status'] = 'reviewed'): SearchMatch {
  return { ...consultation, documentId: id, referenceId: `${id}-ref`, section: '试听审批', text, status, scope }
}

const wuhanOnline = { campus: { kind: 'specific', names: ['武汉校区'] }, format: 'online' } as const satisfies NonNullable<SearchMatch['scope']>
const onlineRule = rule('wuhan-online', '线上试听无需先审批，可直接安排。', wuhanOnline)
const offlineRule = rule('wuhan-offline', '线下试听必须先审批。', { ...wuhanOnline, format: 'offline' })

async function ask(question: string, search: Search, model?: ModelClient) {
  const deltas: string[] = []
  const result = await createAcademicAgent({ search, model, chunkDelay: 0 }).generate(
    { runId: randomUUID(), question, history: [] }, (delta) => deltas.push(delta), new AbortController().signal,
  )
  return { ...result, streamed: deltas.join('') }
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
      const payload = JSON.parse(input) as { passages: { referenceId: string; quotes: string[] }[] }
      assert.deepEqual(payload.passages.map(({ referenceId }) => referenceId), [consultation.referenceId])
      assert.deepEqual(payload.passages[0]?.quotes, [checklistQuote])
      return {
        steps: [{ quote: checklistQuote, referenceId: consultation.referenceId }],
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
  assert.equal(result.kind, 'answered')
  assert.match(deltas.join(''), /核对学员的学习目标/)
  assert.match(result.notices?.[0] ?? '', /脱敏演示资料/u)
  assert.doesNotMatch(deltas.join(''), /脱敏演示资料/u)
})

test('reproduces both handoff questions with only the same general checklist', async () => {
  const general = await ask(firstQuestion, () => [consultation])
  assert.equal(general.kind, 'answered')
  assert.equal(general.followUp, undefined)
  assert.deepEqual(general.referenceIds, [consultation.referenceId])
  assert.deepEqual(general.deliverable, { kind: 'checklist', text: '可用时段：' })
  assert.deepEqual(general.excerpts, [{ referenceId: consultation.referenceId, quote: checklistQuote }])

  const specific = await ask('武汉校区线上试听能直接排吗？', () => [consultation])
  assert.equal(specific.kind, 'insufficient')
  assert.equal(specific.followUp, undefined)
  assert.deepEqual(specific.referenceIds, [consultation.referenceId])
  assert.ok(specific.steps.includes(checklistQuote))
  assert.match(specific.streamed, /^目前无法确认武汉校区线上试听能否直接安排/u)
  assert.match(specific.steps[0] ?? '', /现行审批口径.*武汉校区教务核实/u)
})

test('asks only for campus, retains both conditions, accepts a correction after insufficient, and resets on a new topic', async () => {
  const queries: string[] = []
  const agent = createAcademicAgent({
    search: (_runId, query) => { queries.push(query); return [consultation, offlineRule] }, chunkDelay: 0,
  })
  const history: AgentInput['history'] = []
  const ask = async (question: string) => {
    const result = await agent.generate({ runId: randomUUID(), question, history }, () => {}, new AbortController().signal)
    history.push(turn(question, result))
    return result
  }
  const pending = await ask('这个线上试听能直接排吗？')
  assert.equal(pending.kind, 'needs_more_info')
  assert.equal(pending.followUp, '请补充这次试听适用的校区。')
  assert.ok(pending.steps.includes(checklistQuote))
  const withCampus = await ask('武汉校区')
  assert.equal(withCampus.kind, 'insufficient')
  assert.equal(withCampus.followUp, undefined)
  assert.match(queries.at(-1) ?? '', /线上/)
  assert.match(queries.at(-1) ?? '', /武汉校区/)
  const corrected = await ask('我刚说错了，改线下')
  assert.equal(corrected.kind, 'answered')
  assert.ok(corrected.steps.includes(offlineRule.text))
  assert.ok(corrected.referenceIds.includes(offlineRule.referenceId))
  assert.match(queries.at(-1) ?? '', /武汉校区/)
  assert.match(queries.at(-1) ?? '', /线下/)
  assert.doesNotMatch(queries.at(-1) ?? '', /线上/)

  const changedTopic = await ask('退款需要核对哪些材料？')
  assert.equal(changedTopic.kind, 'insufficient')
  assert.deepEqual(changedTopic.referenceIds, [])
  assert.doesNotMatch(queries.at(-1) ?? '', /武汉|试听|线下/)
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
  assert.match(campus.steps[0] ?? '', /现有资料缺少东区校区线上试听的现行审批口径/u)
  assert.deepEqual(campus.referenceIds, [consultation.referenceId])
  assert.equal(calls.length, 2)

  const actual = await ask('某个学员已经约上了吗')
  assert.equal(actual.kind, 'needs_verification')
  assert.match(actual.steps.join('\n'), /试听预约记录/)
  assert.equal(calls.length, 2)

  const noEvidence = await ask('教务排班怎么做？')
  assert.equal(noEvidence.kind, 'insufficient')
  assert.deepEqual(noEvidence.referenceIds, [])
  assert.ok(calls.length <= 4)
})

test('looks again for an explicit, applicable reviewed clause and rejects wrong or unknown scopes and samples', async () => {
  const other = rule('shanghai', '线上试听无需审批。', { ...wuhanOnline, campus: { kind: 'specific', names: ['上海校区'] } })
  const unknown = rule('unknown', '武汉校区线上试听无需审批。')
  const unknownFormat = rule('unknown-format', '预约试听无需审批。', { ...wuhanOnline, format: 'unknown' })
  const sample = rule('sample-rule', '线上试听无需审批。', wuhanOnline, 'sample')
  const conditional = rule('conditional', '线上试听可直接安排。但须先完成登记。', wuhanOnline)
  const candidates = [consultation, other, offlineRule, unknown, unknownFormat, sample, conditional]
  const question = '武汉校区线上试听能直接排吗？'
  const insufficient = await ask(question, () => candidates)
  assert.equal(insufficient.kind, 'insufficient')
  assert.deepEqual(insufficient.referenceIds, [consultation.referenceId])
  assert.doesNotMatch(insufficient.streamed, /无需审批|完成登记/)

  const queries: string[] = []
  const answered = await ask(question, (_runId, query) => {
    queries.push(query)
    return queries.length === 1 ? candidates : [onlineRule]
  })
  assert.equal(queries.length, 2)
  assert.match(queries[1] ?? '', /审批.*武汉校区.*线上/)
  assert.equal(answered.kind, 'answered')
  assert.deepEqual(answered.referenceIds, [onlineRule.referenceId, consultation.referenceId])
  assert.ok(answered.steps.includes(onlineRule.text))
})

test('cites both applicable approval rules when they conflict, including all-campus or any-format rules', async () => {
  const allCampus = rule('all-campus', '预约试听必须先审批。', { campus: { kind: 'all' }, format: 'any' })
  const question = '武汉校区线上试听能直接排吗？'
  const conflict = await ask(question, () => [onlineRule, allCampus, consultation])
  assert.equal(conflict.kind, 'insufficient')
  assert.deepEqual(conflict.referenceIds, [allCampus.referenceId, onlineRule.referenceId, consultation.referenceId])
  assert.ok(conflict.steps.includes(allCampus.text))
  assert.ok(conflict.steps.includes(onlineRule.text))
  assert.match(conflict.streamed, /两条适用规则.*要求不同/)
})

test('an approval exemption answers an approval question but cannot establish direct booking', async () => {
  const exemption = rule('approval-exemption', '线上试听无需先审批。', wuhanOnline)
  const approval = await ask('武汉校区线上试听需要先审批吗？', () => [exemption])
  assert.equal(approval.kind, 'answered')
  assert.equal(approval.title, '试听安排前无需审批')
  assert.deepEqual(approval.referenceIds, [exemption.referenceId])

  const booking = await ask('武汉校区线上试听能直接排吗？', () => [exemption, consultation])
  assert.equal(booking.kind, 'insufficient')
  assert.match(booking.streamed, /核实直接安排的其他条件/)
  assert.deepEqual(booking.referenceIds, [exemption.referenceId, consultation.referenceId])
})

test('rejects fabricated references and malformed model results before any SSE delta', async () => {
  const input = { runId: randomUUID(), question: '试课前要准备什么？', history: [] }
  for (const [raw, code] of [
    [{ steps: [{ quote: checklistQuote, referenceId: 'other-run-ref' }] }, 'UNVERIFIED_ANSWER'],
    [{ steps: [{ quote: checklistQuote }] }, 'INVALID_AGENT_RESULT'],
    [{ steps: [42] }, 'INVALID_AGENT_RESULT'],
    [{ steps: [{ quote: '核对学员的学习目标', referenceId: consultation.referenceId }] }, 'UNVERIFIED_ANSWER'],
  ] as const) {
    const agent = createAcademicAgent({ search: () => [consultation], model: { async generate() { return raw } } })
    await assert.rejects(agent.generate(input, () => assert.fail('Invalid result must not stream'), new AbortController().signal), { code })
  }
})

test('rejects an unsupported 24-hour rule even when the model also supplies the real reference and quote', async () => {
  const supported = { quote: checklistQuote, referenceId: consultation.referenceId }
  const invented = '必须提前 24 小时预约。'
  for (const raw of [
    { steps: [{ ...supported, text: invented }] },
    { steps: [supported, { ...supported, quote: invented }] },
  ]) {
    const agent = createAcademicAgent({ search: () => [consultation], model: { async generate() { return raw } } })
    await assert.rejects(agent.generate({ runId: randomUUID(), question: '试课前要准备什么？', history: [] },
      () => assert.fail('Unsupported rule must not stream'), new AbortController().signal), {
      code: raw.steps.length === 1 ? 'INVALID_AGENT_RESULT' : 'UNVERIFIED_ANSWER',
    })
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
  const result = agent.generate({ runId: randomUUID(), question: '试课前要准备什么？', history: [] },
    () => assert.fail('Cancelled result must not stream'), controller.signal)
  const rejection = assert.rejects(result, { name: 'AbortError' })
  await running.promise
  controller.abort()
  await rejection
})

test('uses the local insufficient message if the model cannot select a supported quote', async () => {
  const agent = createAcademicAgent({
    search: () => [consultation], chunkDelay: 0,
    model: { async generate() { return { steps: [] } } },
  })
  const deltas: string[] = []
  const result = await agent.generate(
    { runId: randomUUID(), question: '东区校区，线上，试课前要准备什么？', history: [] },
    (text) => deltas.push(text), new AbortController().signal,
  )
  assert.equal(result.kind, 'insufficient')
  assert.equal(result.title, '现有资料不足')
  assert.doesNotMatch(deltas.join(''), /核对学员的学习目标/)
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
    assert.equal(run.answer?.kind, 'answered')
    assert.equal(run.answer?.followUp, undefined)
    const cite = run.answer?.citations[0]
    assert.equal(cite?.documentId, 'consultation-review')
    assert.equal(cite?.version, '1')
    assert.equal(cite?.passageId, 'p1')
    const preview = await app.inject({ url: '/api/knowledge/consultation-review/preview?version=1&passageId=p1', headers: { cookie } })
    assert.equal(preview.statusCode, 200)
    assert.match(preview.json().text, /预约试听前/)

    const specific = await app.inject({ method: 'POST', url: `/api/conversations/${id}/messages`, headers: { cookie },
      payload: { requestId: randomUUID(), question: '武汉校区线上试听能直接排吗？' } })
    assert.equal(specific.statusCode, 202)
    const specificRunId = specific.json<Submission>().runId
    const specificEvents = await app.inject({ url: `/api/runs/${specificRunId}/events`, headers: { cookie } })
    assert.match(specificEvents.body, /event: delta/)
    assert.match(specificEvents.body, /event: final/)
    const specificRun = (await app.inject({ url: `/api/runs/${specificRunId}`, headers: { cookie } })).json<Run>()
    assert.equal(specificRun.answer?.kind, 'insufficient')
    assert.match(specificRun.text, /^目前无法确认武汉校区线上试听能否直接安排/u)
    assert.ok(specificRun.answer?.citations.some(({ documentId, version, passageId }) =>
      documentId === 'consultation-review' && version === '1' && passageId === 'p1'))
  } finally {
    await app.close()
    db.close()
  }
})
