import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import type { ModelClient } from '../src/agent/model-client.js'
import type { EvidenceRanker, SearchMatch } from '../src/agent/retrieval.js'
import { createApp } from '../src/app.js'
import type { AgentInput, AgentResult, Conversation, Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { ModelCatalog } from '../src/model-catalog.js'

const sampleNotice = '以上依据含脱敏演示资料，办理时以教务确认的现行口径为准。'
const noticePattern = /脱敏演示资料|办理时以教务确认的现行口径为准/u
const handoffQuestion = '试听交接时要记录什么？'

function sample(id: string, section: string, text: string): SearchMatch {
  return {
    documentId: id, version: '1', passageId: 'p1', referenceId: `${id}-ref`,
    title: section, section, text, status: 'sample', source: '合成验收',
  }
}

const booking = sample('booking-form', '预约试听前核实校区、形式和场次',
  '预约试听前先核实校区、线上或线下形式，以及学员可用时段。试听场次未确认时先不要预约，由对应岗位核实。已约名额以预约记录为准。')
const parentOutcome = sample('parent-outcome', '不确定课堂效果 · 报名沟通案例',
  '- 顾问示例：您最希望先看到孩子出现什么变化？\n\n- 顾问示例：如果您愿意，我先核实试听安排，请老师在试听时重点观察，结束后反馈。')
const reschedule = sample('trial-reschedule', '试听预约的时间冲突与改约',
  '改约时先核实备选场次，和家长确认后再更新预约记录。\n\n- 顾问示例：我先核对这两个时段，再和您确认。')
const trialPreparation = sample('trial-preparation', '咨询审核与预约试听', '预约试听前核对学员的学习目标和可预约时段。')
const handoff = sample('trial-handoff', '公开课与试听交接', '交接信息包含约定的试听形式与时段、尚未核实的事项和负责确认的岗位。')

type ModelPayload = {
  question: string
  passages?: { referenceId: string; quotes: string[] }[]
  observations?: { referenceId: string; excerpt: string }[]
  draftSteps?: string[]
  quotes?: string[]
  recentHistory?: { question: string; answer: string }[]
}
type ModelStage = 'classify' | 'select' | 'compose' | 'chat'

function loopPayload(fields: Record<string, unknown>) {
  return {
    action: null, query: null, campus: null, format: null, documentId: null, section: null,
    kind: null, title: null, paragraphs: null, deliverableKind: null, referenceIds: null,
    followUp: null, clarifications: null, conversationMode: null,
    ...fields,
  }
}

function mockModel(
  compose: (input: ModelPayload) => unknown = () => ({
    title: '模型改写了结论', paragraphs: ['1. 模型改写了可复制正文。'],
  }),
  misroute: 'draft' | 'general' = 'draft',
) {
  const calls: { stage: ModelStage; input: ModelPayload }[] = []
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input) as ModelPayload
      const fields = request.schema.required
      assert.ok(Array.isArray(fields), 'model requests should declare their required output fields')
      if (fields.includes('action')) {
        if (!input.observations?.length) {
          calls.push({ stage: 'select', input })
          return loopPayload({ action: 'search_knowledge', query: input.question })
        }
        calls.push({ stage: 'compose', input })
        const composed = compose({ ...input, quotes: input.observations.map(({ excerpt }) => excerpt) }) as { title?: string; paragraphs?: string[] }
        return loopPayload({
          action: 'answer',
          kind: 'answered',
          title: composed.title ?? '',
          paragraphs: composed.paragraphs ?? [],
          deliverableKind: 'steps',
          referenceIds: [input.observations[0].referenceId],
        })
      }
      if (fields.includes('route')) {
        calls.push({ stage: 'classify', input })
        return { route: misroute, scene: 'general' }
      }
      if (fields.includes('steps')) {
        calls.push({ stage: 'select', input })
        const passage = input.passages?.[0]
        assert.ok(passage?.quotes[0], 'evidence selection should receive a quotable passage')
        return { steps: [{ referenceId: passage.referenceId, quote: passage.quotes[0] }] }
      }
      if (fields.includes('title')) {
        calls.push({ stage: 'compose', input })
        return compose(input)
      }
      assert.ok(fields.includes('paragraphs'), `Unexpected model request: ${JSON.stringify(fields)}`)
      calls.push({ stage: 'chat', input })
      return { paragraphs: ['模型生成的不带知识库依据的正文。'] }
    },
  }
  return { model, calls }
}

