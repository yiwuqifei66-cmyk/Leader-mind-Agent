import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createApp } from '../src/app.js'
import type { AgentAdapter, Citation, Conversation, Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { createDeepSeekModel, deepSeekModelIds } from '../src/deepseek-model.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { ModelCatalog } from '../src/model-catalog.js'
import type { MemoryExtractor } from '../src/personal-memory.js'
import { WorkbenchStore } from '../src/workbench-store.js'

type App = ReturnType<typeof createApp>
const question = '学员来咨询，预约试听前要核对什么？'

function sample(version: 1 | 2): string {
  return readFileSync(new URL(`../fixtures/knowledge/consultation-review.v${version}.md`, import.meta.url), 'utf8')
}

async function newSession(app: App): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/api/workbench/session' })
  assert.equal(response.statusCode, 200)
  const header = response.headers['set-cookie']
  assert.equal(typeof header, 'string')
  assert.match(String(header), /HttpOnly/i)
  assert.match(String(header), /SameSite=Strict/i)
  const firstPair = String(header).split(';')[0]
  assert.match(firstPair ?? '', /^leader_session=[A-Za-z0-9_-]{43}$/)
  return firstPair!
}

async function newConversation(app: App, cookie: string): Promise<string> {
  const id = randomUUID()
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie }, payload: { id } })
  assert.equal(response.statusCode, 200)
  assert.equal(response.json<Conversation>().id, id)
  return id
}

async function submit(app: App, cookie: string, conversationId: string, requestId = randomUUID(), prompt = question, modelId?: string) {
  return app.inject({
    method: 'POST', url: `/api/conversations/${conversationId}/messages`, headers: { cookie },
    payload: { requestId, question: prompt, ...(modelId ? { modelId } : {}) },
  })
}

async function getRun(app: App, cookie: string, runId: string) {
  const response = await app.inject({ url: `/api/runs/${runId}`, headers: { cookie } })
  assert.equal(response.statusCode, 200)
  return response.json<Run>()
}

async function untilFinished(app: App, cookie: string, runId: string): Promise<Run> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const run = await getRun(app, cookie, runId)
    if (run.status !== 'running') return run
    await delay(10)
  }
  assert.fail('The run did not reach a terminal state')
}

function previewPath({ documentId, version, passageId }: Citation): string {
  return `/api/knowledge/${documentId}/preview?${new URLSearchParams({ version, passageId })}`
}

