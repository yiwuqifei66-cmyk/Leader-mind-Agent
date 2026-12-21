import assert from 'node:assert/strict'
import { randomUUID, scryptSync } from 'node:crypto'
import test from 'node:test'
import { AccountAuth } from '../src/account-auth.js'
import { openDatabase } from '../src/database.js'
import { credentials, newPassword, verifyPassword } from '../src/password.js'
import { passwordLength, passwordProblem } from '../src/password-policy.js'
import { WorkbenchStore } from '../src/workbench-store.js'

test('A03 字符计数、常见值、空格、补充平面字符在两端一致', async () => {
  const name = 'training.teacher'
  for (const example of ['abcdefghijklmn', '密码'.repeat(10), 'password123456789',
    name, ' '.repeat(15), '1234567890123456', 'x'.repeat(129), 'abc' + '\ud800' + 'example test']) {
    assert.ok(passwordProblem(example, name))
    await assert.rejects(newPassword(example, name), { code: 'INVALID_PASSWORD' })
  }
  const phrase = '小小教室里的风筝和远方的星星🌟'
  assert.equal(passwordLength(phrase), 15)
  for (const secret of [phrase, ' English phrase with spaces ', '古' + '🌊'.repeat(126) + '岸']) {
    assert.equal(passwordProblem(secret, name), undefined)
    assert.equal(credentials(name, secret).secret, secret)
    const { salt, hash } = await newPassword(secret, name)
    assert.match(hash, /^scrypt\$16384\$8\$5\$[a-f\d]{128}$/)
    assert.equal(await verifyPassword(secret, { passwordSalt: salt, passwordHash: hash }), undefined)
  }
  assert.equal(credentials(name, '云' + '🌊'.repeat(128)).secret, '')
})

test('A03 无前缀旧记录验证失败不修改，成功升级后双读模块能重新登录', async t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const wb = new WorkbenchStore(db), owner = randomUUID()
  wb.createSession(owner)
  const auth = new AccountAuth(db)
  const name = 'legacy.teacher', secret = '旧版 short', salt = '1234567890abcdef'.repeat(2)
  const legacy = scryptSync(secret, salt, 64).toString('hex')
  db.prepare('INSERT INTO workbench_accounts (id,username,owner_id,password_salt,password_hash) VALUES (?,?,?,?,?)')
    .run(randomUUID(), name, owner, salt, legacy)
  const record = () => db.prepare('SELECT password_salt AS salt, password_hash AS hash FROM workbench_accounts').get()!
  await assert.rejects(auth.login(name, secret + '!', undefined), { code: 'INVALID_CREDENTIALS' })
  assert.equal(record().hash, legacy)
  const first = await auth.login(name, secret, undefined)
  const upgraded = record()
  assert.notEqual(upgraded.salt, salt)
  assert.match(String(upgraded.hash), /^scrypt\$16384\$8\$5\$/)
  const second = await new AccountAuth(db).login(name, secret, first.token)
  assert.equal(auth.current(first.token), undefined)
  assert.equal(auth.current(second.token)?.ownerId, owner)
  assert.deepEqual(record(), upgraded)
  await assert.rejects(auth.login(name, secret.trim() + ' ', undefined), { code: 'INVALID_CREDENTIALS' })
})