function conversation(passages: SearchMatch[], model: ModelClient, rankEvidence?: EvidenceRanker) {
  const history: AgentInput['history'] = []
  const agent = createAcademicAgent({ search: () => passages, model, chunkDelay: 0, rankEvidence })
  return async (question: string) => {
    const runId = randomUUID()
    const deltas: string[] = []
    const result = await agent.generate({ runId, question, history }, (delta) => deltas.push(delta), new AbortController().signal)
    const { referenceIds: _referenceIds, ...answer } = result
    history.push({ question, answer: { ...answer, id: runId, citations: [] } })
    return { result, streamed: deltas.join('') }
  }
}

function assertSampleNoticeOnlyInNotices(result: AgentResult, streamed: string) {
  assert.ok(result.notices?.includes(sampleNotice), 'the source notice belongs in notices')
  assert.doesNotMatch(result.steps.join('\n'), noticePattern, 'steps must stay free of source notices')
  assert.doesNotMatch(result.deliverable?.text ?? '', noticePattern, 'copyable deliverable must stay free of source notices')
  assert.doesNotMatch(streamed, noticePattern, 'source notices should stay outside the streamed conclusion and body')
}

test('model-enabled appointment checklist and its format follow-up stay ready to copy', async () => {
  const { model, calls } = mockModel()
  const ask = conversation([booking], model)
  const fields = ['校区：', '形式：线上 / 线下', '可用时段：', '场次：未确认，先不要约', '已约名额：以预约记录为准']
  for (const question of [
    '预约试听前要核对什么？',
    '这份不能直接发给顾问。请给我一份空白核对表，每项单独一行，留出填写空位。不要把免责声明写成步骤。',
  ]) {
    const { result, streamed } = await ask(question)
    assert.deepEqual(calls, [], `Checklist must bypass model routing and rewriting: ${question}`)
    assert.equal(result.kind, 'answered', question)
    assert.equal(result.conclusion, '预约前核对表（空白）', question)
    assert.deepEqual(result.deliverable, { kind: 'checklist', text: fields.join('\n') }, question)
    assert.deepEqual(result.steps, fields, question)
    assert.deepEqual(result.referenceIds, [booking.referenceId], question)
    assertSampleNoticeOnlyInNotices(result, streamed)
  }
})

test('model-enabled WeChat reply contains only the one sendable parent paragraph', async () => {
  const { model, calls } = mockModel()
  const { result, streamed } = await conversation([parentOutcome], model)(
    '家长说不知道学了以后效果怎么样，我下一句怎么回？给我一句能直接发到微信的。',
  )
  const expected = '您最希望先看到什么变化？是更愿意开口，还是能把一段内容说完整？如果您愿意，我先看试听时间，请老师试听时重点看这一点，结束后把孩子的表现反馈给您。'
  assert.deepEqual(calls, [], 'a fixed parent reply must bypass model routing and rewriting')
  assert.equal(result.kind, 'answered')
  assert.ok(result.conclusion, 'the conclusion should be separate from the sendable text')
  assert.deepEqual(result.deliverable, { kind: 'parent_message', text: expected })
  assert.deepEqual(result.steps, [expected])
  assert.deepEqual(result.referenceIds, [parentOutcome.referenceId])
  assertSampleNoticeOnlyInNotices(result, streamed)

  const fixedDraft = await conversation([], model)('家长想周末试听，我怎么回？')
  assert.equal(fixedDraft.result.conversationMode, 'draft')
  assert.match(fixedDraft.streamed, /先帮您核对周末可预约的试听时段.*确认后/u)
  assert.deepEqual(calls, [], 'the existing fixed trial reply must bypass classification and free writing')
})