test('routes DeepSeek per message, keeps the selected model on retries, and never falls back on model failure', async () => {
  const db = openDatabase(':memory:')
  const key = 'synthetic-deepseek-key'
  const modelQuestion = '试听交接时要记录什么？'
  const composedTitle = '试听交接的记录要点'
  const calls: { modelId: string; fields: string[] }[] = []
  const loopFields = [
    'action', 'query', 'campus', 'format', 'documentId', 'section',
    'kind', 'title', 'paragraphs', 'deliverableKind', 'referenceIds',
    'followUp', 'conversationMode',
  ]
  const loopCall = (modelId: string) => ({ modelId, fields: loopFields })
  const loopPayload = (extra: Record<string, unknown>) => ({
    action: null, query: null, campus: null, format: null, documentId: null, section: null,
    kind: null, title: null, paragraphs: null, deliverableKind: null, referenceIds: null,
    followUp: null, clarifications: null, conversationMode: null,
    ...extra,
  })
  let failPro = false
  const models = new ModelCatalog(deepSeekModelIds.map((id) => ({
    id,
    label: id,
    client: createDeepSeekModel(id, key, async (url, init) => {
      assert.equal(String(url), 'https://api.deepseek.com/responses')
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${key}`)
      assert.equal(init?.redirect, 'error')
      const request = JSON.parse(String(init?.body))
      assert.equal(request.model, id)
      assert.equal(request.text.format.type, 'json_schema')
      assert.equal(request.stream, true)
      const { schema } = request.text.format
      const fields = Object.keys(schema.properties)
      calls.push({ modelId: id, fields })
      assert.equal(schema.additionalProperties, false)
      assert.deepEqual(schema.required, fields)
      if (id === 'deepseek-v4-pro' && failPro) {
        return new Response(`provider failure including ${key}`, { status: 503 })
      }
      const input = JSON.parse(request.input)
      let output: unknown
      if ('action' in schema.properties) {
        output = input.observations?.length
          ? loopPayload({
            action: 'answer', kind: 'answered', title: composedTitle,
            paragraphs: [input.observations[0].excerpt], deliverableKind: 'steps',
            referenceIds: [input.observations[0].referenceId],
          })
          : loopPayload({ action: 'search_knowledge', query: input.question })
      } else if ('title' in schema.properties && 'paragraphs' in schema.properties) {
        output = { title: composedTitle, paragraphs: input.quotes }
      } else {
        assert.deepEqual(fields, ['steps'])
        const { referenceId, quotes } = input.passages[0]
        output = { steps: [{ referenceId, quote: quotes[0] }] }
      }
      return Response.json({
        status: 'completed',
        output: [
          { type: 'reasoning', content: [] },
          { type: 'message', role: 'assistant', status: 'completed', content: [{
            type: 'output_text', text: JSON.stringify(output),
          }] },
        ],
      })
    }),
  })))
  let app = createApp({ db, models, chunkDelay: 0 })
  try {
    new KnowledgeStore(db).importMarkdown(sample(1))
    assert.equal((await app.inject({ url: '/api/workbench/models' })).statusCode, 404)
    const cookie = await newSession(app)
    const list = await app.inject({ url: '/api/workbench/models', headers: { cookie } })
    assert.deepEqual(list.json(), {
      webSearchAvailable: false,
      defaultModelId: 'deepseek-flash',
      models: [
        { id: 'deepseek-flash', label: 'deepseek-flash', supportsImage: true },
        { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro' },
        { id: 'local-rules', label: '本地规则' },
      ],
    })

    const id = await newConversation(app, cookie)
    const flash = (await submit(app, cookie, id, randomUUID(), modelQuestion)).json<Submission>()
    const flashRun = await untilFinished(app, cookie, flash.runId)
    assert.equal(flashRun.modelId, 'deepseek-flash')
    assert.equal(flashRun.answer?.title, composedTitle)
    assert.ok(flashRun.answer?.citations[0])

    const requestId = randomUUID()
    failPro = true
    const pro = (await submit(app, cookie, id, requestId, modelQuestion, 'deepseek-v4-pro')).json<Submission>()
    const failure = await untilFinished(app, cookie, pro.runId)
    assert.equal(failure.status, 'failed')
    assert.equal(failure.modelId, 'deepseek-v4-pro')
    assert.ok(!JSON.stringify(failure).includes(key))

    const duplicate = await submit(app, cookie, id, requestId, modelQuestion, 'deepseek-v4-pro')
    assert.deepEqual(duplicate.json(), pro)
    const conflict = await submit(app, cookie, id, requestId, modelQuestion, 'deepseek-flash')
    assert.equal(conflict.statusCode, 409)
    assert.equal(conflict.json().error.code, 'REQUEST_CONFLICT')
    const initialCalls = [loopCall('deepseek-flash'), loopCall('deepseek-flash'), loopCall('deepseek-v4-pro')]
    assert.deepEqual(calls, initialCalls)

    failPro = false
    const retryPath = `/api/runs/${pro.runId}/retry`
    const retry = await app.inject({ url: retryPath, method: 'POST', headers: { cookie } })
    assert.equal(retry.statusCode, 202)
    const retried = await untilFinished(app, cookie, retry.json<Submission>().runId)
    assert.equal(retried.status, 'completed')
    assert.equal(retried.modelId, 'deepseek-v4-pro')
    assert.equal(retried.answer?.title, composedTitle)
    const citation = retried.answer?.citations[0]
    assert.ok(citation)
    assert.equal((await app.inject({ url: previewPath(citation), headers: { cookie } })).statusCode, 200)

    failPro = true
    const secondId = randomUUID()
    const oldPro = (await submit(app, cookie, id, secondId, modelQuestion, 'deepseek-v4-pro')).json<Submission>()
    assert.equal((await untilFinished(app, cookie, oldPro.runId)).status, 'failed')
    await app.close()
    app = createApp({ db, chunkDelay: 0 })
    const saved = await getRun(app, cookie, oldPro.runId)
    assert.equal(saved.modelId, 'deepseek-v4-pro')
    const unavailableRetry = await app.inject({ url: `/api/runs/${oldPro.runId}/retry`, method: 'POST', headers: { cookie } })
    assert.equal(unavailableRetry.statusCode, 409)
    assert.equal(unavailableRetry.json().error.code, 'MODEL_UNAVAILABLE')
    assert.deepEqual((await submit(app, cookie, id, secondId, modelQuestion, 'deepseek-v4-pro')).json(), oldPro)
    assert.deepEqual(calls, [
      ...initialCalls, loopCall('deepseek-v4-pro'), loopCall('deepseek-v4-pro'), loopCall('deepseek-v4-pro'),
    ])
  } finally {
    await app.close()
    db.close()
  }
})

test('migrates old messages without inventing their historical model', async () => {
  const db = openDatabase(':memory:')
  const legacy = new WorkbenchStore(db)
  const token = 'old-session-cookie'
  const session = createHash('sha256').update(token).digest('hex')
  const id = randomUUID()
  legacy.createSession(session)
  legacy.createConversation(session, id)
  const { submission } = legacy.submit(session, id, randomUUID(), question)
  legacy.fail(submission.runId, { code: 'INTERRUPTED', message: '旧记录' })
  db.exec('ALTER TABLE messages DROP COLUMN model_id')
  db.exec('ALTER TABLE messages DROP COLUMN web_search')

  const app = createApp({ db, chunkDelay: 0 })
  try {
    const run = await getRun(app, `leader_session=${token}`, submission.runId)
    assert.equal(run.modelId, undefined)
    assert.equal(run.status, 'failed')
    assert.ok(db.prepare('PRAGMA table_info(messages)').all().some((column) => column.name === 'model_id'))
    assert.equal(db.prepare('SELECT web_search FROM messages').get()?.web_search, 0)
    assert.equal(new WorkbenchStore(db).agentInput(submission.runId).webSearch, undefined)
  } finally {
    await app.close()
    db.close()
  }
})

test('isolates anonymous histories, runs, streams, previews and feedback, and deduplicates sends', async () => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, chunkDelay: 0 })
  try {
    new KnowledgeStore(db).importMarkdown(sample(1))
    const owner = await newSession(app)
    const visitor = await newSession(app)
    assert.notEqual(owner, visitor)

    const conversationId = await newConversation(app, owner)
    const requestId = randomUUID()
    const first = await submit(app, owner, conversationId, requestId)
    const duplicate = await submit(app, owner, conversationId, requestId)
    assert.equal(first.statusCode, 202)
    assert.equal(duplicate.statusCode, 202)
    assert.deepEqual(duplicate.json<Submission>(), first.json<Submission>())
    const conflict = await submit(app, owner, conversationId, requestId, '另一条提问')
    assert.equal(conflict.statusCode, 409)
    assert.equal(conflict.json().error.code, 'REQUEST_CONFLICT')

    const { runId } = first.json<Submission>()
    const completed = await untilFinished(app, owner, runId)
    assert.equal(completed.status, 'completed')
    const answer = completed.answer
    assert.ok(answer)
    const citation = answer.citations[0]
    assert.ok(citation)
    assert.equal(citation.version, '1')
    const ownerHistory = await app.inject({ url: `/api/conversations/${conversationId}`, headers: { cookie: owner } })
    assert.equal(ownerHistory.json<Conversation>().exchanges.length, 1)
    const otherHistory = await app.inject({ url: '/api/conversations', headers: { cookie: visitor } })
    assert.deepEqual(otherHistory.json(), { conversations: [] })
    for (const url of [
      `/api/conversations/${conversationId}`,
      `/api/runs/${runId}`,
      `/api/runs/${runId}/events`,
      previewPath(citation),
    ]) {
      assert.equal((await app.inject({ url })).statusCode, 404)
      assert.equal((await app.inject({ url, headers: { cookie: visitor } })).statusCode, 404)
    }

    const preview = await app.inject({ url: previewPath(citation), headers: { cookie: owner } })
    assert.equal(preview.statusCode, 200)
    assert.match(preview.json().text, /预约试听前/)
    const feedback = (cookie: string, reason: string) => app.inject({
      method: 'POST', url: `/api/messages/${answer.id}/feedback`, headers: { cookie }, payload: { reason },
    })
    assert.equal((await feedback(visitor, '另一会话')).statusCode, 404)
    const saved = await feedback(owner, '请核对适用校区。')
    assert.equal(saved.statusCode, 200)
    const updated = await feedback(owner, '请补充适用校区。')
    assert.deepEqual(updated.json(), saved.json())
    assert.equal(db.prepare('SELECT reason FROM feedback WHERE answer_id = ?').get(answer.id)?.reason, '请补充适用校区。')
  } finally {
    await app.close()
    db.close()
  }
})

test('uses the newly imported version for new answers and keeps the old preview attached to history', async () => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, chunkDelay: 0 })
  try {
    const knowledge = new KnowledgeStore(db)
    knowledge.importMarkdown(sample(1))
    const cookie = await newSession(app)
    const conversationId = await newConversation(app, cookie)
    const first = (await submit(app, cookie, conversationId)).json<Submission>()
    const original = await untilFinished(app, cookie, first.runId)
    const firstCitation = original.answer?.citations[0]
    assert.ok(firstCitation)
    assert.equal(firstCitation.version, '1')

    knowledge.importMarkdown(sample(2))
    const second = (await submit(app, cookie, conversationId)).json<Submission>()
    const revised = await untilFinished(app, cookie, second.runId)
    const secondCitation = revised.answer?.citations[0]
    assert.ok(secondCitation)
    assert.equal(secondCitation.version, '2')
    assert.deepEqual(revised.answer?.deliverable, {
      kind: 'checklist', text: '校区：\n形式：线上 / 线下\n场次：未确认，先不要约',
    })

    const history = await app.inject({ url: `/api/conversations/${conversationId}`, headers: { cookie } })
    assert.equal(history.statusCode, 200)
    assert.deepEqual(
      history.json<Conversation>().exchanges.map(({ run }) => run.answer?.citations[0]?.version),
      ['1', '2'],
    )
    const oldPreview = await app.inject({ url: previewPath(firstCitation), headers: { cookie } })
    const newPreview = await app.inject({ url: previewPath(secondCitation), headers: { cookie } })
    assert.equal(oldPreview.statusCode, 200)
    assert.equal(newPreview.statusCode, 200)
    assert.doesNotMatch(oldPreview.json().text, /试听待核实清单/)
    assert.match(newPreview.json().text, /试听待核实清单/)

    knowledge.withdraw(firstCitation.documentId, firstCitation.version)
    assert.equal((await app.inject({ url: previewPath(firstCitation), headers: { cookie } })).statusCode, 404)
    assert.deepEqual((await getRun(app, cookie, first.runId)).answer?.citations, [])
  } finally {
    await app.close()
    db.close()
  }
})

function readEvents(body: string) {
  return body.split('\n\n').flatMap((frame) => {
    const event = frame.match(/^event: (.+)$/m)?.[1]
    const data = frame.match(/^data: (.+)$/m)?.[1]
    return event && data ? [{ event, data: JSON.parse(data) as Run | { sequence: number; text: string } }] : []
  })
}

async function waitForHeaders(response: ServerResponse) {
  for (let attempt = 0; attempt < 100 && !response.headersSent; attempt += 1) await delay(10)
  assert.equal(response.headersSent, true)
}

test('deletes an owned conversation with its retry chain, references and attachments while retaining feedback', async (t) => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, accountLogin: true, chunkDelay: 0, attachmentLimits: { ownerBytes: 8 } })
  t.after(async () => { await app.close(); db.close() })
  new KnowledgeStore(db).importMarkdown(sample(1))

  async function register(username: string) {
    const response = await app.inject({ method: 'POST', url: '/api/auth/register',
      payload: { username, password: 'Synthetic!password-123' } })
    assert.equal(response.statusCode, 201)
    return String(response.headers['set-cookie']).split(';')[0]!
  }

  const cookie = await register('delete-owner')
  const visitor = await register('delete-visitor')
  const id = await newConversation(app, cookie)
  const remainingId = await newConversation(app, cookie)
  const url = `/api/conversations/${id}`
  const first = (await submit(app, cookie, id)).json<Submission>()
  const answer = (await untilFinished(app, cookie, first.runId)).answer
  assert.ok(answer?.citations.length)
  const feedback = await app.inject({ method: 'POST', url: `/api/messages/${answer.id}/feedback`, headers: { cookie },
    payload: { reason: '测试反馈' } })
  assert.equal(feedback.statusCode, 200)

  const upload = (conversationId: string, bytes: string) => app.inject({ method: 'POST',
    url: `/api/conversations/${conversationId}/attachments?fileName=test.txt`,
    headers: { cookie, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) })
  const attachment = await upload(id, '12345')
  assert.equal(attachment.statusCode, 201)
  const { attachmentId } = attachment.json()
  assert.equal((await upload(id, '678')).statusCode, 201)
  const blocked = await upload(remainingId, '1')
  assert.equal(blocked.statusCode, 400)
  assert.equal(blocked.json().error.code, 'ATTACHMENT_QUOTA_EXCEEDED')

  const owner = String(db.prepare('SELECT session_id FROM conversations WHERE id = ?').get(id)?.session_id)
  const store = new WorkbenchStore(db)
  const second = store.submit(owner, id, randomUUID(), '读取附件', undefined, attachmentId).submission
  store.fail(second.runId, { code: 'AGENT_FAILED', message: '模拟失败' })
  const retry = await app.inject({ method: 'POST', url: `/api/runs/${second.runId}/retry`, headers: { cookie } })
  assert.equal(retry.statusCode, 202)
  const { runId: retryId } = retry.json<Submission>()
  await untilFinished(app, cookie, retryId)
  const remembered = await app.inject({ method: 'POST', url: '/api/memory/items', headers: { cookie },
    payload: { messageId: first.messageId } })
  assert.equal(remembered.statusCode, 201)
  assert.equal(remembered.json().status, 'active')
  const script = await app.inject({ method: 'POST', url: '/api/knowledge/scripts/extract', headers: { cookie },
    payload: { messageId: first.messageId, rawText: '先核对交接时间，再把已确认的安排发给同事。' } })
  assert.equal(script.statusCode, 201)
  const scriptId = script.json().id
  const published = await app.inject({ method: 'POST', url: `/api/knowledge/scripts/drafts/${scriptId}/publish`,
    headers: { cookie }, payload: { visibility: 'personal' } })
  assert.equal(published.statusCode, 200)

  const forbidden = await app.inject({ method: 'DELETE', url, headers: { cookie: visitor } })
  assert.equal(forbidden.statusCode, 404)
  assert.equal(forbidden.json().error.code, 'NOT_FOUND')
  const crossOrigin = await app.inject({ method: 'DELETE', url, headers: { cookie, origin: 'https://other.example' } })
  assert.equal(crossOrigin.statusCode, 403)
  const before = await app.inject({ url, headers: { cookie } })
  assert.equal(before.json<Conversation>().exchanges.length, 2)
  assert.equal(db.prepare('SELECT retry_of FROM runs WHERE id = ?').get(retryId)?.retry_of, second.runId)

  db.exec(`CREATE TRIGGER conversation_delete_failure BEFORE DELETE ON conversations
    BEGIN SELECT RAISE(ABORT, 'test deletion failure'); END;`)
  assert.equal((await app.inject({ method: 'DELETE', url, headers: { cookie } })).statusCode, 500)
  assert.deepEqual((await app.inject({ url, headers: { cookie } })).json(), before.json())
  assert.ok(db.prepare('SELECT 1 FROM feedback WHERE answer_id = ?').get(answer.id))
  assert.equal((await upload(remainingId, '1')).json().error.code, 'ATTACHMENT_QUOTA_EXCEEDED')
  db.exec('DROP TRIGGER conversation_delete_failure')

  const deletion = await app.inject({ method: 'DELETE', url, headers: { cookie } })
  assert.equal(deletion.statusCode, 200)
  assert.deepEqual(deletion.json(), { deleted: true, id })
  assert.deepEqual((await app.inject({ url: '/api/conversations', headers: { cookie } })).json().conversations, [])
  for (const path of [url, `${url}/attachments/${attachmentId}`, `/api/runs/${retryId}`, previewPath(answer.citations[0]!)]) {
    assert.equal((await app.inject({ url: path, headers: { cookie } })).statusCode, 404)
  }
  const repeated = await app.inject({ method: 'DELETE', url, headers: { cookie } })
  assert.equal(repeated.statusCode, 404)
  assert.equal(repeated.json().error.code, 'NOT_FOUND')
  for (const table of ['messages', 'runs', 'run_references', 'attachments']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count, 0, table)
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM feedback').get()?.count, 1)
  const { items } = (await app.inject({ url: '/api/memory/items', headers: { cookie } })).json()
  assert.equal(items.find((item: { id: string }) => item.id === remembered.json().id)?.status, 'suspended')
  assert.equal(db.prepare('SELECT status FROM leader_script_drafts WHERE id = ?').get(scriptId)?.status, 'published')
  const scriptDocument = `/api/knowledge/documents/${published.json().publishedDocumentId}`
  assert.equal((await app.inject({ url: scriptDocument, headers: { cookie } })).json().category, 'leader_script')
  assert.equal((await upload(remainingId, '12345678')).statusCode, 201)
})

test('deleting a running conversation closes every SSE subscriber and discards late output', { timeout: 8_000 }, async (t) => {
  const db = openDatabase(':memory:')
  const started = Promise.withResolvers<AbortSignal>()
  const finish = Promise.withResolvers<void>()
  const opened = [Promise.withResolvers<ServerResponse>(), Promise.withResolvers<ServerResponse>()]
  let streamCount = 0
  const app = createApp({ db, agent: {
    async generate(_input, onDelta, signal) {
      onDelta('未写入的回复')
      started.resolve(signal)
      await finish.promise
      onDelta('删除后的迟到片段')
      return { kind: 'insufficient', title: '迟到的答复', steps: [], referenceIds: [] }
    },
  } })
  t.after(async () => { finish.resolve(); await app.close(); db.close() })
  const warning = t.mock.method(app.log, 'warn', () => {})
  app.addHook('onRequest', (request, reply, done) => {
    if (request.url.endsWith('/events')) opened[streamCount++]?.resolve(reply.raw)
    done()
  })
  const cookie = await newSession(app)
  const id = await newConversation(app, cookie)
  const { runId } = (await submit(app, cookie, id)).json<Submission>()
  const signal = await started.promise
  const streams = opened.map(() => app.inject({ url: `/api/runs/${runId}/events`, headers: { cookie } }))
  await Promise.all(opened.map(async ({ promise }) => waitForHeaders(await promise)))
  const deleted = await app.inject({ method: 'DELETE', url: `/api/conversations/${id}`, headers: { cookie } })
  assert.equal(deleted.statusCode, 200)
  assert.equal(signal.aborted, true)
  for (const stream of await Promise.all(streams)) {
    assert.equal(stream.statusCode, 200)
    assert.deepEqual(readEvents(stream.body).map(({ event }) => event), ['snapshot'])
  }
  finish.resolve()
  await delay(275)
  assert.equal(warning.mock.callCount(), 0)
  assert.equal((await app.inject({ url: `/api/runs/${runId}`, headers: { cookie } })).statusCode, 404)
})

test('deletion aborts the running memory job and clears queued work for the same conversation', { timeout: 8_000 }, async (t) => {
  const db = openDatabase(':memory:')
  const started = Promise.withResolvers<AbortSignal>()
  const unrelatedStarted = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<Awaited<ReturnType<MemoryExtractor>>>()
  const app = createApp({ db, chunkDelay: 0, memoryExtractor: async ({ messages, signal }) => {
    if (messages[0]?.text === '独立提炼') {
      unrelatedStarted.resolve()
      return { summary: '', candidates: [] }
    }
    started.resolve(signal)
    return finish.promise
  } })
  t.after(async () => { finish.resolve({ summary: '', candidates: [] }); await app.close(); db.close() })
  const cookie = await newSession(app)
  const id = await newConversation(app, cookie)
  const enqueue = (payload: object) => app.inject({ method: 'POST', url: '/api/memory/jobs', headers: { cookie }, payload })
  const first = (await submit(app, cookie, id)).json<Submission>()
  await untilFinished(app, cookie, first.runId)
  const running = await enqueue({ conversationId: id })
  assert.equal(running.statusCode, 202)
  const signal = await started.promise
  const second = (await submit(app, cookie, id, randomUUID(), '以后每次先整理成清单。')).json<Submission>()
  await untilFinished(app, cookie, second.runId)
  const queued = await enqueue({ conversationId: id })
  assert.equal(queued.statusCode, 202)
  assert.notEqual(queued.json().id, running.json().id)
  assert.equal(queued.json().status, 'queued')
  const unrelated = await enqueue({ text: '独立提炼' })
  assert.equal(unrelated.statusCode, 202)

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}`, headers: { cookie } })).statusCode, 200)
  assert.equal(signal.aborted, true)
  await unrelatedStarted.promise
  finish.resolve({ summary: '迟到的提炼', candidates: [] })
  const { jobs } = (await app.inject({ url: '/api/memory/jobs', headers: { cookie } })).json()
  assert.deepEqual(jobs.map((job: { id: string }) => job.id), [unrelated.json().id])
  assert.equal(db.prepare('SELECT 1 FROM personal_memory_extractions WHERE job_id = ?').get(running.json().id), undefined)
})

test('SSE reconnect sends the stored text snapshot and never reruns the Agent', { timeout: 8_000 }, async () => {
  const firstDelta = Promise.withResolvers<void>()
  const firstDeltaSent = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const opened = [Promise.withResolvers<ServerResponse>(), Promise.withResolvers<ServerResponse>()]
  let streamCount = 0
  let attempts = 0
  const agent: AgentAdapter = {
    async generate(_input, onDelta, _signal, _onPhase, onThinking) {
      attempts += 1
      await firstDelta.promise
      onThinking?.('起始思考')
      onDelta('第一段')
      firstDeltaSent.resolve()
      await finish.promise
      onThinking?.('续'.repeat(8_000))
      onThinking?.('超出上限')
      onDelta('第二段')
      return { kind: 'insufficient', title: '资料待补', steps: ['参考步骤'], referenceIds: [] }
    },
  }
  const db = openDatabase(':memory:')
  const app = createApp({ db, agent })
  try {
    app.addHook('onRequest', (request, reply, done) => {
      if (request.url.endsWith('/events')) opened[streamCount++]?.resolve(reply.raw)
      done()
    })
    const cookie = await newSession(app)
    const conversationId = await newConversation(app, cookie)
    const { runId } = (await submit(app, cookie, conversationId)).json<Submission>()
    const subscribe = () => app.inject({ url: `/api/runs/${runId}/events`, headers: { cookie } })

    const initial = subscribe()
    const initialResponse = await opened[0]!.promise
    await waitForHeaders(initialResponse)
    firstDelta.resolve()
    await firstDeltaSent.promise
    const disconnected = assert.rejects(initial, { code: 'LIGHT_ECONNRESET' })
    initialResponse.emit('close')
    await disconnected
    assert.match(String(initialResponse.getHeader('content-type')), /^text\/event-stream/)
    const beforeReconnect = await getRun(app, cookie, runId)
    assert.equal(beforeReconnect.status, 'running')
    assert.equal(beforeReconnect.sequence, 1)
    assert.equal(beforeReconnect.text, '第一段')
    assert.equal(beforeReconnect.thinking, '起始思考')
    assert.equal(beforeReconnect.thinkingSequence, 1)

    const resumed = subscribe()
    await waitForHeaders(await opened[1]!.promise)
    finish.resolve()
    const [snapshot, thinking, delta, terminal] = readEvents((await resumed).body)
    assert.equal(snapshot?.event, 'snapshot')
    assert.equal(snapshot?.data.sequence, 1)
    assert.equal(snapshot?.data.text, '第一段')
    assert.equal(snapshot?.data.thinking, '起始思考')
    assert.equal(snapshot?.data.thinkingSequence, 1)
    assert.deepEqual(thinking, { event: 'thinking', data: { sequence: 2, text: '续'.repeat(7_996) } })
    assert.deepEqual(delta, { event: 'delta', data: { sequence: 2, text: '第二段' } })
    assert.equal(terminal?.event, 'final')
    assert.equal(terminal?.data.sequence, 3)
    assert.equal(terminal?.data.text, '第一段第二段')
    const completeThinking = '起始思考' + '续'.repeat(7_996)
    assert.equal(terminal?.data.thinking, completeThinking)
    const history = await app.inject({ url: `/api/conversations/${conversationId}`, headers: { cookie } })
    const historicRun = history.json<Conversation>().exchanges[0]?.run
    assert.equal(historicRun?.thinking, completeThinking)
    assert.doesNotMatch(JSON.stringify(historicRun?.answer), /起始思考|超出上限/u)
    assert.equal((await getRun(app, cookie, runId)).status, 'completed')
    assert.equal(attempts, 1)
  } finally {
    firstDelta.resolve()
    finish.resolve()
    await app.close()
    db.close()
  }
})

test('conversation reads the latest retries and attachment metadata in four queries', (t) => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const store = new WorkbenchStore(db)
  const owner = randomUUID()
  const id = randomUUID()
  store.createSession(owner)
  store.createConversation(owner, id)
  const firstFile = store.saveAttachment(owner, id, 'first.txt', 'text/plain', Buffer.from('first'))
  const secondFile = store.saveAttachment(owner, id, 'second.txt', 'text/plain', Buffer.from('second'))
  const unbound = store.saveAttachment(owner, id, 'unbound.txt', 'text/plain', Buffer.from('unbound'))
  const model = { resolve: () => 'example-model' }
  const first = store.submit(owner, id, randomUUID(), 'first', model, firstFile.attachmentId).submission
  store.append(first.runId, 'partial')
  store.fail(first.runId, { code: 'AGENT_FAILED', message: 'failed' })
  const retry = store.retry(owner, first.runId).submission
  store.append(retry.runId, 'retry text')
  store.complete(retry.runId, { id: randomUUID(), kind: 'insufficient', title: '待补', steps: [], citations: [] }, [])
  const second = store.submit(owner, id, randomUUID(), 'second', undefined, secondFile.attachmentId).submission
  store.fail(second.runId, { code: 'AGENT_FAILED', message: 'failed' })
  const third = store.submit(owner, id, randomUUID(), 'third').submission
  const expected = [
    { id: first.messageId, question: 'first', run: store.ownedRun(owner, retry.runId), attachment: firstFile },
    { id: second.messageId, question: 'second', run: store.ownedRun(owner, second.runId), attachment: secondFile },
    { id: third.messageId, question: 'third', run: store.ownedRun(owner, third.runId) },
  ]
  const prepare = t.mock.method(db, 'prepare')
  const conversation = store.conversation(owner, id)
  assert.deepEqual(conversation.exchanges, expected)
  assert.equal(prepare.mock.callCount(), 4)
  assert.ok(!JSON.stringify(conversation).includes(unbound.attachmentId))
})

test('run text and thinking write once per interval and once at completion while retaining delta sequence', async (t) => {
  const db = openDatabase(':memory:')
  const sent = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const write = Promise.withResolvers<void>()
  const app = createApp({ db, agent: { async generate(_input, onDelta, _signal, _onPhase, onThinking) {
    onThinking?.('推理第一段')
    for (let chunk = 0; chunk < 50; chunk += 1) onDelta('甲')
    sent.resolve()
    await finish.promise
    onThinking?.('推理第二段')
    for (let chunk = 0; chunk < 50; chunk += 1) onDelta('乙')
    return { kind: 'insufficient', title: '待补', steps: [], referenceIds: [] }
  } } })
  t.after(async () => { finish.resolve(); await app.close(); db.close() })
  const append = WorkbenchStore.prototype.append
  const writes = t.mock.method(WorkbenchStore.prototype, 'append', function (this: WorkbenchStore, ...args: Parameters<typeof append>) {
    const sequence = append.apply(this, args)
    write.resolve()
    return sequence
  })
  const cookie = await newSession(app)
  const conversationId = await newConversation(app, cookie)
  const { runId } = (await submit(app, cookie, conversationId)).json<Submission>()
  await sent.promise
  const running = await getRun(app, cookie, runId)
  assert.equal(running.text, '甲'.repeat(50))
  assert.equal(running.sequence, 50)
  assert.equal(running.thinking, '推理第一段')
  const readThinking = () => db.prepare('SELECT thinking FROM runs WHERE id = ?').get(runId)?.thinking
  await write.promise
  assert.equal(readThinking(), '推理第一段')
  assert.equal(writes.mock.callCount(), 1)
  finish.resolve()
  const final = await untilFinished(app, cookie, runId)
  assert.equal(writes.mock.callCount(), 2)
  assert.equal(final.sequence, 101)
  assert.equal(readThinking(), '推理第一段推理第二段')
  assert.equal(final.thinking, readThinking())
  const persisted = db.prepare('SELECT text, sequence FROM runs WHERE id = ?').get(runId)
  assert.equal(persisted?.text, '甲'.repeat(50) + '乙'.repeat(50))
  assert.equal(persisted?.sequence, final.sequence)
  assert.equal(final.text, persisted?.text)
})

for (const ending of ['failure', 'shutdown']) {
  test(`pending run text persists on ${ending}`, async (t) => {
    const db = openDatabase(':memory:')
    const sent = Promise.withResolvers<void>()
    const end = Promise.withResolvers<void>()
    const app = createApp({ db, agent: { async generate(_input, onDelta, _signal, _onPhase, onThinking) {
      onThinking?.('待刷盘的思考')
      onDelta('未刷盘')
      onDelta('也应保留')
      sent.resolve()
      await end.promise
      throw new Error('test failure')
    } } })
    t.after(async () => { end.resolve(); await app.close(); db.close() })
    const cookie = await newSession(app)
    const { runId } = (await submit(app, cookie, await newConversation(app, cookie))).json<Submission>()
    await sent.promise
    if (ending === 'shutdown') await app.close()
    else {
      end.resolve()
      await untilFinished(app, cookie, runId)
    }
    const row = db.prepare('SELECT status, text, sequence, thinking FROM runs WHERE id = ?').get(runId)
    assert.equal(row?.status, 'failed')
    assert.equal(row?.text, '未刷盘也应保留')
    assert.equal(row?.thinking, '待刷盘的思考')
    assert.equal(row?.sequence, 3)
  })
}

test('a reopened database preserves history and an interrupted run can be retried', async (testCase) => {
  const directory = mkdtempSync(join(tmpdir(), 'leader-workbench-'))
  const path = join(directory, 'test.sqlite')
  testCase.after(() => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true })
    rmdirSync(directory)
  })
  const token = 'prior-session-token'
  const session = createHash('sha256').update(token).digest('hex')
  const cookie = `leader_session=${token}`
  const conversationId = randomUUID()
  const initialDb = openDatabase(path)
  let previous: Submission
  let original: Submission
  try {
    const oldStore = new WorkbenchStore(initialDb)
    new KnowledgeStore(initialDb).importMarkdown(sample(1))
    oldStore.createSession(session)
    oldStore.createConversation(session, conversationId)
    previous = oldStore.submit(session, conversationId, randomUUID(), '此前的问题').submission
    oldStore.complete(previous.runId, {
      id: randomUUID(), kind: 'insufficient', title: '此前的回答', steps: ['资料待补齐'], citations: [],
    }, [])
    original = oldStore.submit(session, conversationId, randomUUID(), question).submission
    oldStore.append(original.runId, '先前的答复片段')
  } finally {
    initialDb.close()
  }

  const db = openDatabase(path)
  const app = createApp({ db, chunkDelay: 0 })
  try {
    await app.listen({ host: '127.0.0.1', port: 0 })
    assert.equal((await getRun(app, cookie, previous.runId)).answer?.title, '此前的回答')
    const interrupted = await getRun(app, cookie, original.runId)
    assert.equal(interrupted.status, 'failed')
    assert.equal(interrupted.error?.code, 'INTERRUPTED')
    assert.equal(interrupted.text, '先前的答复片段')
    const retry = () => app.inject({ method: 'POST', url: `/api/runs/${original.runId}/retry`, headers: { cookie } })
    const response = await retry()
    assert.equal(response.statusCode, 202)
    const next = response.json<Submission>()
    assert.equal(next.messageId, original.messageId)
    assert.notEqual(next.runId, original.runId)
    assert.deepEqual((await retry()).json(), next)
    assert.equal((await untilFinished(app, cookie, next.runId)).status, 'completed')
    const history = await app.inject({ url: `/api/conversations/${conversationId}`, headers: { cookie } })
    const exchanges = history.json<Conversation>().exchanges
    assert.deepEqual(exchanges.map(({ id, run }) => [id, run.id]), [[previous.messageId, previous.runId], [next.messageId, next.runId]])
  } finally {
    await app.close()
    db.close()
  }
})

