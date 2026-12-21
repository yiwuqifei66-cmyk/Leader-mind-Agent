import assert from 'node:assert/strict'
import test from 'node:test'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import type { PostgresAccountAuth } from '../src/postgres/auth.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { WorkbenchStore } from '../src/workbench-store.js'
import { isolatedPg, pgOnly } from './isolated-pg.js'

const name = 'teacher.test', secret = '合成测试账号的第一个密码 First phrase ☀'
const next = '第二个合成的长密码 Second phrase 🌿'
const actor = 'os:fixture'
async function exercise(auth: AccountAuth | PostgresAccountAuth) {
  const register = (username: string) => auth.register(username, secret, false, undefined, undefined)
  const a = await register(name), b = await auth.login(name, secret, undefined)
  const other = await register('separate.test')
  const owner = (await auth.current(a.token))!.ownerId
  assert.ok(owner)
  await assert.rejects(auth.changePassword(a.user, other.token, secret, next), { code: 'AUTH_REQUIRED' })
  await assert.rejects(auth.changePassword(a.user, a.token, 'incorrect', next), { code: 'INVALID_CREDENTIALS' })
  await assert.rejects(auth.changePassword(a.user, a.token, secret, 'short'), { code: 'INVALID_PASSWORD' })
  assert.ok(await auth.current(b.token))
  await auth.changePassword(a.user, a.token, secret, next)
  assert.equal(await auth.current(a.token), undefined)
  assert.equal(await auth.current(b.token), undefined)
  await assert.rejects(auth.login(name, secret, undefined), { code: 'INVALID_CREDENTIALS' })
  const login = (password = next) => auth.login(name, password, undefined)
  const [e, f] = await Promise.all([login(), login()])
  assert.equal((await auth.current(f.token))?.ownerId, owner)
  await auth.revokeAll(e.user, e.token)
  assert.equal(await auth.current(e.token), undefined)
  assert.equal(await auth.current(f.token), undefined)
  await auth.setRole(name, 'leader', actor)
  const [g, h] = await Promise.all([login(), login()])
  assert.equal(g.user.role, 'leader')
  await auth.disable(name, actor)
  assert.equal(await auth.current(g.token), undefined)
  assert.equal(await auth.current(h.token), undefined)
  assert.equal(await auth.setRole(name, 'leader', actor), false)
  await assert.rejects(login(), { code: 'INVALID_CREDENTIALS' })
  assert.ok(await auth.current(other.token))
}

test('A04 SQLite 双设备改密、全端退出和停用，跨账号不受影响，操作有记录', async t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  new WorkbenchStore(db)
  const auth = new AccountAuth(db, '')
  await exercise(auth)
  const events = db.prepare('SELECT * FROM workbench_account_events').all()
  for (const action of ['role-leader', 'change-password', 'disable', 'logout-all']) {
    assert.ok(events.some(row => row.action === action))
  }
  assert.ok(events.some(row => row.actor === actor))
  for (const password of [secret, next]) assert.equal(JSON.stringify(events).includes(password), false)
  assert.equal(db.prepare('SELECT role FROM workbench_accounts WHERE username=?').get(name)?.role, 'member')
})

test('A04 PG 双设备改密、全端退出和停用', pgOnly, async () => {
  await isolatedPg(async ({ auth }) => {
    await exercise(auth)
  })
})

test('A04 页面接口验证账号、同源和会话，旧重置接口已移除', async t => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, accountLogin: true })
  t.after(async () => { await app.close(); db.close() })
  const auth = new AccountAuth(db)
  const { token, user } = await auth.register(name, secret, false, undefined, undefined)
  const cookies = { [accountCookie]: token }
  const url = '/api/auth/password', payload = { currentPassword: secret, newPassword: next }
  for (const [headers, status] of [[{ origin: 'https://other.example' }, 403], [{ 'x-workbench-account': 'other' }, 401]] as const) {
    assert.equal((await app.inject({ method: 'POST', url, payload, cookies, headers })).statusCode, status)
  }
  const changed = await app.inject({ method: 'POST', url, payload, cookies, headers: { 'x-workbench-account': user.id } })
  assert.equal(changed.statusCode, 200)
  assert.deepEqual(changed.json(), { ok: true })
  assert.equal((await app.inject({ url: '/api/conversations', cookies })).statusCode, 401)
  assert.equal(app.hasRoute({ method: 'POST', url: '/api/auth/reset' }), false)
  const result = await app.inject({ method: 'POST', url: '/api/auth/reset',
    payload: { username: name, resetCode: 'retired', newPassword: secret } })
  assert.equal(result.statusCode, 404)
  assert.equal(result.cookies.length, 0)
  const device = await auth.login(name, next, undefined)
  const exited = await app.inject({ method: 'POST', url: '/api/auth/logout-all', cookies: { [accountCookie]: device.token } })
  assert.equal(exited.statusCode, 200)
  assert.equal(auth.current(device.token), undefined)
})
