import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'

function cookieValue(header: string | string[] | undefined, name: string): string {
  const entries = Array.isArray(header) ? header : header ? [header] : []
  const match = entries.find((item) => item.startsWith(`${name}=`))
  assert.ok(match, `expected cookie ${name}`)
  return match.split(';')[0]!
}

test('WORKBENCH_DEFAULT_ROLE=leader promotes trial sessions without mutating stored member role', async (t) => {
  const db = openDatabase(':memory:')
  const trialApp = createApp({ db, accountLogin: true, defaultRole: 'leader', chunkDelay: 0 })
  t.after(async () => {
    await trialApp.close()
    db.close()
  })

  new KnowledgeStore(db).importMarkdown(`---
id: shared-role-doc
version: 1
title: 团队共享测试资料
source: 教务测试制度
status: reviewed
---
## 说明
共享资料正文。
`)

  const reg = await trialApp.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { username: 'trial.teacher', password: 'Training password123' },
  })
  assert.equal(reg.statusCode, 201)
  assert.equal(reg.json().user.role, 'leader')
  const cookie = cookieValue(reg.headers['set-cookie'], accountCookie)

  const me = await trialApp.inject({ url: '/api/auth/me', headers: { cookie } })
  assert.equal(me.statusCode, 200)
  assert.equal(me.json().user.role, 'leader')

  // 数据库持久化列仍保持 member，确保关闭开关后自动恢复普通权限
  const stored = db.prepare("SELECT role FROM workbench_accounts WHERE username = 'trial.teacher'").get() as { role: string }
  assert.equal(stored.role, 'member')

  // 试用期 leader 开关开启时可给团队资料上传原件
  const uploadOk = await trialApp.inject({
    method: 'POST',
    url: '/api/knowledge/documents/shared-role-doc/file?fileName=trial.pdf',
    headers: { cookie, 'content-type': 'application/octet-stream' },
    payload: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'),
  })
  assert.equal(uploadOk.statusCode, 200)

  // 关闭默认 leader 开关后，同一账号重新查询自动恢复为 member 且团队上传被拦截为 403
  const prodApp = createApp({ db, accountLogin: true, defaultRole: 'member', chunkDelay: 0 })
  t.after(async () => { await prodApp.close() })

  const prodMe = await prodApp.inject({ url: '/api/auth/me', headers: { cookie } })
  assert.equal(prodMe.statusCode, 200)
  assert.equal(prodMe.json().user.role, 'member')

  const uploadDenied = await prodApp.inject({
    method: 'POST',
    url: '/api/knowledge/documents/shared-role-doc/file?fileName=denied.pdf',
    headers: { cookie, 'content-type': 'application/octet-stream' },
    payload: Buffer.from('%PDF-1.4\n%%EOF\n'),
  })
  assert.equal(uploadDenied.statusCode, 403)
})

test('AccountAuth rejects invalid WORKBENCH_DEFAULT_ROLE values', () => {
  const db = openDatabase(':memory:')
  const previous = process.env.WORKBENCH_DEFAULT_ROLE
  process.env.WORKBENCH_DEFAULT_ROLE = 'admin'
  try {
    assert.throws(() => new AccountAuth(db, ''), /WORKBENCH_DEFAULT_ROLE/u)
  } finally {
    if (previous === undefined) delete process.env.WORKBENCH_DEFAULT_ROLE
    else process.env.WORKBENCH_DEFAULT_ROLE = previous
    db.close()
  }
})

test('static hosting serves SPA assets safely while protecting API routes and blocking traversal', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'leader-static-'))
  const distDir = join(root, 'dist')
  mkdirSync(join(distDir, 'assets'), { recursive: true })
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><body>Leader UI</body></html>')
  writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("ok")')
  writeFileSync(join(root, 'secret.txt'), 'top-secret')

  const db = openDatabase(':memory:')
  const app = createApp({ db, staticDir: distDir, chunkDelay: 0 })
  t.after(async () => {
    await app.close()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  const health = await app.inject({ url: '/api/health' })
  assert.equal(health.statusCode, 200)
  assert.deepEqual(health.json(), { ok: true })

  const index = await app.inject({ url: '/' })
  assert.equal(index.statusCode, 200)
  assert.match(String(index.headers['content-type']), /text\/html/u)
  assert.match(index.body, /Leader UI/u)
  assert.equal(index.headers['cache-control'], 'no-store')

  const spa = await app.inject({ url: '/conversations/demo' })
  assert.equal(spa.statusCode, 200)
  assert.match(spa.body, /Leader UI/u)

  const asset = await app.inject({ url: '/assets/app.js' })
  assert.equal(asset.statusCode, 200)
  assert.match(String(asset.headers['content-type']), /text\/javascript/u)
  assert.match(String(asset.headers['cache-control']), /immutable/u)

  const missingAsset = await app.inject({ url: '/assets/not-found.js' })
  assert.equal(missingAsset.statusCode, 404)

  const traversal1 = await app.inject({ url: '/../secret.txt' })
  assert.equal(traversal1.statusCode, 404)
  assert.doesNotMatch(traversal1.body, /top-secret/u)

  const traversal2 = await app.inject({ url: '/%2e%2e/secret.txt' })
  assert.equal(traversal2.statusCode, 404)
  assert.doesNotMatch(traversal2.body, /top-secret/u)

  const apiMissing = await app.inject({ url: '/api/does-not-exist' })
  assert.equal(apiMissing.statusCode, 404)
  assert.equal(apiMissing.json().error.code, 'NOT_FOUND')
})
