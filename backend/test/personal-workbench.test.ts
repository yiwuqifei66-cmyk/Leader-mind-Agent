import { fixtureModel } from './structured-fixture.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createApp } from '../src/app.js'
import type { AgentInput, Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import type { MemoryExtractor } from '../src/personal-memory.js'

type App = ReturnType<typeof createApp>
async function session(app: App) {
  const response = await app.inject({ method: 'POST', url: '/api/workbench/session' })
  assert.equal(response.statusCode, 200)
  return { cookie: String(response.headers['set-cookie']).split(';')[0]! }
}
async function conversation(app: App, headers: { cookie: string }, temporary?: boolean) {
  const id = randomUUID()
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id, temporary } })
  assert.equal(response.statusCode, 200)
  return id
}
async function ask(app: App, headers: { cookie: string }, id: string, question: string) {
  const response = await app.inject({ method: 'POST', url: `/api/conversations/${id}/messages`, headers,
    payload: { requestId: randomUUID(), question } })
  assert.equal(response.statusCode, 202)
  const submission = response.json<Submission>()
  await app.inject({ url: `/api/runs/${submission.runId}/events`, headers })
  return (await app.inject({ url: `/api/runs/${submission.runId}`, headers })).json<Run>()
}
async function untilJob(app: App, headers: { cookie: string }, id: string, state: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { jobs } = (await app.inject({ url: '/api/memory/jobs', headers })).json()
    if (jobs.find((job: { id: string }) => job.id === id)?.status === state) return
    await delay(10)
  }
  assert.fail(`Job did not reach ${state}`)
}

test('uploaded private knowledge is searchable, citable and removable only by its owner', async () => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, model: fixtureModel(), chunkDelay: 0 })
  try {
    const a = await session(app)
    const b = await session(app)
    const original = Buffer.from('## 预约试听\n\n预约试听前核对琥珀代号和专用交接清单。')
    const upload = (bytes: Buffer = original) => app.inject({ method: 'POST', url: '/api/knowledge/documents?fileName=private.md',
      headers: { ...a, 'content-type': 'application/octet-stream' }, payload: bytes })
    const first = await upload()
    assert.equal(first.statusCode, 201)
    const doc = first.json()
    assert.equal(doc.status, 'ready')
    assert.equal(doc.visibility, 'personal')
    assert.equal((await upload()).json().id, doc.id)
    const detail = `/api/knowledge/documents/${doc.id}`
    assert.match((await app.inject({ url: detail, headers: a })).json().passages[0].text, /琥珀/)
    assert.equal((await app.inject({ url: detail, headers: b })).statusCode, 404)
    assert.equal((await app.inject({ method: 'DELETE', url: detail, headers: b })).statusCode, 404)
    const search = '/api/knowledge/search?q=' + encodeURIComponent('琥珀代号')
    assert.equal((await app.inject({ url: search, headers: a })).json().matches[0].documentId, doc.id)
    assert.deepEqual((await app.inject({ url: search, headers: b })).json().matches, [])

    const question = '预约试听前要核对什么？'
    const owned = await ask(app, a, await conversation(app, a), question)
    const cite = owned.answer?.citations.find(({ documentId }) => documentId === doc.id)
    assert.ok(cite)
    assert.equal(cite.visibility, 'personal')
    assert.equal(cite.status, 'sample')
    const other = await ask(app, b, await conversation(app, b), question)
    assert.ok(!other.answer?.citations.some(({ documentId }) => documentId === doc.id))
    const preview = `/api/knowledge/${doc.id}/preview?version=${cite.version}&passageId=${cite.passageId}`
    assert.equal((await app.inject({ url: preview, headers: a })).statusCode, 200)
    assert.equal((await app.inject({ url: preview, headers: b })).statusCode, 404)
    assert.equal((await app.inject({ method: 'DELETE', url: detail, headers: a })).statusCode, 200)
    assert.equal((await app.inject({ url: preview, headers: a })).statusCode, 404)
    assert.deepEqual((await app.inject({ url: search, headers: a })).json().matches, [])

    const failed = (await upload(Buffer.from([0xff]))).json()
    assert.equal(failed.status, 'failed')
    const retried = await app.inject({ method: 'POST', url: `/api/knowledge/documents/${failed.id}/retry`, headers: a })
    assert.equal(retried.json().id, failed.id)
    assert.equal(retried.json().status, 'failed')
  } finally {
    await app.close()
    db.close()
  }
})

