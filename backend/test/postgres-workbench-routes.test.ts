import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { WorkbenchStore } from '../src/workbench-store.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { createPostgresPilot } from '../src/postgres/pilot-app.js'

const url = process.env.WORKBENCH_PG_TEST_URL
test('PostgreSQL registration, feedback and conversation deletion preserve account ownership and feedback history', { skip: !url }, async () => {
  const connectionString = validatePgTestUrl(url!)
  assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
  const schema = 'leader_test_ops_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  const client = new pg.Client({ connectionString })
  let owned = false
  let app: Awaited<ReturnType<typeof createPostgresPilot>> | undefined
  try {
    const auth = new AccountAuth(db, '', 'member')
    const teacher = await auth.register('teacher_ops', 'Training ExamplePwd123', false, undefined, undefined)
    const owner = auth.current(teacher.token)!.ownerId
    const store = new WorkbenchStore(db)
    const conversationId = randomUUID()
    store.createConversation(owner, conversationId)
    const { submission } = store.submit(owner, conversationId, randomUUID(), '合成问题')
    const answerId = randomUUID()
    db.prepare("UPDATE runs SET status='completed',answer_id=? WHERE id=?").run(answerId, submission.runId)
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    owned = true
    app = await createPostgresPilot(schema)
    const register = await app.inject({ method: 'POST', url: '/api/auth/register',
      payload: { username: 'second_ops', password: 'Training ExamplePwd456' } })
    assert.equal(register.statusCode, 201)
    const otherCookie = register.cookies.find(cookie => cookie.name === accountCookie)
    assert.ok(otherCookie?.value)
    assert.equal(otherCookie.httpOnly, true)
    const other = { [accountCookie]: otherCookie.value }
    const mine = { [accountCookie]: teacher.token }
    const feedback = { answerId, category: 'wrong_answer', content: '第一次反馈' }
    const post = (cookies: Record<string,string>, payload: object) =>
      app!.inject({ method: 'POST', url: '/api/feedback', cookies, payload })
    assert.equal((await post(other, feedback)).statusCode, 404)
    const created = await post(mine, feedback)
    assert.equal(created.statusCode, 201)
    const item = created.json().item
    assert.equal(item.messageId, submission.messageId)
    assert.equal(item.conversationId, conversationId)
    assert.equal(item.authorUsername, 'teacher_ops')
    assert.equal((await post(mine, feedback)).statusCode, 409)
    const updated = await app.inject({ method: 'POST', url: '/api/messages/' + answerId + '/feedback',
      cookies: mine, payload: { reason: '更新反馈内容' } })
    assert.equal(updated.statusCode, 200)
    assert.equal(updated.json().feedbackId, item.id)
    const exported = await app.inject({ method: 'GET', url: '/api/feedback/export?format=csv', cookies: mine })
    assert.equal(exported.statusCode, 200)
    assert.match(exported.body, /更新反馈内容/)
    const foreignExport = await app.inject({ method: 'GET', url: '/api/feedback/export', cookies: other })
    assert.doesNotMatch(foreignExport.body, /更新反馈内容/)
    const path = '/api/conversations/' + conversationId
    assert.equal((await app.inject({ method: 'DELETE', url: path, cookies: other })).statusCode, 404)
    assert.equal((await app.inject({ method: 'DELETE', url: path, cookies: mine })).statusCode, 200)
    assert.equal((await app.inject({ method: 'GET', url: path, cookies: mine })).statusCode, 404)
    const retained = (await app.inject({ method: 'GET', url: '/api/feedback', cookies: mine })).json().items[0]
    assert.equal(retained.id, item.id)
    assert.equal(retained.sourceDeleted, true)
  } finally {
    await app?.close()
    if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    await client.end()
    await fixture.close()
    db.close()
  }
})