test('retries a historical failed reply in place with earlier context and freshly verified citations', { timeout: 8_000 }, async () => {
  const earlierQuestion = '先记下这次咨询的背景。'
  const newTopic = '另一个话题：我要了解晨读。'
  const newTopicFinish = Promise.withResolvers<void>()
  const originalReference = Promise.withResolvers<string>()
  const retryReference = Promise.withResolvers<string>()
  const streamOpened = Promise.withResolvers<ServerResponse>()
  const agentToken = 'test-only-historical-retry-token'
  const conclusion = '先核对校区和试听形式'
  const deliverable = { kind: 'checklist' as const, text: '校区：\n形式：线上 / 线下' }
  const notices = ['以上依据含脱敏演示资料，办理时以教务确认的现行口径为准。']
  let appointmentAttempts = 0
  const db = openDatabase(':memory:')
  const app = createApp({
    db,
    agentToken,
    agent: {
      async generate(input, onDelta) {
        if (input.question === question) {
          appointmentAttempts += 1
          assert.deepEqual(input.history.map(({ question }) => question), [earlierQuestion])
          assert.equal(input.history[0]?.answer?.title, '背景已记录')
          onDelta(appointmentAttempts === 1 ? '先前草稿' : '重新核对预约资料')
          const referenceId = await (appointmentAttempts === 1 ? originalReference : retryReference).promise
          return {
            kind: 'answered', title: '预约准备', steps: ['校区：', '形式：线上 / 线下'],
            conclusion, deliverable, notices, referenceIds: [referenceId],
          }
        }
        if (input.question === newTopic) await newTopicFinish.promise
        return { kind: 'insufficient', title: input.question === newTopic ? '晨读资料待补' : '背景已记录', steps: [], referenceIds: [] }
      },
    },
  })
  try {
    app.addHook('onRequest', (request, reply, done) => {
      if (request.url.endsWith('/events')) streamOpened.resolve(reply.raw)
      done()
    })
    const knowledge = new KnowledgeStore(db)
    knowledge.importMarkdown(sample(1))
    const cookie = await newSession(app)
    const visitor = await newSession(app)
    const conversationId = await newConversation(app, cookie)
    const earlier = (await submit(app, cookie, conversationId, randomUUID(), earlierQuestion)).json<Submission>()
    assert.equal((await untilFinished(app, cookie, earlier.runId)).status, 'completed')
    const original = (await submit(app, cookie, conversationId, randomUUID(), question, 'local-rules')).json<Submission>()
    const search = async (runId: string) => {
      const response = await app.inject({
        method: 'POST', url: '/internal/knowledge/search', headers: { authorization: `Bearer ${agentToken}` },
        payload: { runId, query: question },
      })
      assert.equal(response.statusCode, 200)
      const match = response.json<{ matches: (Citation & { referenceId: string })[] }>().matches[0]
      assert.ok(match)
      return match
    }
    const stale = await search(original.runId)
    assert.equal(stale.version, '1')
    assert.equal(knowledge.withdraw(stale.documentId, stale.version), true)
    originalReference.resolve(stale.referenceId)
    assert.equal((await untilFinished(app, cookie, original.runId)).error?.code, 'UNVERIFIED_ANSWER')

    const later = (await submit(app, cookie, conversationId, randomUUID(), newTopic)).json<Submission>()
    const retry = (runId = original.runId, owner = cookie) => app.inject({
      method: 'POST', url: `/api/runs/${runId}/retry`, headers: { cookie: owner },
    })
    assert.equal((await retry(original.runId, visitor)).statusCode, 404)
    const busy = await retry()
    assert.equal(busy.statusCode, 409)
    assert.equal(busy.json().error.code, 'RUN_ACTIVE')
    newTopicFinish.resolve()
    const laterRun = await untilFinished(app, cookie, later.runId)
    assert.equal(laterRun.status, 'completed')

    knowledge.importMarkdown(sample(2))
    const response = await retry()
    assert.equal(response.statusCode, 202)
    const retried = response.json<Submission>()
    assert.equal(retried.messageId, original.messageId)
    assert.notEqual(retried.runId, original.runId)
    assert.deepEqual((await retry()).json(), retried)
    const history = async () => (await app.inject({
      url: `/api/conversations/${conversationId}`, headers: { cookie },
    })).json<Conversation>().exchanges
    const originalOrder = [earlier.messageId, original.messageId, later.messageId]
    const running = await history()
    assert.deepEqual(running.map(({ id }) => id), originalOrder)
    assert.equal(running[1]?.run.id, retried.runId)
    assert.equal(running[1]?.run.status, 'running')
    assert.equal(running[1]?.run.text, '重新核对预约资料')
    assert.deepEqual(running[2]?.run, laterRun)

    const fresh = await search(retried.runId)
    assert.equal(fresh.version, '2')
    assert.notEqual(fresh.referenceId, stale.referenceId)
    const stream = app.inject({ url: `/api/runs/${retried.runId}/events`, headers: { cookie } })
    await waitForHeaders(await streamOpened.promise)
    retryReference.resolve(fresh.referenceId)
    const terminal = readEvents((await stream).body).find(({ event }) => event === 'final')
    const completed = await untilFinished(app, cookie, retried.runId)
    assert.equal(completed.status, 'completed')
    assert.equal(completed.modelId, 'local-rules')
    assert.equal(completed.answer?.conclusion, conclusion)
    assert.deepEqual(completed.answer?.deliverable, deliverable)
    assert.deepEqual(completed.answer?.notices, notices)
    assert.deepEqual(terminal?.data, completed)
    assert.deepEqual(completed.answer?.citations.map(({ version }) => version), ['2'])
    assert.equal((await app.inject({ url: previewPath(fresh), headers: { cookie } })).statusCode, 200)
    const final = await history()
    assert.deepEqual(final.map(({ id }) => id), originalOrder)
    assert.equal(final[1]?.question, question)
    assert.deepEqual(final[1]?.run, completed)
    assert.deepEqual(final[2]?.run, laterRun)
    assert.equal(appointmentAttempts, 2)
    const completedRetry = await retry(retried.runId)
    assert.equal(completedRetry.statusCode, 409)
    assert.equal(completedRetry.json().error.code, 'NOT_RETRYABLE')
  } finally {
    newTopicFinish.resolve()
    originalReference.resolve('')
    retryReference.resolve('')
    await app.close()
    db.close()
  }
})

