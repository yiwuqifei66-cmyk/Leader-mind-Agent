import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { createConfiguredApp } from '../src/app.js'
import { WikiStore } from '../src/wiki-store.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { importPolicies } from '../src/postgres/import.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import pg from 'pg'
import type { ModelClient } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'

const url = process.env.WORKBENCH_PG_TEST_URL
const message = '请假须提前一天联系带班老师。'
const replacement = '请假须提前两天联系带班老师。'
function policy(version = '1', content = message, id = 'leave') {
  return ['---', 'id: ' + id, 'version: ' + version, 'title: 请假办理', 'source: 合成制度',
    'status: reviewed', 'desensitized: true', 'scope: {"campus":{"kind":"all"},"format":"any"}',
    '---', '## 请假条件', content].join('\n')
}


test('shared workbench routes receive committed imports and enforce Wiki reviewer isolation', { skip: !url }, async () => {
  const connectionString = validatePgTestUrl(url)
  assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
  const schema = 'leader_test_flow_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  const client = new pg.Client({ connectionString })
  let owned = false
  let app: Awaited<ReturnType<typeof createConfiguredApp>> | undefined
  let calls = 0
  const reviewModel: ModelClient = { async generate(request) {
    calls++
    const input = JSON.parse(request.input)
    if (input.claims) return { supported: [1], complete: true, scopeMatches: true, conflict: false, question: '' }
    const text = input.sources[0].text
    return { claims: [{ source: 1, statement: text, quote: text }], question: '' }
  } }
  try {
    const auth = new AccountAuth(db, '', 'member')
    const teacher = await auth.register('teacher_flow', 'Training ExamplePwd123', false, undefined, undefined)
    const member = await auth.register('member_flow', 'Training ExamplePwd987', false, undefined, undefined)
    const cookies = { [accountCookie]: teacher.token }
    const other = { [accountCookie]: member.token }
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    owned = true
    app = await createConfiguredApp({ driver: 'postgres-rehearsal', schema },
      { wikiEnabled: true, wikiReviewerIds: [teacher.user.id] },
      async () => { throw new Error('SQLite services must not load') }, { autoReview: true, reviewModel })
    const get = (path: string, actor = cookies) => app!.inject({ method: 'GET', url: '/api/' + path, cookies: actor })
    assert.deepEqual((await get('wiki/access')).json(), { canReview: true })
    assert.deepEqual((await get('wiki/access', other)).json(), { canReview: false })
    assert.equal((await get('wiki', other)).statusCode, 403)
    assert.equal((await app.inject({ method: 'POST', url: '/api/wiki/auto-review/retry', cookies: other })).statusCode, 403)
    async function waitForPage(version: number) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const dashboard = await get('wiki')
        assert.equal(dashboard.statusCode, 200)
        const { pages, autoReview } = dashboard.json()
        assert.equal(autoReview.failure, '')
        if (!autoReview.running && pages[0]?.version === version) return pages[0]
        await delay(60)
      }
      throw new Error('Missing post-commit review')
    }
    await importPolicies(client, schema, [policy()])
    const first = await waitForPage(1)
    assert.ok(first.body.includes(message))
    const before = calls
    assert.equal((await importPolicies(client, schema, [policy()]))[0]!.imported, false)
    await delay(120)
    assert.equal(calls, before)
    await importPolicies(client, schema, [policy('2', replacement)])
    const second = await waitForPage(2)
    assert.equal(second.id, first.id)
    assert.ok(second.body.includes(replacement))
    const path = 'wiki/pages/' + first.id
    assert.equal((await get(path + '/history')).json().versions.length, 2)
    const withdraw = (actor: typeof cookies) => app!.inject({
      method: 'POST', url: '/api/' + path + '/withdraw', cookies: actor, payload: { version: 2 },
    })
    assert.equal((await withdraw(other)).statusCode, 403)
    assert.equal((await withdraw(cookies)).statusCode, 200)
    assert.deepEqual((await get('wiki')).json().pages, [])
    const file = await app.inject({ method: 'POST', url: '/api/knowledge/documents?fileName=personal.txt',
      cookies, headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('个人测试的资料，只能由本人阅读。') })
    assert.equal(file.statusCode, 201)
    const document = 'knowledge/documents/' + file.json().id
    assert.equal((await get(document, other)).statusCode, 404)
    assert.equal((await get(document)).statusCode, 200)
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/' + document, cookies })).statusCode, 200)
    assert.equal((await get(document)).statusCode, 404)
  } finally {
    await app?.close()
    if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    await client.end()
    await fixture.close()
    db.close()
  }
})