test('model-enabled trial judgment asks only for campus, then leads with missing approval and availability', async () => {
  const { model, calls } = mockModel()
  const ask = conversation([reschedule, trialPreparation], model)
  const pending = await ask('家长在外地，孩子只有周日上午有空。线上试听能直接安排吗？能或不能请先说结论，缺什么就列出要补的信息。')
  assert.deepEqual(calls, [], 'the campus clarification must not call the model even with a reference')
  assert.equal(pending.result.kind, 'needs_more_info')
  assert.deepEqual(pending.result.referenceIds, [trialPreparation.referenceId])
  assert.equal(pending.result.followUp, '请补充这次试听适用的校区。')
  assert.deepEqual(pending.result.clarifications?.map(({ id }) => id), ['campus'])
  assert.doesNotMatch(pending.streamed, /试听预约记录|线上还是线下|改约|顾问示例/u)

  const { result, streamed } = await ask('校区：浦东')
  assert.deepEqual(calls, [], 'the missing-rule judgment must not call the model even with a reference')
  assert.equal(result.kind, 'insufficient')
  assert.equal(result.conclusion, '目前无法确认浦东线上试听能否直接安排')
  assert.equal(streamed.split('\n')[0], result.conclusion)
  assert.match(result.steps[0] ?? '', /浦东线上试听.*现行审批口径.*浦东校区教务核实/u)
  assert.match(result.steps[1] ?? '', /周日上午.*场次.*看不到.*浦东校区教务查档期/u)
  assert.deepEqual(result.deliverable, { kind: 'steps', text: result.steps.join('\n') })
  assert.doesNotMatch(streamed, /改约|顾问示例|两个时段|试听预约记录/u)
  assertSampleNoticeOnlyInNotices(result, streamed)
})

test('a cited positive trial-rule judgment also bypasses model rewriting', async () => {
  const { model, calls } = mockModel()
  const reviewed: SearchMatch = {
    ...sample('pudong-online', '线上试听审批', '线上试听无需先审批，可直接安排。'),
    status: 'reviewed', scope: { campus: { kind: 'specific', names: ['浦东校区'] }, format: 'online' },
  }
  const { result, streamed } = await conversation([reviewed], model)('浦东校区线上试听能直接安排吗？')
  assert.deepEqual(calls, [], 'trial_rule is protected even when the result is answered with citations')
  assert.equal(result.kind, 'answered')
  assert.equal(result.conclusion, '试听可直接安排')
  assert.equal(streamed.split('\n')[0], result.conclusion)
  assert.deepEqual(result.referenceIds, [reviewed.referenceId])
  assert.deepEqual(result.deliverable, { kind: 'steps', text: reviewed.text })
})

test('model-enabled refund progress and payment questions point to the actual record without claiming a status', async () => {
  const { model, calls } = mockModel()
  const { result, streamed } = await conversation([], model)('浦东校区这位学员上周试听的退款到哪一步了？今天能不能到账？')
  assert.deepEqual(calls, [], 'actual refund status must bypass model routing and rewriting')
  assert.equal(result.kind, 'needs_verification')
  assert.match(result.conclusion ?? '', /^目前无法确认.*看不到今天能否到账/u)
  assert.equal(streamed.split('\n')[0], result.conclusion)
  assert.equal(result.deliverable?.kind, 'steps')
  assert.match(result.deliverable.text, /退款申请及审批记录.*该学员这一笔.*当前节点和更新时间/u)
  assert.doesNotMatch(streamed, /已到账|今天(?:能|会|不能|不会)到账|预计|承诺/u)
  assert.deepEqual(result.referenceIds, [])
})

test('explicit procedure questions stay grounded when a classifier would prefer draft or general', async () => {
  const enrollment = sample('enrollment', '发报名方式前确认报名信息', '发报名链接前核对课程、课时、上课时间及费用。')
  const review = sample('review-procedure', '咨询审核和公开课审核的区别', '咨询审核核对报名意向，公开课审核查验入场资格。')
  for (const [misroute, evidence, question, expected] of [
    ['draft', enrollment, '发报名链接前要核对哪些材料？我应该怎么回家长？', /课程.*课时.*上课时间.*费用/u],
    ['general', review, '咨询审核和公开课审核分别要核对什么？我应该怎么回复家长？', /咨询审核.*报名意向.*公开课审核.*入场资格/u],
  ] as const) {
    const { model, calls } = mockModel((input) => ({ title: evidence.title, paragraphs: input.quotes }), misroute)
    const { result } = await conversation([evidence], model)(question)
    assert.ok(!calls.some(({ stage }) => stage === 'classify' || stage === 'chat'),
      `An explicit procedure question must not be sent to ${misroute}: ${question}`)
    assert.equal(result.kind, 'answered', question)
    assert.deepEqual(result.referenceIds, [evidence.referenceId], question)
    assert.match(result.deliverable?.text ?? '', expected, question)
  }
})