test('internal retrieval requires the Agent token and a live run, and publishes verified citations only at completion', { timeout: 8_000 }, async () => {
  const agentToken = 'test-only-agent-token'
  const reference = Promise.withResolvers<string>()
  const db = openDatabase(':memory:')
  const app = createApp({
    db,
    agentToken,
    agent: {
      async generate() {
        const referenceId = await reference.promise
        return {
          kind: 'answered', title: '有依据的答复', steps: ['核对现行流程'], referenceIds: [referenceId],
          debug: '适配器内部字段',
        }
      },
    },
  })
  try {
    new KnowledgeStore(db).importMarkdown(sample(1))
    const cookie = await newSession(app)
    const conversationId = await newConversation(app, cookie)
    const { runId } = (await submit(app, cookie, conversationId)).json<Submission>()
    const search = (authorization: string | undefined, id = runId) => app.inject({
      method: 'POST', url: '/internal/knowledge/search',
      headers: authorization ? { authorization } : {},
      payload: { runId: id, query: question },
    })
    assert.equal((await search(undefined)).statusCode, 401)
    assert.equal((await search('Bearer invalid-token')).statusCode, 401)
    const credential = `Bearer ${agentToken}`
    assert.equal((await search(credential, randomUUID())).statusCode, 404)
    const found = await search(credential)
    assert.equal(found.statusCode, 200)
    const hit = found.json<{ matches: (Citation & { referenceId: string })[] }>().matches[0]
    assert.ok(hit)
    assert.equal(hit.documentId, 'consultation-review')
    assert.equal((await app.inject({ url: previewPath(hit), headers: { cookie } })).statusCode, 404)

    reference.resolve(hit.referenceId)
    const completed = await untilFinished(app, cookie, runId)
    assert.equal(completed.status, 'completed')
    assert.equal(completed.answer?.citations[0]?.passageId, hit.passageId)
    assert.ok(!('debug' in completed.answer!))
    assert.equal((await app.inject({ url: previewPath(hit), headers: { cookie } })).statusCode, 200)
    assert.equal((await search(credential)).statusCode, 404)
  } finally {
    reference.resolve('')
    await app.close()
    db.close()
  }
})

