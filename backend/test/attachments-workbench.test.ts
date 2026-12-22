import { fixtureModel, plan, pass } from './structured-fixture.js'
import { reject } from './structured-fixture.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createApp, type AppOptions } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import type { AttachmentInfo, Conversation, Run, Submission } from '../src/contracts.js'
import type { ModelClient } from '../src/agent/model-client.js'
import { createDeepSeekModel } from '../src/deepseek-model.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=', 'base64')
const typed = () => ({ 'content-type': 'application/octet-stream' })

function rule(id: string, format: string, text: string, version = '1', campus = '武汉校区') {
  return [
    '---', `id: ${id}`, `version: ${version}`, 'title: 武汉校区预约试听审批', 'source: 里程碑 A 脱敏测试',
    'status: reviewed', `scope: ${JSON.stringify({ campus: { kind: 'specific', names: [campus] }, format })}`,
    '---', '', '## 预约试听审批', '', text,
  ].join('\n')
}

async function setup(t: TestContext, model?: ModelClient, attachmentLimits?: AppOptions['attachmentLimits']) {
  const db = openDatabase(':memory:')
  const knowledge = new KnowledgeStore(db)
  knowledge.importMarkdown(readFileSync(new URL('../fixtures/knowledge/consultation-review.v1.md', import.meta.url), 'utf8'))
  const app = createApp({ db, model, chunkDelay: 0, attachmentLimits })
  t.after(async () => { await app.close(); db.close() })
  async function session() {
    const response = await app.inject({ method: 'POST', url: '/api/workbench/session' })
    const cookie = String(response.headers['set-cookie']).split(';')[0]
    assert.ok(cookie)
    return { cookie }
  }
  const headers = await session()
  const id = randomUUID()
  const conversation = `/api/conversations/${id}`
  assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id } })).statusCode, 200)
  function upload(name: string, bytes: Buffer, owner = headers) {
    return app.inject({ method: 'POST', url: `${conversation}/attachments?fileName=${encodeURIComponent(name)}`,
      headers: { ...owner, ...typed() }, payload: bytes })
  }
  function submit(question: string | undefined, attachmentId?: string, modelId?: string, requestId = randomUUID()) {
    return app.inject({ method: 'POST', url: `${conversation}/messages`, headers, payload: { requestId, question, attachmentId, modelId } })
  }
  async function read(id: string) {
    const { body } = await app.inject({ url: `/api/runs/${id}/events`, headers })
    const run = (await app.inject({ url: `/api/runs/${id}`, headers })).json<Run>()
    return { body, run }
  }
  async function ask(question: string | undefined, attachmentId?: string) {
    const response = await submit(question, attachmentId)
    assert.equal(response.statusCode, 202, response.body)
    return read(response.json<Submission>().runId)
  }
  return { app, db, knowledge, headers, session, conversation, upload, submit, read, ask }
}

test('attachment byte quota spans conversations and counts bound and unexpired uploads per owner', async (t) => {
  const s = await setup(t, undefined, { ownerBytes: 8 })
  const first = (await s.upload('bound.txt', Buffer.from('12345'))).json<AttachmentInfo>()
  await s.ask('读取附件', first.attachmentId)
  const pending = await s.upload('pending.txt', Buffer.from('123'))
  assert.equal(pending.statusCode, 201)

  const uploadElsewhere = async (headers: typeof s.headers, bytes: string) => {
    const id = randomUUID()
    const created = await s.app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id } })
    assert.equal(created.statusCode, 200)
    return s.app.inject({ method: 'POST', url: `/api/conversations/${id}/attachments?fileName=quota.txt`,
      headers: { ...headers, ...typed() }, payload: Buffer.from(bytes) })
  }
  const blocked = await uploadElsewhere(s.headers, '1')
  assert.equal(blocked.statusCode, 400)
  assert.equal(blocked.json().error.code, 'ATTACHMENT_QUOTA_EXCEEDED')
  assert.match(blocked.json().error.message, /总容量/u)
  assert.equal((await uploadElsewhere(await s.session(), '12345678')).statusCode, 201)

  s.db.prepare('UPDATE attachments SET expires_at = 0 WHERE id = ?').run(pending.json<AttachmentInfo>().attachmentId)
  assert.equal((await uploadElsewhere(s.headers, '123')).statusCode, 201)
  assert.equal((await uploadElsewhere(s.headers, '1')).statusCode, 400)
})

