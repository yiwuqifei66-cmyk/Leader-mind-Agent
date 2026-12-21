import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import type { AccountUser, FeedbackItem } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { formatFeedbackCsv } from '../src/feedback-export.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const feedbackUrl = '/api/feedback'
const exportUrl = '/api/feedback/export'
type App = ReturnType<typeof createApp>
type AccountHeaders = { cookie: string; 'X-Workbench-Account': string }

function setup(t: TestContext, accountLogin = true) {
  const db = openDatabase(':memory:')
  const app = createApp({ db, accountLogin })
  t.after(async () => { await app.close(); db.close() })
  return { app, db }
}

async function signup(app: App, db: DatabaseSync, username: string) {
  const response = await app.inject({ method: 'POST', url: '/api/auth/register',
    payload: { username, password: 'Feedback-Test-Password' } })
  assert.equal(response.statusCode, 201)
  const cookie = [response.headers['set-cookie']].flat().find((line) => line?.startsWith(`${accountCookie}=`))?.split(';')[0]
  assert.ok(cookie)
  const { user } = response.json<{ user: AccountUser }>()
  const ownerId = db.prepare('SELECT owner_id FROM workbench_accounts WHERE id = ?').get(user.id)?.owner_id
  assert.equal(typeof ownerId, 'string')
  return { user, ownerId: ownerId as string, headers: { cookie, 'X-Workbench-Account': user.id } }
}

function createFeedback(app: App, headers: AccountHeaders, payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: feedbackUrl, headers, payload })
}

async function ownFeedback(app: App, headers: AccountHeaders) {
  const response = await app.inject({ url: feedbackUrl, headers })
  assert.equal(response.statusCode, 200)
  return response.json<{ items: FeedbackItem[] }>().items
}

function seedAnswer(db: DatabaseSync, sessionId: string, conversationId = randomUUID()) {
  const messageId = randomUUID()
  const answerId = randomUUID()
  db.prepare(`INSERT OR IGNORE INTO conversations (id, session_id, title, updated_at) VALUES (?, ?, '反馈关联测试', ?)`)
    .run(conversationId, sessionId, new Date().toISOString())
  db.prepare("INSERT INTO messages (id, conversation_id, request_id, question) VALUES (?, ?, ?, '试用问题')")
    .run(messageId, conversationId, randomUUID())
  db.prepare("INSERT INTO runs (id, conversation_id, message_id, status, answer_id) VALUES (?, ?, ?, 'completed', ?)")
    .run(randomUUID(), conversationId, messageId, answerId)
  return { conversationId, messageId, answerId }
}

test('requires login or an established local session for every trial feedback endpoint', async (t) => {
  for (const accountLogin of [true, false]) {
    const { app } = setup(t, accountLogin)
    assert.equal((await app.inject({ url: feedbackUrl })).statusCode, 401)
    assert.equal((await app.inject({ method: 'POST', url: feedbackUrl, payload: { content: '意见' } })).statusCode, 401)
    assert.equal((await app.inject({ url: exportUrl })).statusCode, 401)
    if (!accountLogin) {
      const session = await app.inject({ method: 'POST', url: '/api/workbench/session' })
      const cookie = String(session.headers['set-cookie']).split(';')[0]
      const headers = { cookie }
      const created = await app.inject({ method: 'POST', url: feedbackUrl, headers, payload: { content: '本地意见' } })
      assert.equal(created.statusCode, 201)
      assert.equal(created.json().item.authorUsername, '本机会话')
      assert.deepEqual((await app.inject({ url: feedbackUrl, headers })).json().items, [created.json().item])
    }
  }
})

test('validates feedback body, category, IDs and export format', async (t) => {
  const { app, db } = setup(t)
  const { headers } = await signup(app, db, 'feedback.validation')
  for (const payload of [{}, { content: '' }, { content: ' \t ' }, { content: '字'.repeat(2001) },
    { content: '建议', category: 'invalid' }, { content: '建议', category: 'constructor' }, { content: '建议', category: null },
    { content: '建议', conversationId: 'invalid' }, { content: '建议', messageId: null }, { content: '建议', answerId: 'invalid' }]) {
    const response = await createFeedback(app, headers, payload)
    assert.equal(response.statusCode, 400, JSON.stringify(payload).slice(0, 120))
  }
  for (const query of ['format=pdf', 'format=csv&format=markdown', 'format=']) {
    assert.equal((await app.inject({ url: `${exportUrl}?${query}`, headers })).statusCode, 400)
  }
  assert.deepEqual(await ownFeedback(app, headers), [])
  const content = '字'.repeat(2000)
  const accepted = await createFeedback(app, headers, { content: `  ${content} \n` })
  assert.equal(accepted.statusCode, 201)
  assert.equal(accepted.json().item.content, content)
  assert.equal(accepted.json().item.category, 'other')
})