test('existing SQLite runs migrate with empty thinking and keep their original data', (t) => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const store = new WorkbenchStore(db)
  const owner = 'legacy-owner'
  const id = randomUUID()
  db.prepare('INSERT INTO sessions(id) VALUES (?)').run(owner)
  store.createConversation(owner, id, false)
  const { runId } = store.submit(owner, id, randomUUID(), '历史问题').submission
  store.append(runId, '已有正文')
  db.exec('ALTER TABLE runs DROP COLUMN thinking')
  const migrated = new WorkbenchStore(db)
  assert.equal(migrated.ownedRun(owner, runId).text, '已有正文')
  assert.equal(Object.hasOwn(migrated.ownedRun(owner, runId), 'thinking'), false)
  migrated.append(runId, '', 0, '迁移后的思考')
  assert.equal(new WorkbenchStore(db).ownedRun(owner, runId).thinking, '迁移后的思考')
})

test('web availability, boolean validation, idempotency, retries and history preserve the original search setting', async (t) => {
  const db = openDatabase(':memory:')
  const settings: (boolean | undefined)[] = []
  const source = { id: 'web-1', title: '行业参考', url: 'https://example.com/a' }
  const app = createApp({ db, webSearch: { name: 'mock', async search() { return [] } },
    model: { async generate() { throw new Error('handled by synthetic remote agent') } },
    agent: { async generate(input, _delta, _signal, onPhase) {
      settings.push(input.webSearch)
      if (settings.length === 1) throw new Error('retry me')
      if (input.webSearch) onPhase?.('searching_web')
      return { kind: 'insufficient', title: '参考方案', steps: ['公开资料'], referenceIds: [],
        webSources: input.webSearch ? [source, { ...source, id: 'web-2', url: 'https://EXAMPLE.com:443/a' }] : undefined }
    } } })
  t.after(async () => { await app.close(); db.close() })
  const cookie = await newSession(app)
  const headers = { cookie }
  assert.equal((await app.inject({ url: '/api/workbench/models', headers })).json().webSearchAvailable, true)
  const id = await newConversation(app, cookie)
  const url = '/api/conversations/' + id
  const requestId = randomUUID()
  const send = (webSearch?: unknown, request = requestId) => app.inject({
    method: 'POST', url: url + '/messages', headers, payload: { requestId: request, question, webSearch },
  })
  for (const value of ['true', null, 1]) assert.equal((await send(value)).statusCode, 400)
  const first = (await send(true)).json<Submission>()
  assert.equal((await untilFinished(app, cookie, first.runId)).status, 'failed')
  assert.deepEqual((await send(true)).json(), first)
  for (const changed of [false, undefined]) {
    const conflict = await send(changed)
    assert.equal(conflict.statusCode, 409)
    assert.match(conflict.body, /REQUEST_CONFLICT/u)
  }
  const retry = await app.inject({ method: 'POST', url: '/api/runs/' + first.runId + '/retry', headers })
  const run = await untilFinished(app, cookie, retry.json<Submission>().runId)
  assert.equal(run.status, 'completed')
  assert.deepEqual(run.answer?.webSources, [source])
  assert.deepEqual(run.answer?.citations, [])
  const history = (await app.inject({ url, headers })).json<Conversation>()
  assert.deepEqual(history.exchanges[0]?.run.answer?.webSources, [source])
  assert.equal(history.exchanges[0]?.run.trace?.[0]?.phase, 'searching_web')
  const second = randomUUID()
  const legacy = (await send(undefined, second)).json<Submission>()
  await untilFinished(app, cookie, legacy.runId)
  assert.deepEqual((await send(false, second)).json(), legacy)
  assert.deepEqual(settings, [true, true, undefined])
})

