import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { AccountAuth, accountCookie, legacyCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { openDatabase, writeTransaction } from '../src/database.js'

function cookieHeader(value: string | string[] | undefined, name: string) {
  const cookie = [value].flat().find((line) => line?.startsWith(`${name}=`))
  assert.ok(cookie, `Missing ${name} cookie`)
  return cookie
}

test('account roles migrate, ignore registration input and resolve server-configured leaders', async (t) => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE workbench_accounts (id TEXT PRIMARY KEY NOT NULL, username TEXT UNIQUE NOT NULL,
    owner_id TEXT UNIQUE NOT NULL REFERENCES sessions(id), password_salt TEXT NOT NULL, password_hash TEXT NOT NULL)`)
  const accounts = new AccountAuth(db, '')
  assert.ok(db.prepare("PRAGMA index_list(workbench_account_sessions)").all().some(({ name }) => name === 'account_sessions_account'))
  const bootstrap = createApp({ db, accountLogin: true })
  t.after(() => bootstrap.close())
  const password = 'Desk-Account-Role-Test'
  const register = (username: string) => bootstrap.inject({ method: 'POST', url: '/api/auth/register',
    payload: { username, password, role: 'leader' } })
  const configured = await register('configured.lead')
  const manual = await register('manual.lead')
  assert.equal(configured.statusCode, 201)
  assert.equal(manual.statusCode, 201)
  assert.equal(configured.json().user.role, 'member')
  assert.equal(manual.json().user.role, 'member')
  assert.ok(accounts.setRole('MANUAL.LEAD', 'leader'))
  assert.equal(accounts.setRole('unknown.user', 'leader'), false)
  const previous = process.env.WORKBENCH_LEADER_USERNAMES
  process.env.WORKBENCH_LEADER_USERNAMES = ' configured.lead , '
  const app = (() => {
    try {
      return createApp({ db, accountLogin: true })
    } finally {
      if (previous === undefined) delete process.env.WORKBENCH_LEADER_USERNAMES
      else process.env.WORKBENCH_LEADER_USERNAMES = previous
    }
  })()
  t.after(() => app.close())
  for (const registration of [configured, manual]) {
    const { id, username } = registration.json().user
    const cookie = cookieHeader(registration.headers['set-cookie'], accountCookie).split(';')[0]!
    assert.deepEqual((await app.inject({ url: '/api/auth/me', headers: { cookie } })).json().user, { id, username, role: 'leader' })
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password, role: 'member' } })
    assert.equal(login.statusCode, 200)
    assert.deepEqual(login.json().user, { id, username, role: 'leader' })
  }
  assert.equal(db.prepare("SELECT role FROM workbench_accounts WHERE username = 'configured.lead'").get()?.role, 'member')
  assert.throws(() => new AccountAuth(db, 'unregistered.lead'), /only existing accounts/u)
})

test('a full rate-limit cache admits a new key and retains recently added counters', () => {
  const db = openDatabase(':memory:')
  try {
    const accounts = new AccountAuth(db, '')
    for (let index = 0; index < 1024; index++) accounts.limit(`test:${index}`, 1)
    assert.doesNotThrow(() => accounts.limit('test:new', 1))
    assert.throws(() => accounts.limit('test:1023', 1), { code: 'AUTH_RATE_LIMITED' })
    assert.doesNotThrow(() => accounts.limit('test:0', 1))
  } finally {
    db.close()
  }
})

test('login counts normalized usernames and IPs separately and clears username failures on success', async (t) => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, accountLogin: true, trustProxy: true })
  t.after(async () => { await app.close(); db.close() })
  const password = 'Desk-Retry-Test-Password'
  const signup = await app.inject({ method: 'POST', url: '/api/auth/register',
    headers: { 'x-forwarded-proto': 'https' }, payload: { username: 'retry.user', password } })
  assert.equal(signup.statusCode, 201)
  assert.match(cookieHeader(signup.headers['set-cookie'], accountCookie), /Secure/iu)
  const login = (username: string, secret: string, address: string) => app.inject({
    method: 'POST', url: '/api/auth/login', headers: { 'x-forwarded-for': address }, payload: { username, password: secret },
  })
  for (let attempt = 0; attempt < 7; attempt++) {
    assert.equal((await login(' RETRY.USER ', 'wrong', '192.0.2.1')).statusCode, 401)
  }
  assert.equal((await login('retry.user', password, '192.0.2.1')).statusCode, 200)
  for (let attempt = 0; attempt < 8; attempt++) {
    assert.equal((await login('retry.user', 'wrong', '192.0.2.2')).statusCode, 401)
  }
  assert.equal((await login('retry.user', password, '192.0.2.3')).statusCode, 429)
  for (let attempt = 0; attempt < 4; attempt++) {
    assert.equal((await login(`other.${attempt}`, 'wrong', '192.0.2.2')).statusCode, 401)
  }
  assert.equal((await login('other.user', 'wrong', '192.0.2.2')).statusCode, 429)
  assert.equal((await login('other.user', 'wrong', '192.0.2.3')).statusCode, 401)
})

test('write transactions preserve begin failures and SQLite-triggered rollbacks', () => {
  const db = openDatabase(':memory:')
  try {
    db.exec('CREATE TABLE records (id INTEGER PRIMARY KEY); BEGIN IMMEDIATE; INSERT INTO records VALUES (1);')
    assert.throws(() => writeTransaction(db, () => assert.fail('the write must not start')), /cannot start a transaction/u)
    assert.equal(db.isTransaction, true)
    db.exec('COMMIT')
    assert.throws(() => writeTransaction(db, () => {
      db.exec('INSERT INTO records VALUES (2); INSERT OR ROLLBACK INTO records VALUES (1);')
    }), /UNIQUE constraint failed/u)
    assert.equal(db.isTransaction, false)
    assert.deepEqual(db.prepare('SELECT id FROM records').all().map(({ id }) => id), [1])
  } finally {
    db.close()
  }
})

test('accounts protect the workbench, retain data on re-login and revoke the old session', async (t) => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, accountLogin: true, chunkDelay: 0 })
  t.after(async () => { await app.close(); db.close() })
  const credentials = { username: 'first.user', password: 'Desk-Account-With-Long-Password' }
  const anonymous = await app.inject({ url: '/api/conversations' })
  assert.equal(anonymous.statusCode, 401)
  assert.equal(anonymous.json().error.code, 'AUTH_REQUIRED')
  assert.equal((await app.inject({ method: 'POST', url: '/api/workbench/session' })).statusCode, 401)
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/register',
    headers: { origin: 'http://other.example' }, payload: credentials })).statusCode, 403)

  const registration = await app.inject({ method: 'POST', url: '/api/auth/register', payload: credentials })
  assert.equal(registration.statusCode, 201)
  const aCookie = cookieHeader(registration.headers['set-cookie'], accountCookie)
  assert.match(aCookie, /HttpOnly/i)
  assert.match(aCookie, /SameSite=Strict/i)
  assert.match(aCookie, /Path=\/api/i)
  const a = { cookie: aCookie.split(';')[0]! }
  const user = registration.json().user
  assert.deepEqual(Object.keys(user).sort(), ['id', 'role', 'username'])
  assert.equal(user.username, credentials.username)
  assert.equal(user.role, 'member')
  const record = db.prepare('SELECT password_salt, password_hash FROM workbench_accounts WHERE id = ?').get(user.id)
  assert.match(String(record?.password_salt), /^[\da-f]{32}$/)
  assert.match(String(record?.password_hash), /^scrypt\$16384\$8\$5\$[\da-f]{128}$/)
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/register',
    payload: { ...credentials, username: 'FIRST.USER' } })).statusCode, 409)
  const wrong = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { ...credentials, password: 'wrong' } })
  assert.equal(wrong.statusCode, 401)
  assert.equal(wrong.json().error.code, 'INVALID_CREDENTIALS')
  assert.equal(wrong.headers['set-cookie'], undefined)
  assert.deepEqual((await app.inject({ url: '/api/auth/me', headers: a })).json().user, user)
  assert.equal((await app.inject({ method: 'POST', url: '/api/workbench/session', headers: a })).statusCode, 200)

  const conversationId = randomUUID()
  assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers: a,
    payload: { id: conversationId } })).statusCode, 200)
  const bSignup = await app.inject({ method: 'POST', url: '/api/auth/register',
    payload: { ...credentials, username: 'second.user' } })
  const b = { cookie: cookieHeader(bSignup.headers['set-cookie'], accountCookie).split(';')[0]! }
  assert.equal(bSignup.statusCode, 201)
  assert.equal((await app.inject({ url: `/api/conversations/${conversationId}`, headers: b })).statusCode, 404)
  assert.equal((await app.inject({ method: 'POST', url: '/api/memory/items',
    headers: { ...b, 'x-workbench-account': user.id }, payload: { text: '来自已切换账号的旧标签页' } })).statusCode, 401)

  const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: a })
  assert.equal(logout.statusCode, 200)
  assert.equal(logout.json().user, null)
  assert.match(cookieHeader(logout.headers['set-cookie'], accountCookie), /expires=/i)
  assert.equal((await app.inject({ url: `/api/conversations/${conversationId}`, headers: a })).statusCode, 401)
  assert.ok((await app.inject({ url: '/api/auth/me', headers: b })).json().user)

  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: credentials })
  assert.equal(login.statusCode, 200)
  const recovered = { cookie: cookieHeader(login.headers['set-cookie'], accountCookie).split(';')[0]! }
  assert.notEqual(recovered.cookie, a.cookie)
  assert.deepEqual(login.json().user, user)
  assert.equal((await app.inject({ url: `/api/conversations/${conversationId}`, headers: recovered })).statusCode, 200)
  db.prepare('UPDATE workbench_account_sessions SET expires_at = 0 WHERE account_id = ?').run(user.id)
  assert.equal((await app.inject({ url: `/api/conversations/${conversationId}`, headers: recovered })).statusCode, 401)
})

test('a verified anonymous cookie can claim existing private data once and only with consent', async (t) => {
  const db = openDatabase(':memory:')
  const prior = createApp({ db, chunkDelay: 0 })
  const app = createApp({ db, accountLogin: true, chunkDelay: 0 })
  t.after(async () => { await app.close(); await prior.close(); db.close() })
  const session = await prior.inject({ method: 'POST', url: '/api/workbench/session' })
  const browser = { cookie: cookieHeader(session.headers['set-cookie'], legacyCookie).split(';')[0]! }
  const id = randomUUID()
  assert.equal((await prior.inject({ method: 'POST', url: '/api/conversations', headers: browser,
    payload: { id } })).statusCode, 200)
  const fileHeaders = { ...browser, 'content-type': 'application/octet-stream' }
  const file = await prior.inject({ method: 'POST', url: `/api/conversations/${id}/attachments?fileName=note.txt`,
    headers: fileHeaders, payload: Buffer.from('旧对话附件') })
  assert.equal(file.statusCode, 201)
  const document = await prior.inject({ method: 'POST', url: '/api/knowledge/documents?fileName=private.md',
    headers: fileHeaders, payload: Buffer.from('## 联调资料\n\n这是原会话的个人资料。') })
  assert.equal(document.statusCode, 201)
  const memory = await prior.inject({ method: 'POST', url: '/api/memory/items', headers: browser,
    payload: { text: '旧会话记忆', kind: 'preference' } })
  assert.equal(memory.statusCode, 201)
  const resources = [
    `/api/conversations/${id}`,
    `/api/conversations/${id}/attachments/${file.json().attachmentId}`,
    `/api/knowledge/documents/${document.json().id}`,
    '/api/memory/items',
  ]

  assert.equal((await app.inject({ url: '/api/auth/me' })).json().legacyAvailable, false)
  assert.equal((await app.inject({ url: '/api/auth/me', headers: browser })).json().legacyAvailable, true)
  assert.equal((await app.inject({ url: resources[0], headers: browser })).statusCode, 401)
  const password = 'Desk-Account-With-Long-Password'
  const withoutConsent = await app.inject({ method: 'POST', url: '/api/auth/register', headers: browser,
    payload: { username: 'no-consent', password } })
  assert.equal(withoutConsent.statusCode, 201)
  const other = { cookie: cookieHeader(withoutConsent.headers['set-cookie'], accountCookie).split(';')[0]! }
  for (const url of resources.slice(0, 3)) assert.equal((await app.inject({ url, headers: other })).statusCode, 404)
  assert.deepEqual((await app.inject({ url: '/api/memory/items', headers: other })).json().items, [])

  const confirmed = await app.inject({ method: 'POST', url: '/api/auth/register', headers: browser,
    payload: { username: 'confirmed', password, claimLegacy: true } })
  assert.equal(confirmed.statusCode, 201)
  assert.match(cookieHeader(confirmed.headers['set-cookie'], legacyCookie), /expires=/i)
  const owner = { cookie: cookieHeader(confirmed.headers['set-cookie'], accountCookie).split(';')[0]! }
  for (const url of resources) assert.equal((await app.inject({ url, headers: owner })).statusCode, 200)
  assert.equal((await app.inject({ url: '/api/memory/items', headers: owner })).json().items[0].id, memory.json().id)
  assert.equal((await app.inject({ url: '/api/auth/me', headers: browser })).json().legacyAvailable, false)
  assert.equal((await prior.inject({ url: resources[0], headers: browser })).statusCode, 404)

  const replay = await app.inject({ method: 'POST', url: '/api/auth/register', headers: browser,
    payload: { username: 'replay', password, claimLegacy: true } })
  assert.equal(replay.statusCode, 409)
  assert.equal(replay.json().error.code, 'LEGACY_UNAVAILABLE')
  assert.equal(db.prepare("SELECT id FROM workbench_accounts WHERE username = 'replay'").get(), undefined)
})