test('attachment count quota includes bound uploads and reuses slots when unbound uploads expire', async (t) => {
  const s = await setup(t, undefined, { conversationCount: 2 })
  const first = (await s.upload('first.txt', Buffer.from('1'))).json<AttachmentInfo>()
  await s.ask('读取附件', first.attachmentId)
  const second = await s.upload('second.txt', Buffer.from('2'))
  assert.equal(second.statusCode, 201)
  const third = await s.upload('third.txt', Buffer.from('3'))
  assert.equal(third.statusCode, 400)
  assert.equal(third.json().error.code, 'ATTACHMENT_QUOTA_EXCEEDED')
  assert.match(third.json().error.message, /最多可上传 2 个/u)

  s.db.prepare('UPDATE attachments SET expires_at = 0 WHERE id = ?').run(second.json<AttachmentInfo>().attachmentId)
  assert.equal((await s.upload('third.txt', Buffer.from('3'))).statusCode, 201)
})

test('image headers accept valid PNG, JPEG and WebP and reject empty or truncated image data', async (t) => {
  const s = await setup(t)
  const jpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/' +
    '2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/' +
    '8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z',
    'base64',
  )
  const webp = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA=', 'base64')
  const shortWebp = Buffer.from(webp.subarray(0, 20))
  shortWebp.writeUInt32LE(shortWebp.length - 8, 4)
  const images = [
    ['image.png', png, Buffer.concat([png.subarray(0, 33), png.subarray(-12)])],
    ['image.jpg', jpeg, Buffer.concat([jpeg.subarray(0, 20), jpeg.subarray(-2)])],
    ['image.webp', webp, shortWebp],
  ] as const
  for (const [name, valid, truncated] of images) {
    assert.equal((await s.upload(name, valid)).statusCode, 201, name)
    for (const bytes of [Buffer.alloc(0), truncated]) {
      const response = await s.upload(name, bytes)
      assert.equal(response.statusCode, 400, name)
      assert.equal(response.json().error.code, 'INVALID_ATTACHMENT')
    }
  }
})