test('a short format reply retrieves memory scoped to the preceding trial topic', async (t) => {
  const db = openDatabase(':memory:')
  const inputs: AgentInput[] = []
  const app = createApp({ db, agent: {
    async generate(input) {
      inputs.push(input)
      return { kind: 'needs_more_info', title: '补充试听形式', steps: [], referenceIds: [],
        followUp: '线上还是线下？' }
    },
  } })
  t.after(async () => {
    await app.close()
    db.close()
  })
  const headers = await session(app)
  const id = await conversation(app, headers)
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/memory/settings', headers,
    payload: { enabled: true } })).statusCode, 200)
  const response = await app.inject({ method: 'POST', url: '/api/memory/items', headers,
    payload: { text: '先讲结论', kind: 'preference', scope: '预约试听' } })
  assert.equal(response.statusCode, 201)
  const memoryId = response.json<{ id: string }>().id
  assert.equal((await ask(app, headers, id, '武汉校区预约试听前需要准备什么？')).status, 'completed')
  assert.equal((await ask(app, headers, id, '线上')).status, 'completed')
  assert.equal(inputs[1]?.question, '线上')
  assert.deepEqual(inputs[1]?.personalMemory?.items.map(({ id }) => id), [memoryId])
  assert.equal((await ask(app, headers, id, '明天有哪些会议？')).status, 'completed')
  assert.equal(inputs[2]?.personalMemory, undefined)
})

const preferenceExtractor = async ({ messages }) => {
  const source = messages[0]
  return { summary: source.text, candidates: [{ sourceId: source.id, text: '先讲结论', scope: '通用',
    quote: source.text.split('。')[0] + '。', confidence: 'explicit', kind: 'preference' }] }
}

test('memory candidates persist their source, require confirmation, and obey owner and temporary mode', async () => {
  const db = openDatabase(':memory:')
  const inputs: AgentInput[] = []
  const app = createApp({ db, memoryExtractor: preferenceExtractor, agent: {
    async generate(input) {
      inputs.push(input)
      return { kind: 'needs_verification', title: '脱敏测试', steps: ['核对'], referenceIds: [],
        usedMemoryIds: [...(input.personalMemory?.items.map(({ id }) => id) ?? []), 'invented'] }
    },
  } })
  try {
    const a = await session(app)
    const b = await session(app)
    const original = await conversation(app, a)
    const originalRun = await ask(app, a, original, '我以后给领导汇报都先讲结论。')
    const job = await app.inject({ method: 'POST', url: '/api/memory/jobs', headers: a, payload: { conversationId: original } })
    assert.equal(job.statusCode, 202)
    const id = job.json().id
    await untilJob(app, a, id, 'completed')
    assert.equal((await app.inject({ method: 'POST', url: '/api/memory/jobs', headers: a,
      payload: { conversationId: original } })).json().id, id)
    assert.equal((await app.inject({ method: 'POST', url: '/api/memory/jobs', headers: b,
      payload: { conversationId: original } })).statusCode, 404)
    const items = async (headers: { cookie: string }) => (await app.inject({ url: '/api/memory/items', headers })).json()
    const item = (await items(a)).items[0]
    assert.equal(item.status, 'pending')
    assert.equal(item.sources[0].messageId, originalRun.messageId)
    assert.deepEqual((await items(b)).items, [])
    const save = await app.inject({ method: 'PATCH', url: `/api/memory/items/${item.id}`, headers: a, payload: { action: 'confirm' } })
    assert.equal(save.json().status, 'active')
    assert.ok(save.json().confirmedAt)
    assert.deepEqual(save.json().sources, item.sources)
    await app.inject({ method: 'PATCH', url: '/api/memory/settings', headers: a, payload: { enabled: true } })
    const current = await ask(app, a, await conversation(app, a), '这份汇报怎么整理？')
    assert.deepEqual(current.answer?.usedMemories?.map(({ id }) => id), [item.id])
    const temporary = await conversation(app, a, true)
    await ask(app, a, temporary, '这份汇报怎么整理？')
    assert.equal(inputs.at(-1)?.personalMemory, undefined)
    assert.equal((await app.inject({ url: `/api/conversations/${temporary}`, headers: a })).json().temporary, true)
    assert.equal((await app.inject({ method: 'POST', url: '/api/memory/jobs', headers: a,
      payload: { conversationId: temporary } })).statusCode, 400)
    await ask(app, b, await conversation(app, b), '这份汇报怎么整理？')
    assert.equal(inputs.at(-1)?.personalMemory, undefined)
    db.prepare('UPDATE messages SET question = ? WHERE id = ?').run('原始发言已撤回。', originalRun.messageId)
    assert.equal((await items(a)).items[0].status, 'suspended')
    await ask(app, a, await conversation(app, a), '这份汇报怎么整理？')
    assert.equal(inputs.at(-1)?.personalMemory, undefined)
    await app.inject({ method: 'DELETE', url: `/api/memory/items/${item.id}`, headers: a })
    assert.equal((await app.inject({ url: `/api/runs/${current.id}`, headers: a })).json().answer.usedMemories, undefined)
    await ask(app, a, await conversation(app, a), '这份汇报怎么整理？')
    assert.equal(inputs.at(-1)?.personalMemory, undefined)
  } finally {
    await app.close()
    db.close()
  }
})

