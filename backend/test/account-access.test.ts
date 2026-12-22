import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { registrationMode } from '../src/account-access.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { WorkbenchStore } from '../src/workbench-store.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { openPostgresRehearsal } from '../src/postgres/connection.js'
import { createPostgresPilot } from '../src/postgres/pilot-app.js'

const password = 'Synthetic teacher fixture 2026'
const denied = { code: 'INVALID_GRANT' }
function invitations() {
  const before = process.env.WORKBENCH_REGISTRATION
  process.env.WORKBENCH_REGISTRATION = 'invite'
  return () => {
    if (before === undefined) delete process.env.WORKBENCH_REGISTRATION
    else process.env.WORKBENCH_REGISTRATION = before
  }
}

test('A01 production defaults to invitations, explicit open or closed overrides, local stays open', () => {
  assert.equal(registrationMode({ NODE_ENV: 'production' }), 'invite')
  assert.equal(registrationMode({ NODE_ENV: 'production', WORKBENCH_REGISTRATION: 'open' }), 'open')
  assert.equal(registrationMode({ WORKBENCH_STORAGE: 'postgres-production' }), 'invite')
  assert.equal(registrationMode({ NODE_ENV: 'production', WORKBENCH_REGISTRATION: 'closed' }), 'closed')
  assert.equal(registrationMode({}), 'open')
  assert.throws(() => registrationMode({ WORKBENCH_REGISTRATION: 'typo' }))
})

test('A01 invitation is bound, expiring, revocable, atomic and consumed once even under concurrency', async () => {
  const db = openDatabase(':memory:')
  const restore = invitations()
  try {
    new WorkbenchStore(db)
    const auth = new AccountAuth(db, '', 'leader')
    const use = (name: string, token?: string, claim = false) =>
      auth.register(name, password, claim, undefined, undefined, token)
    const code = auth.issueInvitation('teacher')
    await assert.rejects(use('teacher'), denied)
    await assert.rejects(use('other', code), denied)
    auth.revokeInvitation('teacher')
    await assert.rejects(use('teacher', code), denied)
    const expired = auth.issueInvitation('teacher')
    db.exec('UPDATE workbench_account_grants SET expires_at=0')
    await assert.rejects(use('teacher', expired), denied)
    const fresh = auth.issueInvitation('TEACHER')
    await assert.rejects(use('teacher', fresh, true), { code: 'LEGACY_UNAVAILABLE' })
    const results = await Promise.allSettled([use('teacher', fresh), use('teacher', fresh)])
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
    await assert.rejects(use('teacher', fresh), denied)
    assert.equal(db.prepare('SELECT count(*) n FROM workbench_account_grants').get()!.n, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM workbench_accounts').get()!.n, 1)
  } finally { restore(); db.close() }
})

test('A01 restricted signup ignores global trial elevation, team and Wiki privileges remain separate', async () => {
  const restore = invitations()
  const db = openDatabase(':memory:')
  const app = createApp({ db, accountLogin: true, defaultRole: 'leader', wikiEnabled: true, wikiMaintenanceEnabled: false })
  try {
    const auth = new AccountAuth(db, '', 'leader')
    assert.equal((await app.inject('/api/auth/me')).json().registration, 'invite')
    const register = (invitation?: string) => app.inject({ method:'POST', url:'/api/auth/register',
      payload: { username:'teacher', role:'leader', password, invitation } })
    assert.equal((await register()).statusCode,403)
    const r = await register(auth.issueInvitation('teacher'))
    assert.equal(r.statusCode,201)
    const cookies = { [accountCookie]: r.cookies.find(c => c.name === accountCookie)!.value }
    assert.equal(r.json().user.role,'member')
    assert.equal((await app.inject({ url:'/api/conversations',cookies })).statusCode,200)
    new KnowledgeStore(db).importMarkdown('---\nid: school-policy\nversion: 1\ntitle: 流程\nsource: 合成\nstatus: reviewed\n---\n## 申请\n申请时请核实上课地点和时间。')
    assert.equal((await app.inject({ method:'POST',url:'/api/knowledge/documents/school-policy/file?fileName=demo.txt',
      cookies,headers:{'content-type':'application/octet-stream'},payload:Buffer.from('仅限演练') })).statusCode,403)
    auth.setRole('teacher','leader')
    assert.equal((await app.inject({url:'/api/auth/me',cookies})).json().user.role,'leader')
    assert.equal((await app.inject({url:'/api/wiki/access',cookies})).json().canReview,false)
    auth.setRole('teacher','member')
    assert.equal((await app.inject({url:'/api/auth/me',cookies})).json().user.role,'member')
    assert.equal((await auth.login('teacher',password,undefined)).user.role,'member')
  } finally { restore();await app.close();db.close() }
})

const url = process.env.WORKBENCH_PG_TEST_URL
test('A01 PG connection factory fixes member role and consumes an invitation in the account transaction', { skip:!url }, async () => {
  assert.equal(new URL(url!).host,'127.0.0.1:56547')
  assert.equal(new URL(url!).pathname,'/leader_pg_test')
  const { validatePgTestUrl } = await import('../src/postgres/migration-cli.js')
  const schema = 'leader_test_invite_'+randomUUID().replaceAll('-','')
  const db = openDatabase(':memory:')
  const fixture = createApp({db,wikiEnabled:true,wikiMaintenanceEnabled:false})
  const client = new pg.Client({connectionString:validatePgTestUrl(url!)})
  const restore = invitations(), previous = process.env.WORKBENCH_DEFAULT_ROLE
  process.env.WORKBENCH_DEFAULT_ROLE = 'leader'
  let owned = false
  let store: Awaited<ReturnType<typeof openPostgresRehearsal>>|undefined
  let app: Awaited<ReturnType<typeof createPostgresPilot>>|undefined
  try {
    await client.connect()
    await migrateSqliteToPostgres(db,client,schema,{apply:true,withSearch:true})
    owned = true
    store = await openPostgresRehearsal(schema)
    app = await createPostgresPilot(schema)
    const auth = store.auth
    const use = (invitation:string,username='teacher') => app!.inject({method:'POST',url:'/api/auth/register',
      payload:{username,invitation,password,role:'leader'}})
    const code = await auth.issueInvitation('teacher')
    assert.equal((await use(code,'other')).statusCode,403)
    await auth.revokeInvitation('teacher')
    assert.equal((await use(code)).statusCode,403)
    const fresh = await auth.issueInvitation('teacher')
    const results = await Promise.all([use(fresh),use(fresh)])
    assert.deepEqual(results.map(x=>x.statusCode).sort(),[201,403])
    const r = results.find(x=>x.statusCode===201)!
    assert.equal(r.json().user.role,'member')
    const token = r.cookies.find(c=>c.name===accountCookie)!.value
    assert.equal((await auth.current(token))?.user.role,'member')
    await auth.setRole('teacher','leader')
    assert.equal((await auth.current(token))?.user.role,'leader')
    await auth.setRole('teacher','member')
    assert.equal((await auth.current(token))?.user.role,'member')
  } finally {
    restore()
    if(previous===undefined) delete process.env.WORKBENCH_DEFAULT_ROLE
    else process.env.WORKBENCH_DEFAULT_ROLE = previous
    await app?.close(); await store?.close()
    if(owned) await client.query('DROP SCHEMA "'+schema+'" CASCADE')
    await client.end(); await fixture.close(); db.close()
  }
})