test('scoped SQLite rules survive the retrieval limit, follow corrections and preserve versioned highlights', async (t) => {
  let turn = 0
  const s = await setup(t, { async generate(request) {
    const data = JSON.parse(request.input)
    if (data.candidate) {
      if (turn === 1) return data.candidate.kind === 'needs_more_info' && data.candidate.claims.length === 2 ? pass : reject
      return data.facts.length > 1 ? reject : pass
    }
    if (!data.tasks) {
      turn++
      const format = [3,4].includes(turn) ? 'offline' : 'online'
      return { tasks: [{ ...plan(turn >= 7 ? data.question : '试听安排', turn === 8 ? 'actual_record' : 'trial_rule'),
        missing: turn === 1 ? ['校区'] : [], scope: { campus: turn === 1 ? null : '武汉校区', format } }] }
    }
    if (turn === 1) {
      const branches = data.facts.filter(item => ['online', 'other-0'].includes(item.documentId))
      return { clarification: 'campus', claims: branches.map(item => ({
        taskId: 'a', text: item.text, referenceIds: [item.id],
      })) }
    }
    const hit = data.facts.find(item => item.documentId === data.tasks[0].scope.format)
    return { claims: hit ? [{ taskId: 'a', text: hit.text, referenceIds: [hit.id] }] : [] }
  } })
  for (let index = 0; index < 7; index += 1) {
    s.knowledge.importMarkdown(rule(`other-${index}`, 'online', '审批通过后方可安排试听。', '1', '上海校区'))
  }
  s.knowledge.importMarkdown(rule('online', 'online', '可以直接安排试听。'))
  s.knowledge.importMarkdown(rule('offline', 'offline', '审批通过后方可安排试听。'))
  const pending = await s.ask('线上试听能直接安排吗？')
  assert.equal(pending.run.answer?.kind, 'needs_more_info')
  assert.match(pending.run.answer!.steps[0]!, /校区/u)
  const first = await s.ask('武汉校区')
  assert.equal(first.run.answer?.title, '教务答复')
  assert.deepEqual(first.run.answer?.citations.find(({ documentId }) => documentId === 'online')?.highlights, ['可以直接安排试听。'])
  assert.ok(!first.run.answer?.citations.some(({ documentId }) => documentId === 'offline' || documentId.startsWith('other-')))
  assert.deepEqual(first.run.trace?.map(({ phase }) => phase), ['checking_scope', 'retrieving', 'composing', 'verifying_citations'])
  assert.match(first.body, /event: trace/u)
  assert.doesNotMatch(first.body, /id: \d+\nevent: trace/u)
  const onlineUrl = '/api/knowledge/online/preview?version=1&passageId=p1'
  const online = await s.app.inject({ url: onlineUrl, headers: s.headers })
  assert.equal(online.statusCode, 200)
  assert.equal(online.json().text, '可以直接安排试听。')
  assert.equal(online.json().scope.format, 'online')
  const otherSession = await s.session()
  assert.equal((await s.app.inject({ url: onlineUrl, headers: otherSession })).statusCode, 404)

  const next = await s.ask('改线下')
  assert.equal(next.run.answer?.title, '教务答复')
  assert.deepEqual(next.run.answer?.citations.find(({ documentId }) => documentId === 'offline')?.highlights, ['审批通过后方可安排试听。'])
  assert.ok(!next.run.answer?.citations.some(({ documentId }) => documentId === 'online'))

  s.knowledge.importMarkdown(rule('offline', 'offline', '可以直接安排试听。', '2'))
  const nextVersion = await s.ask('武汉校区线下试听能直接排吗？')
  assert.equal(nextVersion.run.answer?.citations.find(({ documentId }) => documentId === 'offline')?.version, '2')
  const oldUrl = '/api/knowledge/offline/preview?version=1&passageId=p1'
  const old = await s.app.inject({ url: oldUrl, headers: s.headers })
  assert.equal(old.statusCode, 200)
  assert.equal(old.json().text, '审批通过后方可安排试听。')
  assert.equal(old.json().isCurrent, false)
  assert.deepEqual(old.json().scope, { campus: { kind: 'specific', names: ['武汉校区'] }, format: 'offline' })
  s.knowledge.withdraw('offline', '1')
  assert.equal((await s.app.inject({ url: oldUrl, headers: s.headers })).statusCode, 404)

  const onlineQuestion = '武汉校区线上试听能直接排吗？'
  s.knowledge.importMarkdown(rule('online-conflict', 'online', '审批通过后方可安排试听。'))
  const { run: conflict } = await s.ask(onlineQuestion)
  assert.equal(conflict.answer?.kind, 'needs_verification')
  assert.deepEqual(conflict.answer?.citations, [])
  assert.equal(conflict.text, '')
  s.knowledge.withdraw('online-conflict', '1')
  assert.equal((await s.app.inject({ url: '/api/knowledge/online-conflict/preview?version=1&passageId=p1',
    headers: s.headers })).statusCode, 404)
  const { run: afterWithdrawal } = await s.ask(onlineQuestion)
  assert.equal(afterWithdrawal.answer?.title, '教务答复')
  assert.ok(!afterWithdrawal.answer?.citations.some(({ documentId }) => documentId === 'online-conflict'))

  const { run: changedTopic } = await s.ask('退费需要核对哪些材料？')
  assert.equal(changedTopic.answer?.kind, 'needs_verification')
  assert.deepEqual(changedTopic.answer?.citations, [])
  const { run: actual } = await s.ask('这位学员现在已经约上试听了吗？')
  assert.equal(actual.answer?.kind, 'needs_verification')
  assert.match(actual.answer?.steps.join('\n') ?? '', /业务记录/u)
  assert.deepEqual(actual.answer?.citations, [])
})