test('appointment-change clarification and its reply retain the business context with a model enabled', async () => {
  const { model, calls } = mockModel((input) => ({ title: '核对改约安排', paragraphs: input.draftSteps }))
  const ask = conversation([reschedule], model, (matches) => [...matches])
  const pending = await ask('家长说之前订的试听这回赶不过来，我应该怎么回？')
  assert.deepEqual(calls, [], 'first distinguish cancellation from rescheduling without the model')
  assert.equal(pending.result.kind, 'needs_more_info')
  assert.match(pending.result.followUp ?? '', /取消这次试听，还是想改期/u)
  const confirmed = await ask('不取消，改到周日上午。')
  assert.ok(!calls.some(({ stage }) => stage === 'classify' || stage === 'chat'), 'keep the rescheduling follow-up on the business route')
  assert.equal(confirmed.result.kind, 'answered')
  assert.deepEqual(confirmed.result.referenceIds, [reschedule.referenceId])
  assert.match(confirmed.result.deliverable?.text ?? '', /周日上午.*备选.*核实.*场次.*确认后再更新预约记录/u)

  const direct = await conversation([reschedule], model)('试听想改到周日上午，我怎么回复家长？')
  assert.equal(direct.result.kind, 'answered', 'an explicit reschedule with a writing request still uses business retrieval')
  assert.deepEqual(direct.result.referenceIds, [reschedule.referenceId])
  assert.ok(!calls.some(({ stage }) => stage === 'classify' || stage === 'chat'))
})

test('an ordinary cited method answer still uses the model while keeping its three sections separate', async () => {
  const title = '试听交接先记下关键信息'
  const steps = ['记下已经约定的试听形式和时段。', '把待核实事项交给负责确认的岗位。']
  const { model, calls } = mockModel(() => ({ title, paragraphs: steps }))
  const { result, streamed } = await conversation([handoff], model)(handoffQuestion)
  assert.deepEqual(calls.map(({ stage }) => stage), ['select', 'compose'], 'ordinary sourced method answers must still compose')
  assert.equal(result.kind, 'answered')
  assert.equal(result.conclusion, title)
  assert.deepEqual(result.deliverable, { kind: 'steps', text: steps.join('\n') })
  assert.deepEqual(result.steps, steps)
  assert.deepEqual(result.referenceIds, [handoff.referenceId])
  assert.deepEqual(result.excerpts, [{ referenceId: handoff.referenceId, quote: handoff.text }])
  assert.equal(streamed, [title, ...steps].join('\n\n'))
  assertSampleNoticeOnlyInNotices(result, streamed)
})

test('a composed method answer can ask one follow-up for missing campus information instead of hedging in the steps', async () => {
  const title = '试听交接先记下关键信息'
  const steps = ['记下已经约定的试听形式和时段。', '把需要确认的事项交给负责确认的岗位。']
  const question = '请补充这次试听适用的校区。'
  const { model, calls } = mockModel(() => ({ title, paragraphs: steps, followUp: question }))
  const { result } = await conversation([handoff], model)(handoffQuestion)
  assert.deepEqual(calls.map(({ stage }) => stage), ['select', 'compose'])
  assert.equal(result.kind, 'answered')
  assert.equal(result.followUp, question)
  assert.deepEqual(result.steps, steps)
  assert.deepEqual(result.referenceIds, [handoff.referenceId])
})

test('a composed method answer that copies the source notice into the body fails before delivery', async () => {
  const { model, calls } = mockModel(() => ({
    title: '试听交接的记录要点', paragraphs: [`${handoff.text}${sampleNotice}`],
  }))
  const agent = createAcademicAgent({ search: () => [handoff], model, chunkDelay: 0 })
  const deltas: string[] = []
  await assert.rejects(
    agent.generate({ question: handoffQuestion, runId: randomUUID(), history: [] },
      (delta) => deltas.push(delta), new AbortController().signal),
    { code: 'INVALID_AGENT_RESULT' },
    'a validly shaped compose response may not put a source notice in the deliverable',
  )
  assert.deepEqual(calls.map(({ stage }) => stage), ['select', 'compose'])
  assert.deepEqual(deltas, [], 'invalid composition must not stream partial content')
})