test('a pending extraction cannot republish memory removed during the job', async () => {
  const db = openDatabase(':memory:')
  const held = Promise.withResolvers<void>()
  const quote = '我以后给领导汇报先讲结论。'
  const extract: MemoryExtractor = async ({ messages }) => {
    await held.promise
    return { summary: '脱敏摘要', candidates: [{ text: '先讲结论', kind: 'preference', scope: '工作汇报',
      quote, sourceId: messages[0]!.id, confidence: 'explicit' }] }
  }
  const app = createApp({ db, memoryExtractor: extract })
  try {
    const a = await session(app)
    const memory = (await app.inject({ method: 'POST', url: '/api/memory/items', headers: a,
      payload: { text: '先讲结论', kind: 'preference', scope: '工作汇报' } })).json()
    const job = (await app.inject({ method: 'POST', url: '/api/memory/jobs', headers: a, payload: { text: quote } })).json()
    await untilJob(app, a, job.id, 'running')
    await app.inject({ method: 'DELETE', url: `/api/memory/items/${memory.id}`, headers: a })
    held.resolve()
    await untilJob(app, a, job.id, 'completed')
    assert.deepEqual((await app.inject({ url: '/api/memory/items', headers: a })).json().items, [])
  } finally {
    held.resolve()
    await app.close()
    db.close()
  }
})

test('a failed extraction can be retried by its owner without duplicating its source', async () => {
  const db = openDatabase(':memory:')
  let attempts = 0
  const text = '我以后给领导汇报都先讲结论。'
  const app = createApp({ db, memoryExtractor: async ({ messages }) => {
    if (++attempts === 1) throw new Error('temporary failure')
    return { summary: '脱敏摘要', candidates: [{ text: '先讲结论', kind: 'preference', scope: '工作汇报',
      sourceId: messages[0]!.id, quote: text, confidence: 'explicit' }] }
  } })
  try {
    const a = await session(app)
    const b = await session(app)
    const submit = () => app.inject({ method: 'POST', url: '/api/memory/jobs', headers: a, payload: { text } })
    const id = (await submit()).json().id
    await untilJob(app, a, id, 'failed')
    const retry = (headers: { cookie: string }) => app.inject({ method: 'POST', url: `/api/memory/jobs/${id}/retry`, headers })
    assert.equal((await retry(b)).statusCode, 404)
    assert.equal((await retry(a)).json().id, id)
    await untilJob(app, a, id, 'completed')
    assert.equal((await submit()).json().id, id)
    const { items } = (await app.inject({ url: '/api/memory/items', headers: a })).json()
    assert.equal(items.length, 1)
    assert.equal(items[0].status, 'pending')
    assert.equal(items[0].sources[0].jobId, id)
    assert.equal(attempts, 2)
  } finally {
    await app.close()
    db.close()
  }
})

test('opted-in extraction only scans idle non-temporary conversations and publishes explicit preferences', async () => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, memoryExtractor: preferenceExtractor, agent: {
    async generate() {
      return { kind: 'needs_verification', title: '脱敏测试', steps: ['核对'], referenceIds: [] }
    },
  } })
  try {
    const a = await session(app)
    const old = await conversation(app, a)
    await ask(app, a, old, '我以后给领导汇报都先讲结论。这次发给外教，用英文。')
    const temporary = await conversation(app, a, true)
    await ask(app, a, temporary, '我今后每次项目开工前先列验收场景。')
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id IN (?, ?)').run('2020-01-01T00:00:00.000Z', old, temporary)
    await conversation(app, a)
    assert.deepEqual((await app.inject({ url: '/api/memory/jobs', headers: a })).json().jobs, [])
    await app.inject({ method: 'PATCH', url: '/api/memory/settings', headers: a, payload: { enabled: true, autoExtract: true } })
    await conversation(app, a)
    const jobs = (await app.inject({ url: '/api/memory/jobs', headers: a })).json().jobs
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].conversationId, old)
    await untilJob(app, a, jobs[0].id, 'completed')
    const items = (await app.inject({ url: '/api/memory/items', headers: a })).json().items
    assert.equal(items.length, 1)
    assert.equal(items[0].text, '先讲结论')
    assert.equal(items[0].status, 'active')
    assert.equal(items[0].sources[0].conversationId, old)

    await conversation(app, a)
    assert.equal((await app.inject({ url: '/api/memory/jobs', headers: a })).json().jobs.length, 1)
    await ask(app, a, old, '新补充的消息。')
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', old)
    await conversation(app, a)
    assert.equal((await app.inject({ url: '/api/memory/jobs', headers: a })).json().jobs.length, 2)

    db.prepare('UPDATE conversations SET temporary = 1 WHERE id = ?').run(old)
    const after = (await app.inject({ url: '/api/memory/items', headers: a })).json().items
    assert.equal(after[0].status, 'suspended')
    assert.deepEqual(after[0].sources, [])
  } finally {
    await app.close()
    db.close()
  }
})