test('text attachments are readable, session scoped and idempotently associated with messages', async (t) => {
  const s = await setup(t, fixtureModel('attachment', '附件'))
  const bytes = Buffer.from('\uFEFF# 试听核对\r\n- 学习目标：能完整讲完自我介绍。\r\n- 需要核对时段。')
  const uploaded = await s.upload('准备.md', bytes)
  assert.equal(uploaded.statusCode, 201, uploaded.body)
  const { attachmentId } = uploaded.json<AttachmentInfo>()
  const url = `${s.conversation}/attachments/${attachmentId}`
  assert.equal((await s.app.inject({ url, headers: await s.session() })).statusCode, 404)
  const other = randomUUID()
  await s.app.inject({ method: 'POST', url: '/api/conversations', headers: s.headers, payload: { id: other } })
  assert.equal((await s.app.inject({ url: `/api/conversations/${other}/attachments/${attachmentId}`, headers: s.headers })).statusCode, 404)
  assert.deepEqual((await s.app.inject({ url, headers: s.headers })).rawPayload, bytes)

  const key = randomUUID()
  const sent = await s.submit(undefined, attachmentId, undefined, key)
  const repeated = await s.submit(undefined, attachmentId, undefined, key)
  assert.equal(sent.statusCode, 202, sent.body)
  assert.deepEqual(sent.json(), repeated.json())
  const conflict = await s.submit('不同内容', undefined, undefined, key)
  assert.equal(conflict.statusCode, 409)
  const { run } = await s.read(sent.json<Submission>().runId)
  assert.equal(run.answer?.kind, 'attachment_read')
  assert.deepEqual(run.answer?.citations, [])
  assert.deepEqual(run.answer?.attachmentEvidence?.excerpts[0], { text: '# 试听核对', startLine: 1, endLine: 1 })
  const history = (await s.app.inject({ url: s.conversation, headers: s.headers })).json<Conversation>()
  assert.equal(history.exchanges[0]?.attachment?.name, '准备.md')

  const plain = await s.upload('记录.txt', Buffer.from('第一行\r\n第二行'))
  assert.equal(plain.statusCode, 201)
  const textAnswer = await s.ask('总结这个文件', plain.json<AttachmentInfo>().attachmentId)
  assert.match(textAnswer.run.answer?.steps.join('\n') ?? '', /第 2 行 · 第二行/u)
  assert.equal((await s.upload('bad.txt', Buffer.from([0xff, 0xff]))).json().error.code, 'INVALID_ATTACHMENT')
  assert.equal((await s.upload('oversize.md', Buffer.alloc(256 * 1024 + 1, 120))).statusCode, 413)
  assert.equal((await s.upload('pretend.png', bytes)).json().error.code, 'INVALID_ATTACHMENT')
  s.db.prepare('UPDATE attachments SET expires_at = ? WHERE id = ?').run(Date.now() - 1, attachmentId)
  assert.equal((await s.app.inject({ url, headers: s.headers })).statusCode, 404)
})

test('image evidence is verified before exposure and cannot prove an individual booking', async t => {
  const s = await setup(t, { supportsImage: true, async generate(request) {
    if (request.image) return { text: '预约已确认', description: null, campus: null, format: null, reviewStatus: null }
    const data = JSON.parse(request.input)
    if (data.candidate) return reject
    return { tasks: [plan('读取图片', 'attachment')] }
  } })
  const image = await s.upload('测试.png', png)
  const { run } = await s.ask('预约确认了吗', image.json<AttachmentInfo>().attachmentId)
  assert.equal(run.answer?.kind, 'needs_verification')
  assert.deepEqual(run.answer?.citations, [])
  assert.equal(run.text, '')
  assert.doesNotMatch(JSON.stringify(run.answer), /预约已确认/)
})

