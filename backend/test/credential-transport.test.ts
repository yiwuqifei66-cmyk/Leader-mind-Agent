import assert from 'node:assert/strict'
import test from 'node:test'
import { AccountAuth } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { credentialTransport } from '../src/credential-transport.js'
import { openDatabase } from '../src/database.js'

test('A02 production validates the peer and HTTPS before parsing credentials, with no credential logs', async t => {
  const prior = { NODE_ENV: process.env.NODE_ENV, WORKBENCH_TRUSTED_PROXY_IPS: process.env.WORKBENCH_TRUSTED_PROXY_IPS }
  process.env.NODE_ENV = 'production'
  process.env.WORKBENCH_TRUSTED_PROXY_IPS = '192.0.2.9'
  const db = openDatabase(':memory:')
  t.after(() => {
    db.close()
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  let messages = ''
  const app = createApp({ db, accountLogin: true, trustProxy: true, logger: { write: line => { messages += line } } })
  t.after(() => app.close())
  const auth = new AccountAuth(db)
  const username = 'training.user', password = 'Synthetic test for TLS only 42'
  const invitation = auth.issueInvitation(username)
  const url = '/api/auth/register'
  for (const [remoteAddress, protocol] of [
    ['127.0.0.1', undefined], ['192.0.2.9', 'http'], ['192.0.2.9', 'http, https'], ['192.0.2.8', 'https'],
  ] as const) {
    const headers = { 'content-type': 'application/json', ...(protocol ? { 'x-forwarded-proto': protocol } : {}) }
    const blocked = await app.inject({ method: 'POST', url, headers, remoteAddress, payload: '{' })
    assert.equal(blocked.statusCode, 403)
    assert.equal(blocked.json().error.code, 'HTTPS_REQUIRED')
    assert.equal(blocked.headers['cache-control'], 'no-store')
    assert.equal(blocked.cookies.length, 0)
  }
  const headers = { host: 'workspace.example', origin: 'https://workspace.example', 'x-forwarded-proto': 'https' }
  const result = await app.inject({ method: 'POST', url, remoteAddress: '192.0.2.9', headers,
    payload: { username, password, invitation } })
  assert.equal(result.statusCode, 201)
  assert.equal(result.headers['cache-control'], 'no-store')
  const cookie = result.cookies[0]!
  assert.ok(cookie.secure && cookie.httpOnly && String(cookie.sameSite).toLowerCase() === 'strict')
  const failure = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '192.0.2.9', headers,
    payload: { username, password: password + 'wrong' } })
  assert.equal(failure.statusCode, 401)
  app.log.info({ password, invitation, req: { headers: { cookie: cookie.value }, body: { password } } }, 'synthetic')
  assert.match(messages, /synthetic/)
  for (const secret of [password, invitation, cookie.value]) {
    assert.equal((messages + result.body + failure.body).includes(secret), false)
  }
})

test('A02 proxy allowlist rejects ranges, names and extra hops', () => {
  assert.throws(() => credentialTransport(true, { WORKBENCH_TRUSTED_PROXY_IPS: 'example.com' }))
  assert.throws(() => credentialTransport(true, { WORKBENCH_TRUSTED_PROXY_IPS: '192.0.2.0/24' }))
  const { trustProxy } = credentialTransport(true, { WORKBENCH_TRUSTED_PROXY_IPS: '192.0.2.9' })
  assert.ok(trustProxy && trustProxy('192.0.2.9', 0) && !trustProxy('192.0.2.9', 1))
})
