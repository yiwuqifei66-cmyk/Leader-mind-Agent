import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import type { ModelClient } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { AgentInput, Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'

function fixture(id: string, section: string, quote: string, scope?: object) {
  return ['---', `id: ${id}`, 'version: 1', `title: ${section}`, 'status: reviewed', 'source: 合成验收',
    ...(scope ? [`scope: ${JSON.stringify(scope)}`] : []), '---', '', `## ${section}`, '', quote].join('\n')
}

function seed(t: TestContext) {
  const db = openDatabase(':memory:')
  const knowledge = new KnowledgeStore(db)
  knowledge.importMarkdown(readFileSync(new URL('../fixtures/knowledge/consultation-review.v1.md', import.meta.url), 'utf8'))
  knowledge.importMarkdown(fixture('refund-materials', '退费材料核对', '退费前核对合同、缴费凭证和已上课记录。'))
  t.after(() => db.close())
  return { db, knowledge }
}

function session(knowledge: KnowledgeStore, model?: ModelClient) {
  const history: AgentInput['history'] = []
  let queries = 0
  const agent = createAcademicAgent({ model, chunkDelay: 0, search(_id, query, _signal, conditions) {
    queries += 1
    return knowledge.search(query, conditions).map((hit) => ({
      ...hit, referenceId: [hit.documentId, hit.version, hit.passageId].join('/'),
    }))
  } })
  return { agent, async ask(question: string) {
    queries = 0
    let text = ''
    const result = await agent.generate({ runId: randomUUID(), question, history,
      personalMemory: { version: 1, items: [{ id: 'memory', text: '私有记忆内容', kind: 'fact', scope: '通用' }] } },
    (delta) => { text += delta }, AbortSignal.timeout(5_000))
    history.push({ question, answer: { ...result, id: randomUUID(), citations: [] } })
    return { result, text, queries }
  } }
}

test('social replies, open questions, writing revisions and vague requests are routed without business retrieval', async (t) => {
  const { knowledge } = seed(t)
  let calls = 0
  const { ask } = session(knowledge, { async generate(request) {
    calls += 1
    assert.doesNotMatch(request.input, /私有记忆内容|资料片段|预约试听|教务检索/u)
    const { question, previousText } = JSON.parse(request.input)
    if (question.includes('天空')) {
      assert.equal(previousText, undefined)
      return { paragraphs: ['空气分子更容易散射短波长的蓝光。'] }
    }
    assert.match(previousText, /散射/u)
    return { paragraphs: ['简单说，蓝光在大气里更容易被散射。'] }
  } })
  const hello = await ask('你好！')
  assert.equal(hello.result.conversationMode, 'social')
  assert.equal(hello.queries, 0)
  assert.match(hello.text, /^你好/u)
  assert.equal(calls, 0)
  const generic = await ask('为什么天空是蓝色的？')
  assert.equal(generic.result.kind, 'conversation')
  assert.equal(generic.result.conversationMode, 'general')
  assert.equal(generic.queries, 0)
  assert.deepEqual(generic.result.referenceIds, [])
  assert.match(generic.text, /^空气分子/u)
  const rewrite = await ask('把上一版改短一点')
  assert.equal(rewrite.queries, 0)
  assert.equal(rewrite.result.conversationMode, 'draft')
  assert.equal(calls, 2)
  const vague = await ask('帮我处理一下。')
  assert.equal(vague.result.kind, 'needs_more_info')
  assert.match(vague.result.followUp ?? '', /哪件事/u)
  assert.equal(vague.queries, 0)
  const orphan = await ask('武汉校区')
  assert.equal(orphan.result.kind, 'needs_more_info')
  assert.equal(orphan.queries, 0)
  const local = await session(knowledge).ask('为什么天空是蓝色的？')
  assert.equal(local.result.kind, 'conversation')
  assert.match(local.text, /本地规则模式/u)
  assert.equal(local.queries, 0)
})

test('trial answers give a safe draft and cited preparation before the next condition, then resume after small talk', async (t) => {
  const { knowledge } = seed(t)
  const campus = { kind: 'specific', names: ['武汉校区'] }
  knowledge.importMarkdown(fixture('trial-online', '预约试听审批', '可以直接安排试听。', { campus, format: 'online' }))
  knowledge.importMarkdown(fixture('trial-offline', '预约试听审批', '审批通过后方可安排试听。', { campus, format: 'offline' }))
  const { ask } = session(knowledge)
  const draftOnly = await ask('家长想周末试听，我怎么回？')
  assert.equal(draftOnly.result.conversationMode, 'draft')
  assert.match(draftOnly.text, /核对周末可预约/u)
  assert.equal(draftOnly.queries, 0)
  const partial = await ask('家长想约线上试听，能直接排吗？我怎么回？')
  assert.equal(partial.result.kind, 'needs_more_info')
  assert.match(partial.result.steps[0] ?? '', /回复草稿.*确认后/u)
  assert.ok(partial.result.referenceIds.includes('consultation-review/1/p1'))
  assert.deepEqual(partial.result.clarifications?.map(({ id }) => id), ['campus'])
  assert.ok(partial.text.indexOf('回复草稿') < partial.text.indexOf('请补充这次'))
  assert.equal((await ask('谢谢')).result.conversationMode, 'social')
  const online = await ask('武汉校区，线上')
  assert.equal(online.result.title, '试听可直接安排')
  assert.deepEqual(online.result.referenceIds.filter((id) => id.startsWith('trial-')), ['trial-online/1/p1'])
  const offline = await ask('改线下')
  assert.equal(offline.result.title, '试听安排前需要审批')
  assert.deepEqual(offline.result.referenceIds.filter((id) => id.startsWith('trial-')), ['trial-offline/1/p1'])
  assert.match(offline.text, /由线上改为线下/u)
  const newTopic = await ask('退费要核对哪些材料？')
  assert.equal(newTopic.result.kind, 'answered')
  assert.deepEqual(newTopic.result.referenceIds, ['refund-materials/1/p1'])
})

test('a checklist format follow-up stays local and rechecks the active source', async (t) => {
  const { knowledge } = seed(t)
  let modelCalls = 0
  const { ask } = session(knowledge, { async generate() {
    modelCalls += 1
    return { paragraphs: ['普通回复。'] }
  } })
  const original = await ask('预约试听前要核对什么？')
  assert.deepEqual(original.result.referenceIds, ['consultation-review/1/p1'])
  assert.equal(original.result.deliverable?.kind, 'checklist')
  knowledge.importMarkdown(readFileSync(new URL('../fixtures/knowledge/consultation-review.v2.md', import.meta.url), 'utf8'))
  const followed = await ask('这份不能直接发给顾问。请给我一份空白核对表，每项单独一行，留出填写空位。不要把免责声明写成步骤。')
  assert.deepEqual(followed.result.deliverable, original.result.deliverable)
  assert.deepEqual(followed.result.referenceIds, ['consultation-review/2/p1'])
  assert.ok(followed.queries > 0)
  assert.match(followed.result.notices?.[0] ?? '', /脱敏演示资料/u)
  assert.doesNotMatch(followed.text, /脱敏演示资料/u)
  assert.deepEqual((await ask('把刚才的预约前核对表每项改成单独一行')).result.referenceIds, ['consultation-review/2/p1'])
  assert.deepEqual((await ask('给我一张表')).result.referenceIds, ['consultation-review/2/p1'])
  assert.equal(modelCalls, 0)

  assert.equal((await ask('这笔退费到账了吗？')).result.kind, 'needs_verification')
  assert.equal((await ask('给我一张表')).result.kind, 'conversation')
  assert.equal(modelCalls, 1)
})

test('unknown trial details receive conditional evidence and can be supplied later', async (t) => {
  const { knowledge } = seed(t)
  knowledge.importMarkdown(fixture('trial-offline', '预约试听审批', '审批通过后方可安排试听。',
    { campus: { kind: 'all' }, format: 'offline' }))
  const { ask } = session(knowledge)
  const pending = await ask('试听能直接排吗？')
  assert.deepEqual(pending.result.clarifications?.map(({ id }) => id), ['online', 'offline'])
  const unknown = await ask('我不清楚。')
  assert.equal(unknown.result.kind, 'insufficient')
  assert.equal(unknown.result.followUp, undefined)
  assert.match(unknown.text, /如果是线下试听.*审批通过后方可安排试听/u)
  assert.ok(unknown.result.referenceIds.includes('trial-offline/1/p1'))
  const later = await ask('武汉校区，线下')
  assert.equal(later.result.title, '试听安排前需要审批')
})

test('a booking status question can replace the pending cancellation or reschedule choice', async (t) => {
  const { knowledge } = seed(t)
  const { ask } = session(knowledge)
  const pending = await ask('家长说之前订的试听赶不过来了，我应该怎么回？')
  assert.equal(pending.result.kind, 'needs_more_info')
  assert.deepEqual(pending.result.clarifications?.map(({ id }) => id), ['appointment-reschedule', 'appointment-cancel'])
  const status = await ask('已经改约好了吗？')
  assert.equal(status.result.kind, 'needs_verification')
  assert.match(status.text, /试听预约记录/u)
  assert.equal(status.queries, 0)
  assert.deepEqual(status.result.referenceIds, [])
})

test('a broad trial rule does not hide a scoped clause that could change the decision', async (t) => {
  const { knowledge } = seed(t)
  knowledge.importMarkdown(fixture('general-trial', '试听审批', '可以直接安排试听。',
    { campus: { kind: 'all' }, format: 'any' }))
  knowledge.importMarkdown(fixture('offline-trial', '试听审批', '审批通过后方可安排试听。',
    { campus: { kind: 'all' }, format: 'offline' }))
  const { ask } = session(knowledge)
  const pending = await ask('试听能直接排吗？')
  assert.equal(pending.result.kind, 'needs_more_info')
  assert.deepEqual(pending.result.clarifications?.map(({ id }) => id), ['online', 'offline'])
  assert.doesNotMatch(pending.text, /可以直接安排/u)
  const yes = await ask('线上')
  assert.equal(yes.result.kind, 'answered')
  assert.ok(yes.result.referenceIds.includes('general-trial/1/p1'))
})

test('refund asks for the stage of a concrete case while actual status bypasses the knowledge base', async (t) => {
  const { knowledge } = seed(t)
  const { ask } = session(knowledge)
  const refund = await ask('家长说想退费，这单怎么处理？')
  assert.equal(refund.result.kind, 'needs_more_info')
  assert.match(refund.result.followUp ?? '', /已经提交申请/u)
  assert.ok(refund.result.referenceIds.includes('refund-materials/1/p1'))
  const submitted = await ask('已经提交申请')
  assert.equal(submitted.result.kind, 'insufficient')
  assert.equal(submitted.result.followUp, undefined)
  assert.match(submitted.text, /核对申请、审批和处理记录/u)
  const actual = await ask('这笔退费到账了吗？')
  assert.equal(actual.result.kind, 'needs_verification')
  assert.equal(actual.queries, 0)
  assert.deepEqual(actual.result.referenceIds, [])
})

test('new conversation answers survive real SSE and history, and malformed model output never streams', async (t) => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, chunkDelay: 0, model: { async generate(request) {
    return request.input.includes('无效输出') ? { paragraphs: [], extra: true } : { paragraphs: ['通用回答第一段。', '第二段。'] }
  } } })
  t.after(async () => { await app.close(); db.close() })
  const opened = await app.inject({ method: 'POST', url: '/api/workbench/session' })
  const headers = { cookie: String(opened.headers['set-cookie']).split(';')[0] }
  const conversation = `/api/conversations/${randomUUID()}`
  await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: conversation.split('/').at(-1) } })
  async function ask(question: string) {
    const response = await app.inject({ method: 'POST', url: `${conversation}/messages`, headers,
      payload: { question, requestId: randomUUID() } })
    assert.equal(response.statusCode, 202, response.body)
    const { runId } = response.json<Submission>()
    const streamUrl = `/api/runs/${runId}/events`
    const stream = await app.inject({ url: streamUrl, headers })
    const run = (await app.inject({ url: `/api/runs/${runId}`, headers })).json<Run>()
    return { run, stream, streamUrl }
  }
  const ok = await ask('为什么天空是蓝色的？')
  assert.match(ok.stream.body, /event: delta/u)
  assert.match(ok.stream.body, /event: final/u)
  assert.equal(ok.run.text, '通用回答第一段。\n\n第二段。')
  assert.deepEqual(ok.run.answer?.citations, [])
  const reconnect = await app.inject({ url: ok.streamUrl, headers: { ...headers, 'last-event-id': '1' } })
  assert.match(reconnect.body, /event: snapshot/u)
  assert.match(reconnect.body, /"conversationMode":"general"/u)
  const history = await app.inject({ url: conversation, headers })
  assert.deepEqual(history.json().exchanges[0].run.answer, ok.run.answer)
  const failed = await ask('无效输出')
  assert.equal(failed.run.status, 'failed')
  assert.equal(failed.run.error?.code, 'INVALID_AGENT_RESULT')
  assert.doesNotMatch(failed.stream.body, /event: delta/u)

  const revision = await ask('把上一版改短一点，这次无效输出')
  assert.equal(revision.run.status, 'failed')
  assert.equal(revision.run.error?.code, 'INVALID_AGENT_RESULT')
  assert.match(revision.run.error?.message ?? '', /这次没能改成你要的格式/u)
  assert.doesNotMatch(revision.stream.body, /event: delta/u)
  const afterFailure = await app.inject({ url: conversation, headers })
  assert.deepEqual(afterFailure.json().exchanges[0].run.answer, ok.run.answer)
})