test('an unreadable historical image can be retried using the same attachment and model', async (t) => {
  let count = 0
  const s = await setup(t, { supportsImage: true, async generate(request) {
    if (!request.image) {
      const data = JSON.parse(request.input)
      if (data.candidate) return pass
      return { tasks: [plan('附件', data.question === '这笔退款现在到账了吗？' ? 'actual_record' : 'attachment')] }
    }
    count += 1
    return { text: count === 1 ? '' : '试听交接', description: null, campus: null, format: null, reviewStatus: null }
  } })
  const upload = await s.upload('难辨认.png', png)
  const { attachmentId } = upload.json<AttachmentInfo>()
  const failed = await s.ask(undefined, attachmentId)
  assert.equal(failed.run.error?.code, 'ATTACHMENT_UNREADABLE')
  const newer = await s.ask('这笔退款现在到账了吗？')
  assert.equal(newer.run.answer?.kind, 'needs_verification')
  const retry = await s.app.inject({ method: 'POST', url: `/api/runs/${failed.run.id}/retry`, headers: s.headers })
  assert.equal(retry.statusCode, 202)
  const completed = await s.read(retry.json<Submission>().runId)
  assert.equal(completed.run.answer?.kind, 'attachment_read')
  assert.equal(completed.run.answer?.attachmentEvidence?.attachmentId, attachmentId)
  assert.equal(completed.run.modelId, failed.run.modelId)
  const history = (await s.app.inject({ url: s.conversation, headers: s.headers })).json<Conversation>()
  assert.deepEqual(history.exchanges.map(({ id, run }) => [id, run.id]), [
    [failed.run.messageId, completed.run.id], [newer.run.messageId, newer.run.id],
  ])
  assert.equal(history.exchanges[0]?.attachment?.attachmentId, attachmentId)
})

test('the image adapter uses Flash structured image input', async () => {
  const result = { text: '试听', description: null, campus: null, format: null, reviewStatus: null }
  const client = createDeepSeekModel('deepseek-flash', 'synthetic-test-key', async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'deepseek-flash')
    assert.equal(body.text.format.type, 'json_schema')
    assert.equal(body.input[0].content[0].type, 'input_text')
    assert.deepEqual(body.input[0].content[1], { type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}` })
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify(result) }] }] })
  })
  assert.equal(client.supportsImage, true)
  assert.deepEqual(await client.generate({ instructions: 'fixture', input: 'fixture', schema: {}, image: { mediaType: 'image/png', bytes: png } },
    new AbortController().signal), result)
})

test('different answers keep different verified excerpts from the same passage', async (t) => {
  let selections = 0
  const composedQuotes: string[][] = []
  const s = await setup(t, { async generate(request) {
    const data = JSON.parse(request.input)
    if (data.candidate) return pass
    if (!data.tasks) return { tasks: [plan(data.question, 'reference')] }
    const hit = data.facts[0]
    const text = hit.text.slice(selections, selections + 8)
    selections++
    composedQuotes.push([text])
    return { claims: [{ taskId: 'a', text, referenceIds: [hit.id] }] }
  } })
  const a = (await s.ask('试听交接时要记录什么？')).run.answer?.citations[0]
  const b = (await s.ask('试听交接时要记录什么？')).run.answer?.citations[0]
  assert.equal(a?.passageId, b?.passageId)
  assert.ok(a?.highlights?.[0])
  assert.ok(b?.highlights?.[0])
  assert.notDeepEqual(a.highlights, b.highlights)
  assert.equal(selections, 2)
  assert.deepEqual(composedQuotes, [a.highlights, b.highlights])
  const saved = (await s.app.inject({ url: s.conversation, headers: s.headers })).json<Conversation>()
  assert.deepEqual(saved.exchanges.map(({ run }) => run.answer?.citations[0]?.highlights), [a.highlights, b.highlights])
})