test('retrying a historical model failure after a newer message retains its position, earlier context and original model', async (t) => {
  const earlierQuestion = '试听交接需要记下哪些内容？'
  const laterQuestion = '试听交接后还要记录哪些事项？'
  const defaultModel = mockModel((input) => ({ title: '试听交接时的记录', paragraphs: input.quotes }))
  const retryTitle = '重试后的试听交接要点'
  let failComposition = true
  const originalModel = mockModel((input) => ({ title: retryTitle, paragraphs: failComposition ? [] : input.quotes }))
  const db = openDatabase(':memory:')
  const models = new ModelCatalog([
    { id: 'default-model', label: '默认测试模型', client: defaultModel.model },
    { id: 'original-model', label: '原测试模型', client: originalModel.model },
  ])
  const app = createApp({ db, models, chunkDelay: 0 })
  t.after(async () => {
    await app.close()
    db.close()
  })
  new KnowledgeStore(db).importMarkdown(readFileSync(new URL('../fixtures/knowledge/consultation-review.v1.md', import.meta.url), 'utf8'))
  const session = await app.inject({ method: 'POST', url: '/api/workbench/session' })
  assert.equal(session.statusCode, 200)
  const cookie = String(session.headers['set-cookie']).split(';')[0]
  assert.match(cookie ?? '', /^leader_session=/u)
  const headers = { cookie }
  const conversationId = randomUUID()
  const url = `/api/conversations/${conversationId}`
  assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: conversationId } })).statusCode, 200)

  async function finished(runId: string): Promise<Run> {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const response = await app.inject({ url: `/api/runs/${runId}`, headers })
      assert.equal(response.statusCode, 200)
      const run = response.json<Run>()
      if (run.status !== 'running') return run
      await delay(10)
    }
    assert.fail(`Run ${runId} did not reach a terminal state`)
  }

  async function submit(question: string, modelId: string) {
    const response = await app.inject({
      method: 'POST', url: `${url}/messages`, headers, payload: { requestId: randomUUID(), question, modelId },
    })
    assert.equal(response.statusCode, 202)
    return finished(response.json<Submission>().runId)
  }

  const earlier = await submit(earlierQuestion, 'default-model')
  assert.equal(earlier.status, 'completed')
  const failed = await submit(handoffQuestion, 'original-model')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error?.code, 'INVALID_AGENT_RESULT')
  assert.equal(failed.modelId, 'original-model')
  assert.equal(failed.text, '')
  const later = await submit(laterQuestion, 'default-model')
  assert.equal(later.status, 'completed')

  failComposition = false
  const retry = await app.inject({ method: 'POST', url: `/api/runs/${failed.id}/retry`, headers })
  assert.equal(retry.statusCode, 202, 'a newer completed message must not block retry of the historical failure')
  const retried = await finished(retry.json<Submission>().runId)
  assert.notEqual(retried.id, failed.id, 'retry creates a new run')
  assert.equal(retried.messageId, failed.messageId, 'retry stays on the original message')
  assert.equal(retried.status, 'completed')
  assert.equal(retried.modelId, 'original-model', 'retry must use the original selection instead of the current default')
  assert.equal(retried.answer?.conclusion, retryTitle)
  assert.ok(retried.answer?.citations.length)

  const originalCompositions = originalModel.calls.filter(({ stage }) => stage === 'compose').map(({ input }) => input)
  assert.deepEqual(originalCompositions.map(({ question }) => question), [handoffQuestion, handoffQuestion])
  const earlierContext = originalCompositions[0]?.recentHistory
  assert.deepEqual(earlierContext?.map(({ question }) => question), [earlierQuestion])
  assert.match(earlierContext?.[0]?.answer ?? '', /试听交接时的记录/u)
  assert.deepEqual(originalCompositions[1]?.recentHistory, earlierContext, 'retry must use only the context before the failed message')
  assert.deepEqual(defaultModel.calls.filter(({ stage }) => stage === 'compose').map(({ input }) => input.question),
    [earlierQuestion, laterQuestion], 'the default model must not handle the retry')

  const response = await app.inject({ url, headers })
  assert.equal(response.statusCode, 200)
  const exchanges = response.json<Conversation>().exchanges
  assert.deepEqual(exchanges.map(({ id }) => id), [earlier.messageId, failed.messageId, later.messageId])
  assert.deepEqual(exchanges.map(({ run }) => run), [earlier, retried, later])
})
