import { randomUUID } from 'node:crypto'
import { createApp } from '../src/app.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { createAcademicAgent } from '../src/agent/index.js'
import { fixtureModel } from './structured-fixture.js'

test('SQLite resolves live version and withdraws evidence during review', async t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const store = new KnowledgeStore(db)
  store.importMarkdown('---\nid: test-policy\nversion: 1\ntitle: 交接制度\nsource: 合成\nstatus: reviewed\n---\n\n## 交接\n交接需要记录时间和地点。')
  const agent = createAcademicAgent({
    model: fixtureModel(),
    search: (_, query) => store.search(query).map(hit => ({ ...hit, referenceId: 'observed' })),
    verifyReferences: () => store.isCurrent('test-policy', '1'),
    verifier: async () => {
      store.withdraw('test-policy', '1')
      return { pass: true, issues: [] }
    },
  })
  const output: string[] = []
  const result = await agent.generate({ runId: 'test', question: '交接制度', history: [] },
    delta => output.push(delta), new AbortController().signal)
  assert.equal(store.isCurrent('test-policy', '1'), false)
  assert.equal(result.kind, 'needs_verification')
  assert.deepEqual([result.referenceIds, output], [[], []])
})

for (const [field, mutation] of [
  ['status', "UPDATE knowledge_documents SET status='sample' WHERE document_id='scope-rule'"],
  ['visibility', "UPDATE knowledge_documents SET owner_session='other' WHERE document_id='scope-rule'"],
  ['body', "UPDATE knowledge_passages SET text='如下。' WHERE document_id='scope-rule'"],
  ['scope', "UPDATE knowledge_documents SET scope_json=NULL WHERE document_id='scope-rule'"],
  ['category', "UPDATE knowledge_documents SET category='leader_script' WHERE document_id='scope-rule'"],
]) {
  test('RunService rechecks ' + field + ' after verifier, before the first SSE delta', async t => {
    const db = openDatabase(':memory:')
    let changes = 0
    const app = createApp({ db, model: { async generate(request, signal) {
      request.onThinking?.('不可见思考')
      if (JSON.parse(request.input).candidate) {
        db.exec(mutation)
        changes++
      }
      return fixtureModel('method').generate(request, signal)
    } } })
    t.after(async () => { await app.close(); db.close() })
    new KnowledgeStore(db).importMarkdown(['---', 'id: scope-rule', 'version: 1', 'title: 交接制度',
      'source: 合成', 'status: reviewed', 'scope: {"campus":{"kind":"all"},"format":"any"}',
      '---', '## 交接', '交接需要记录时间和地点。'].join('\n'))
    const session = await app.inject({ method: 'POST', url: '/api/workbench/session' })
    const headers = { cookie: String(session.headers['set-cookie']).split(';')[0]! }
    const id = randomUUID()
    await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id } })
    const sent = await app.inject({ method: 'POST', headers, url: '/api/conversations/' + id + '/messages',
      payload: { requestId: randomUUID(), question: '交接制度' } })
    const url = '/api/runs/' + sent.json().runId
    const events = await app.inject({ headers, url: url + '/events' })
    const run = (await app.inject({ headers, url })).json()
    assert.equal(changes, 1)
    assert.equal(run.answer.kind, 'needs_verification')
    assert.deepEqual(run.answer.citations, [])
    assert.equal(run.text, '')
    assert.doesNotMatch(events.body, /event: (delta|thinking)|不可见思考|记录时间和地点/u)
  })
}