test('external links cannot satisfy the internal citation requirement for answered', async (t) => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, agent: { async generate() {
    return { kind: 'answered', title: '结论', steps: ['正文'], referenceIds: [],
      webSources: [{ id: 'web-1', title: '公开资料', url: 'https://example.com/' }] }
  } } })
  t.after(async () => { await app.close(); db.close() })
  const cookie = await newSession(app)
  const response = await submit(app, cookie, await newConversation(app, cookie))
  const run = await untilFinished(app, cookie, response.json<Submission>().runId)
  assert.equal(run.error?.code, 'UNVERIFIED_ANSWER')
})

test('W03 local tasks never invoke configured remote providers even with an old search preference', async t => {
  const db = openDatabase(':memory:')
  let models = 0, searches = 0
  const app = createApp({ db, chunkDelay: 0,
    model: { async generate() { models++; throw new Error('unexpected remote model') } },
    webSearch: { name: 'fixture', async search() { searches++; return [] } },
  })
  t.after(async () => { await app.close(); db.close() })
  const cookie = await newSession(app)
  const id = await newConversation(app, cookie)
  const result = await app.inject({ method: 'POST', url: '/api/conversations/' + id + '/messages',
    headers: { cookie }, payload: { requestId: randomUUID(), question: '查一下今天的天气', modelId: 'local-rules', webSearch: true } })
  assert.equal(result.statusCode, 202)
  const run = await untilFinished(app, cookie, result.json().runId)
  assert.equal(run.status, 'completed')
  assert.equal(run.modelId, 'local-rules')
  assert.deepEqual([models, searches], [0, 0])
})