test('lists both feedback sources and retains entries after deleting their conversation', async (t) => {
  const { app, db } = setup(t)
  const { user, ownerId, headers } = await signup(app, db, 'feedback.owner')
  const source = seedAnswer(db, ownerId)
  const other = seedAnswer(db, ownerId)
  const sameConversation = seedAnswer(db, ownerId, source.conversationId)
  for (const links of [{ conversationId: other.conversationId, messageId: source.messageId },
    { conversationId: other.conversationId, answerId: source.answerId },
    { messageId: sameConversation.messageId, answerId: source.answerId }]) {
    assert.equal((await createFeedback(app, headers, { content: '来源不一致', ...links })).statusCode, 404)
  }
  const created = await createFeedback(app, headers, { content: ' 缺少试听材料 ', category: 'missing_knowledge', messageId: source.messageId })
  assert.equal(created.statusCode, 201)
  const { item } = created.json<{ item: FeedbackItem }>()
  assert.equal(item.content, '缺少试听材料')
  assert.equal(item.category, 'missing_knowledge')
  assert.equal(item.conversationId, source.conversationId)
  assert.equal(item.messageId, source.messageId)
  assert.equal(item.authorUsername, user.username)
  assert.equal(item.authorAccountId, user.id)
  assert.equal(item.createdAt, item.updatedAt)

  const oldRoute = (reason: string) => app.inject({ method: 'POST', url: `/api/messages/${source.answerId}/feedback`, headers,
    payload: { reason } })
  const saved = await oldRoute('请检查答案')
  assert.equal(saved.statusCode, 200)
  const { feedbackId } = saved.json<{ feedbackId: string }>()
  const beforeUpdate = (await ownFeedback(app, headers))[0]
  assert.ok(beforeUpdate)
  assert.equal(beforeUpdate.id, feedbackId)
  assert.equal(beforeUpdate.category, 'wrong_answer')
  assert.equal(beforeUpdate.authorAccountId, user.id)
  assert.equal((await createFeedback(app, headers, { content: '重复关联答复', ...source })).statusCode, 409)
  assert.deepEqual((await oldRoute('请修正答案')).json(), { feedbackId })
  const all = await ownFeedback(app, headers)
  assert.deepEqual(all.map(({ id }) => id), [feedbackId, item.id])
  assert.equal(all[0]?.createdAt, beforeUpdate.createdAt)
  assert.equal(all[0]?.content, '请修正答案')
  assert.equal(all[0]?.conversationId, source.conversationId)
  assert.equal(all[0]?.messageId, source.messageId)
  assert.equal(all[0]?.answerId, source.answerId)

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/conversations/${source.conversationId}`, headers })).statusCode, 200)
  assert.deepEqual(await ownFeedback(app, headers), all.map(entry => ({ ...entry, sourceDeleted: true })))
  assert.equal((await oldRoute('旧答复已删除')).statusCode, 404)
  assert.equal((await createFeedback(app, headers, { content: '已删除来源', ...source })).statusCode, 404)
})

test('keeps web access scoped to the current account including leaders, and aggregates across accounts in the store', async (t) => {
  const { app, db } = setup(t)
  const member = await signup(app, db, 'feedback.member')
  const leader = await signup(app, db, 'feedback.leader')
  assert.ok(new AccountAuth(db, '').setRole(leader.user.username, 'leader'))
  assert.equal((await app.inject({ url: '/api/auth/me', headers: leader.headers })).json().user.role, 'leader')
  const source = seedAnswer(db, member.ownerId)
  const memberPost = await createFeedback(app, member.headers, { content: '会员意见正文', ...source })
  assert.equal(memberPost.statusCode, 201)
  assert.equal(memberPost.json().item.answerId, source.answerId)
  assert.deepEqual(await ownFeedback(app, leader.headers), [])
  const leaderPost = await createFeedback(app, leader.headers, { content: '负责人意见正文' })
  assert.equal(leaderPost.statusCode, 201)
  assert.deepEqual(await ownFeedback(app, leader.headers), [leaderPost.json().item])
  assert.deepEqual(await ownFeedback(app, member.headers), [memberPost.json().item])
  for (const links of [{ conversationId: source.conversationId }, { messageId: source.messageId }, { answerId: source.answerId }]) {
    assert.equal((await createFeedback(app, leader.headers, { content: '他人的记录', ...links })).statusCode, 404)
  }
  assert.equal((await app.inject({ method: 'POST', url: `/api/messages/${source.answerId}/feedback`, headers: leader.headers,
    payload: { reason: '跨账号更改' } })).statusCode, 404)
  for (const format of ['markdown', 'csv']) {
    const url = `${exportUrl}?format=${format}&scope=all&accountId=${member.user.id}`
    const exported = await app.inject({ url, headers: leader.headers })
    assert.equal(exported.statusCode, 200)
    assert.match(exported.body, /负责人意见正文/u)
    assert.doesNotMatch(exported.body, /会员意见正文/u)
    assert.equal((await app.inject({ url, headers: { ...leader.headers, 'X-Workbench-Account': member.user.id } })).statusCode, 401)
  }
  assert.equal((await app.inject({ url: '/api/feedback/all', headers: leader.headers })).statusCode, 404)
  assert.deepEqual(new WorkbenchStore(db).listAllFeedback(), [leaderPost.json().item, memberPost.json().item])
})

test('exports Markdown and UTF-8 CSV attachments with quoted multiline content and formula protection', async (t) => {
  const { app, db } = setup(t)
  const { headers } = await signup(app, db, 'feedback.export')
  const content = '=1+2,"引用"\r\n第二行'
  const created = await createFeedback(app, headers, { content, category: 'bad_copy' })
  assert.equal(created.statusCode, 201)
  const { item } = created.json<{ item: FeedbackItem }>()

  const markdown = await app.inject({ url: exportUrl, headers })
  assert.equal(markdown.statusCode, 200)
  assert.equal(markdown.headers['content-type'], 'text/markdown; charset=utf-8')
  assert.equal(markdown.headers['content-disposition'], 'attachment; filename="trial-feedback.md"')
  assert.match(markdown.body, /本人反馈[\s\S]*文案不好用[\s\S]*=1\+2,"引用"\n    第二行/u)
  const csv = await app.inject({ url: `${exportUrl}?format=csv`, headers })
  assert.equal(csv.statusCode, 200)
  assert.equal(csv.headers['content-type'], 'text/csv; charset=utf-8')
  assert.equal(csv.headers['content-disposition'], 'attachment; filename="trial-feedback.csv"')
  assert.ok(csv.body.startsWith('\uFEFF"反馈 ID"'))
  assert.match(csv.body, /\r\n"[^"]+","文案不好用","'=1\+2,""引用""\r\n第二行"/u)
  for (const prefix of ['=', '+', '-', '@', '\t', '\r']) {
    assert.ok(formatFeedbackCsv([{ ...item, authorUsername: `${prefix}表达式` }]).includes(`,"'${prefix}表达式",`))
  }
})

test('migrates old feedback once, backfills ownership and links, and keeps rows after deletion', (t) => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const store = new WorkbenchStore(db)
  const ownerId = randomUUID()
  store.createSession(ownerId)
  const source = seedAnswer(db, ownerId)
  const id = randomUUID()
  const updatedAt = '2025-01-01T00:00:00.000Z'
  db.exec(`DROP TABLE feedback;
    CREATE TABLE feedback (
      id TEXT PRIMARY KEY NOT NULL,
      answer_id TEXT UNIQUE NOT NULL REFERENCES runs(answer_id),
      reason TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`)
  db.prepare('INSERT INTO feedback (id, answer_id, reason, updated_at) VALUES (?, ?, ?, ?)')
    .run(id, source.answerId, '旧纠错意见', updatedAt)

  const migrated = new WorkbenchStore(db)
  const expected: FeedbackItem = {
    id, ...source, content: '旧纠错意见', category: 'wrong_answer', authorUsername: '',
    createdAt: updatedAt, updatedAt,
  }
  assert.deepEqual(migrated.listFeedback(ownerId), [expected])
  assert.deepEqual(new WorkbenchStore(db).listAllFeedback(), [expected])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_list(feedback)').all().map((fk) => fk.from), ['session_id'])
  assert.equal(migrated.saveFeedback(ownerId, source.answerId, '更新旧纠错').feedbackId, id)
  const [updated] = migrated.listFeedback(ownerId)
  assert.equal(updated?.createdAt, updatedAt)
  assert.equal(updated?.content, '更新旧纠错')
  migrated.deleteConversation(ownerId, source.conversationId)
  assert.deepEqual(migrated.listFeedback(ownerId), [{ ...updated, sourceDeleted: true }])
})
