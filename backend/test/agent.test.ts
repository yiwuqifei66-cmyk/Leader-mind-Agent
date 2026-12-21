import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import type { ModelClient, ModelRequest } from '../src/agent/model-client.js'
import type { EvidenceRanker, Search, SearchMatch } from '../src/agent/retrieval.js'
import { createApp } from '../src/app.js'
import type { AgentInput, AgentResult, Answer, Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'

const firstQuestion = '预约试听前要核对什么？'
const selectionQuestion = '试课前要准备什么？'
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

function assertComposeSchema({ schema }: ModelRequest) {
  assert.equal(schema.type, 'object')
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(schema.required, ['title', 'paragraphs', 'followUp'])
  assert.deepEqual(schema.properties, {
    title: { type: 'string' },
    paragraphs: { type: 'array', items: { type: 'string' } },
    followUp: { type: ['string', 'null'] },
  })
}

async function checkComposition({
  question, passages, referenceIds, rankEvidence, personalMemory, paragraphs,
}: {
  question: string; passages: SearchMatch[]; referenceIds: string[]; rankEvidence?: EvidenceRanker
  personalMemory?: AgentInput['personalMemory']; paragraphs: string[]
}) {
  const input = { runId: randomUUID(), question, history: [], personalMemory }
  const signal = new AbortController().signal
  const options = { search: () => passages, rankEvidence, chunkDelay: 0 }
  const local = await createAcademicAgent(options).generate(input, () => {}, signal)
  assert.equal(local.kind, 'answered')
  assert.deepEqual(local.referenceIds, referenceIds)

  const deltas: string[] = []
  const title = `整理后的答复 · ${local.title}`
  const requests: Record<string, unknown>[] = []
  const model: ModelClient = {
    async generate(request, modelSignal) {
      assert.equal(modelSignal, signal)
      assert.deepEqual(deltas, [])
      assertComposeSchema(request)
      const payload = JSON.parse(request.input) as Record<string, unknown>
      requests.push(payload)
      assert.equal(payload.question, question)
      assert.equal(payload.kind, local.kind)
      assert.equal(payload.draftTitle, local.title)
      assert.deepEqual(payload.draftSteps, local.steps)
      assert.equal(payload.followUp ?? undefined, local.followUp)
      assert.deepEqual(payload.quotes, local.excerpts?.map(({ quote }) => quote))
      assert.doesNotMatch(request.input, /referenceId/u)
      return { title, paragraphs }
    },
  }
  const result = await createAcademicAgent({ ...options, model }).generate(input, (text) => deltas.push(text), signal)
  assert.equal(requests.length, 1)
  const deliverable = { kind: 'steps', text: paragraphs.join('\n') }
  assert.deepEqual(result, { ...local, title, conclusion: title, steps: paragraphs, deliverable })
  assert.equal(deltas.join(''), [title, ...paragraphs].join('\n\n'))
  return { result, payload: requests[0]! }
}

async function checkDeterministicAnswer(input: Omit<AgentInput, 'runId'>, passages: SearchMatch[]) {
  const options = { search: () => passages, chunkDelay: 0 }
  const request = { ...input, runId: randomUUID() }
  const signal = new AbortController().signal
  const local = await createAcademicAgent(options).generate(request, () => {}, signal)
  const calls: unknown[] = []
  const model: ModelClient = { async generate({ schema }) {
    calls.push(schema.required)
    return { route: 'draft', scene: 'general', title: '模型改写', paragraphs: ['模型改写正文'] }
  } }
  const result = await createAcademicAgent({ ...options, model }).generate(request, () => {}, signal)
  assert.deepEqual(calls, [], input.question)
  assert.deepEqual(result, local)
  return result
}

test('uses a second targeted search if the first hit is irrelevant, and sends verified text only', async () => {
  const calls: { runId: string; query: string }[] = []
  const search: Search = (runId, query) => {
    calls.push({ runId, query })
    return calls.length === 1 ? [training] : [consultation, { ...consultation, referenceId: 'duplicate-ref' }]
  }
  const callsBySchema: unknown[] = []
  const model: ModelClient = {
    async generate(request) {
      const { instructions, input, schema } = request
      callsBySchema.push(schema.required)
      if (callsBySchema.length === 2) {
        assertComposeSchema(request)
        assert.deepEqual(JSON.parse(input).quotes, [checklistQuote])
        assert.doesNotMatch(input, /referenceId|current-consultation-ref/u)
        return { title: '试课前的准备', paragraphs: ['先核对学员的学习目标和可预约时段。'] }
      }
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
    { runId, question: selectionQuestion, history: [] }, (text) => deltas.push(text), new AbortController().signal,
  )
  assert.equal(calls.length, 2)
  assert.ok(calls.every((call) => call.runId === runId))
  assert.notEqual(calls[0]?.query, calls[1]?.query)
  assert.deepEqual(callsBySchema, [['steps'], ['title', 'paragraphs', 'followUp']])
  assert.deepEqual(result.referenceIds, [consultation.referenceId])
  assert.deepEqual(result.excerpts, [{ referenceId: consultation.referenceId, quote: checklistQuote }])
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

test('reports missing online policy, retains volunteered conditions, accepts a correction after insufficient, and resets on a new topic', async () => {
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
  assert.equal(pending.kind, 'insufficient')
  assert.equal(pending.followUp, undefined)
  assert.match(pending.steps[0]!, /线上试听.*审批口径/u)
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

test('keeps actual records, direct attachment reads, empty checklists and evidence-free replies local', async () => {
  const calls: string[] = []
  const agent = createAcademicAgent({
    search: (_runId, query) => { calls.push(query); return [consultation] }, chunkDelay: 0,
    model: { async generate() { assert.fail('This case must not call the model') } },
  })
  const ask = (question: string, attachment?: AgentInput['attachment']) => agent.generate(
    { runId: randomUUID(), question, history: [], attachment }, () => {}, new AbortController().signal,
  )
  const actual = await ask('某个学员已经约上了吗')
  assert.equal(actual.kind, 'needs_verification')
  assert.match(actual.steps.join('\n'), /试听预约记录/)

  const clarify = await ask('家长说原来约的试听时间来不了了，我怎么回？')
  assert.equal(clarify.kind, 'needs_more_info')
  assert.deepEqual(clarify.referenceIds, [])
  assert.match(clarify.followUp ?? '', /取消这次试听，还是想改期/u)

  const bytes = Buffer.from('试听形式：线上')
  const attachment = await ask('附件写了什么？', { attachmentId: 'attachment', name: '试听.txt', mediaType: 'text/plain', size: bytes.length, bytes })
  assert.equal(attachment.kind, 'attachment_read')
  assert.match(attachment.steps.join('\n'), /试听形式：线上/u)
  assert.equal(calls.length, 0)

  const checklist = await ask(firstQuestion)
  assert.equal(checklist.kind, 'answered')
  assert.deepEqual(checklist.referenceIds, [consultation.referenceId])
  assert.deepEqual(checklist.deliverable, { kind: 'checklist', text: '可用时段：' })

  const searchesBeforeNoEvidence = calls.length
  const noEvidence = await ask('根据工作台资料，教务排班怎么做？')
  assert.equal(noEvidence.kind, 'insufficient')
  assert.deepEqual(noEvidence.referenceIds, [])
  assert.ok(calls.length - searchesBeforeNoEvidence <= 2)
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

test('composes from team quotes selected locally and keeps personal memory attribution', async () => {
  const linked = { ...training, documentId: 'linked-team.training', text: `资料性质：脱敏样例。\n\n${training.text}` }
  const { result, payload } = await checkComposition({
    question: '根据团队资料，新人带教要做什么？',
    passages: [linked], referenceIds: [linked.referenceId],
    personalMemory: { version: 1, items: [{ id: 'training-style', text: '先讲结论', kind: 'preference', scope: '新人带教' }] },
    paragraphs: ['带教安排应包括咨询审核、模拟演练和试听答疑。'],
  })
  assert.deepEqual(result.excerpts, [{ referenceId: linked.referenceId, quote: training.text }])
  assert.deepEqual(result.usedMemoryIds, ['training-style'])
  assert.match(String(payload.draftTitle), /^结论 · /u)
  assert.doesNotMatch(JSON.stringify(payload), /training-style/u)
  assert.match(result.notices?.[0] ?? '', /脱敏演示资料/u)
})

test('composes an evidence-backed fixed business task while retaining its original excerpt', async () => {
  const enrollment = {
    ...consultation, section: '确认报名信息', referenceId: 'enrollment-ref',
    text: '先和家长核对课程、课时、上课时间和费用。',
  }
  const { result } = await checkComposition({
    question: '发报名方式前，先核对哪些信息？',
    passages: [enrollment], referenceIds: [enrollment.referenceId], rankEvidence: (matches) => [...matches],
    paragraphs: ['发报名链接前，先和家长确认课程、课时、上课时间及费用。'],
  })
  assert.deepEqual(result.excerpts, [{ referenceId: enrollment.referenceId, quote: enrollment.text }])
  assert.match(result.notices?.[0] ?? '', /脱敏演示资料/u)
})

test('keeps the requested parent-message copy format deterministic with the model enabled', async () => {
  const classOutcome = {
    ...consultation, section: '课堂效果评估适配', referenceId: 'class-outcome-ref',
    text: '- 顾问示例：您最希望先看到什么变化？\n- 顾问示例：请老师重点观察，试听后反馈。',
  }
  const question = '家长不确定课堂效果，我怎么回复？'
  const paragraphs = [
    '您最希望先看到什么变化？是更愿意开口，还是能把一段内容说完整？',
    '如果您愿意，我先看试听时间，请老师试听时重点看这一点，结束后把孩子的表现反馈给您。',
  ]
  for (const singleParagraph of [false, true]) {
    const result = await checkDeterministicAnswer({
      question: singleParagraph ? `${question}给我一段直接发微信。` : question, history: [],
    }, [classOutcome])
    assert.equal(result.kind, 'answered')
    assert.deepEqual(result.referenceIds, [classOutcome.referenceId])
    assert.deepEqual(result.deliverable, { kind: 'parent_message', text: paragraphs.join(singleParagraph ? '' : '\n') })
  }
})

test('keeps all evidence-backed trial approval outcomes deterministic, including a rule conflict', async () => {
  const allCampus = rule('all-campus', '预约试听必须先审批。', { campus: { kind: 'all' }, format: 'any' })
  const fullQuestion = '武汉校区线上试听能直接排吗？'
  const cases = [
    {
      question: fullQuestion, passages: [onlineRule, consultation], kind: 'answered',
      referenceIds: [onlineRule.referenceId, consultation.referenceId], conclusion: '试听可直接安排',
    },
    {
      question: '这个线上试听能直接排吗？', passages: [onlineRule, consultation], kind: 'needs_more_info',
      referenceIds: [consultation.referenceId], conclusion: '确认试听适用条件',
    },
    {
      question: fullQuestion, passages: [consultation], kind: 'insufficient',
      referenceIds: [consultation.referenceId], conclusion: '目前无法确认武汉校区线上试听能否直接安排',
    },
    {
      question: fullQuestion, passages: [onlineRule, allCampus, consultation], kind: 'insufficient',
      referenceIds: [allCampus.referenceId, onlineRule.referenceId, consultation.referenceId], conclusion: '现行试听审批依据有冲突',
    },
  ]
  for (const example of cases) {
    const result = await checkDeterministicAnswer({ question: example.question, history: [] }, example.passages)
    assert.equal(result.kind, example.kind)
    assert.equal(result.conclusion, example.conclusion)
    assert.deepEqual(result.referenceIds, example.referenceIds)
    if (example.kind === 'needs_more_info') {
      assert.equal(result.followUp, '请补充这次试听适用的校区。')
      assert.deepEqual(result.clarifications, [{ id: 'campus', label: '填写校区', fill: '校区：' }])
    }
  }
})

test('uses evidence from attached text to answer a trial rule without model composition', async () => {
  const bytes = Buffer.from('武汉校区\n线上试听\n待审核')
  const result = await checkDeterministicAnswer({
    question: '线上试听能直接排吗？', history: [],
    attachment: { attachmentId: 'trial-brief', name: '试听.txt', mediaType: 'text/plain', size: bytes.length, bytes },
  }, [onlineRule, consultation])
  assert.equal(result.kind, 'answered')
  assert.deepEqual(result.referenceIds, [onlineRule.referenceId, consultation.referenceId])
  assert.equal(result.attachmentEvidence?.attachmentId, 'trial-brief')
  assert.deepEqual(result.attachmentEvidence?.effectiveConditions, { campus: '武汉校区', format: 'online' })
})

test('keeps refund stage questions and follow-ups deterministic with the model enabled', async () => {
  const refund = { ...consultation, section: '退费申请材料核对', referenceId: 'refund-ref', text: '请核对退费申请书和支付凭证。' }
  const question = '家长问这笔能不能退费？'
  const pending = await checkDeterministicAnswer({ question, history: [] }, [refund])
  assert.equal(pending.kind, 'needs_more_info')
  assert.deepEqual(pending.referenceIds, [refund.referenceId])
  assert.equal(pending.followUp, '这笔退费已经提交申请了吗？')
  assert.deepEqual(pending.clarifications?.map(({ id }) => id), ['refund-not-submitted', 'refund-submitted'])

  for (const [reply, direction] of [
    ['已经提交申请', /核对申请、审批和处理记录/u],
    ['还没提交申请', /核对退费申请是否已提交/u],
  ] as const) {
    const result = await checkDeterministicAnswer({ question: reply, history: [turn(question, pending)] }, [refund])
    assert.equal(result.kind, 'insufficient')
    assert.deepEqual(result.referenceIds, [refund.referenceId])
    assert.match(result.steps.join('\n'), direction)
    assert.equal(result.followUp, undefined)
  }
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
  const input = { runId: randomUUID(), question: selectionQuestion, history: [] }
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

test('rejects unexpected, empty, or oversized composition before any SSE delta', async () => {
  const input = { runId: randomUUID(), question: '根据团队资料，新人带教要做什么？', history: [] }
  const linked = { ...training, documentId: 'linked-team.training' }
  const title = '新人带教要点'
  const paragraph = training.text
  for (const raw of [
    null,
    [],
    { title },
    { title: '', paragraphs: [paragraph] },
    { title: '　 ', paragraphs: [paragraph] },
    { title: '题'.repeat(121), paragraphs: [paragraph] },
    { title, paragraphs: paragraph },
    { title, paragraphs: [] },
    { title, paragraphs: ['　 '] },
    { title, paragraphs: [42] },
    { title, paragraphs: Array.from({ length: 9 }, () => paragraph) },
    { title, paragraphs: ['段'.repeat(3_000), '段'.repeat(3_001)] },
    { title, paragraphs: [paragraph], kind: 'answered', referenceIds: ['fabricated-ref'] },
  ]) {
    const agent = createAcademicAgent({
      search: () => [linked],
      model: { async generate(request) { assertComposeSchema(request); return raw } },
    })
    await assert.rejects(agent.generate(input, () => assert.fail('Invalid composition must not stream'), new AbortController().signal), {
      statusCode: 502, code: 'INVALID_AGENT_RESULT', message: '回复格式暂时无法校验，请重试。',
    })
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
    await assert.rejects(agent.generate({ runId: randomUUID(), question: selectionQuestion, history: [] },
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
  const result = agent.generate({ runId: randomUUID(), question: selectionQuestion, history: [] },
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