test('shared draft endpoints preserve source keys, require the reviewer and reject stale revisions', { skip: !url }, async () => {
  const connectionString = validatePgTestUrl(url)
  assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
  const schema = 'leader_test_manual_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  const client = new pg.Client({ connectionString })
  let owned = false
  let app: Awaited<ReturnType<typeof createConfiguredApp>> | undefined
  try {
    const auth = new AccountAuth(db, '', 'member')
    const reviewer = await auth.register('review_manual', 'Training ExamplePwd123', false, undefined, undefined)
    const member = await auth.register('ordinary_user', 'Training ExamplePwd987', false, undefined, undefined)
    const cookies = { [accountCookie]: reviewer.token }
    const other = { [accountCookie]: member.token }
    new KnowledgeStore(db).importMarkdown(policy())
    const wiki = new WikiStore(db)
    const key = { documentId: 'leave', version: '1', passageId: 'p1' }
    const page = { id: 'test-leave', kind: 'policy' as const, title: '请假', body: message, aliases: [], links: [], sources: [key] }
    const first = wiki.propose(page, 'test')
    const second = wiki.propose({ ...page, id: 'other-leave' }, 'test')
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    owned = true
    app = await createConfiguredApp({ driver: 'postgres-rehearsal', schema },
      { wikiEnabled: true, wikiReviewerIds: [reviewer.user.id] },
      async () => { throw new Error('Unexpected SQLite connection') }, { autoReview: false })
    const path = '/api/wiki/drafts/' + first.id
    assert.equal((await app.inject({ method: 'GET', url: path + '/sources', cookies: other })).statusCode, 403)
    const sources = await app.inject({ method: 'GET', url: path + '/sources', cookies })
    assert.equal(sources.json().sources[0].text, message)
    const edit = await app.inject({ method: 'PATCH', url: path, cookies, payload: {
      ...page, revision: first.revision, title: '请假手续', sources: [{ ...key, version: '999' }],
    } })
    assert.equal(edit.statusCode, 200)
    const approve = (revision: number, actor = cookies) => app!.inject({
      method: 'POST', url: path + '/approve', cookies: actor, payload: { revision },
    })
    assert.equal((await approve(first.revision)).statusCode, 409)
    assert.equal((await approve(edit.json().revision, other)).statusCode, 403)
    assert.equal((await approve(edit.json().revision)).statusCode, 200)
    const reject = await app.inject({ method: 'POST', url: '/api/wiki/drafts/' + second.id + '/reject',
      cookies, payload: { revision: second.revision } })
    assert.equal(reject.statusCode, 200)
    const view = await app.inject({ method: 'GET', url: '/api/wiki', cookies })
    assert.equal(view.json().pages[0].title, '请假手续')
    assert.equal(view.json().pages[0].sources[0].version, '1')
    assert.equal(view.json().drafts.length, 0)
    const revise = '/api/wiki/pages/' + view.json().pages[0].id + '/revise'
    const post = (url: string, session = cookies) =>
      app!.inject({ method: 'POST', url, cookies: session, payload: { version: 1 } })
    assert.equal((await post(revise, other)).statusCode, 403)
    assert.equal((await post(revise)).statusCode, 200)
    assert.equal((await post('/api/wiki/maintenance/scan')).statusCode, 409)
    assert.equal((await post('/api/wiki/scan', other)).statusCode, 403)
    assert.equal((await post('/api/wiki/scan')).statusCode, 200)
    const after = await app.inject({ method: 'GET', url: '/api/wiki', cookies })
    assert.ok(after.json().drafts.length > 0)
    const scenario = '/api/wiki/scenario-sources'
    assert.equal((await app.inject({ method: 'GET', url: scenario, cookies })).statusCode, 200)
    assert.equal((await app.inject({ method: 'GET', url: scenario, cookies: other })).statusCode, 403)
  } finally {
    await app?.close()
    if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    await client.end()
    await fixture.close()
    db.close()
  }
})
