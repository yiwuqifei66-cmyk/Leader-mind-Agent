import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import type { ModelClient } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import { RequestError } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { replaceRehearsalPolicy } from '../src/postgres/policy.js'
import { searchWiki } from '../src/postgres/search.js'
import { PostgresWikiReview } from '../src/postgres/wiki-review.js'

const url = process.env.WORKBENCH_PG_TEST_URL
const message = '请假须提前一天联系带班老师。'
const replacement = '请假须提前两天联系带班老师。'
function policy(version = '1', content = message, id = 'leave') {
  return ['---', 'id: ' + id, 'version: ' + version, 'title: 请假办理', 'source: 合成制度',
    'status: reviewed', 'desensitized: true', 'scope: {"campus":{"kind":"all"},"format":"any"}',
    '---', '## 请假条件', content].join('\n')
}

test('PG Wiki publishes verified changes once, prevents stale approvals and honors withdrawals', { skip: !url }, async () => {
  const connectionString = validatePgTestUrl(url)
  const target = new URL(connectionString)
  assert.equal(target.hostname, '127.0.0.1')
  assert.equal(target.port, '56547')
  const schema = 'leader_test_wiki_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  const client = new pg.Client({ connectionString })
  const pool = new pg.Pool({ connectionString, max: 4 })
  let owned = false
  let conflict = true
  let calls = 0
  let onDraft: (() => Promise<void>) | undefined
  const model: ModelClient = { async generate(request) {
    calls++
    assert.doesNotMatch(request.input, /待核内容禁止传出/)
    const input = JSON.parse(request.input)
    if (input.claims) return { supported: [1], complete: true, scopeMatches: true, conflict, question: conflict ? '请假时间冲突' : '' }
    if (onDraft) {
      const change = onDraft
      onDraft = undefined
      await change()
    }
    const text = input.sources[0].text
    return { claims: [{ source: 1, statement: text, quote: text }], question: '' }
  } }
  const review = new PostgresWikiReview(pool, schema, model)
  const unavailable = new PostgresWikiReview(pool, schema)
  try {
    const knowledge = new KnowledgeStore(db)
    knowledge.importMarkdown(policy())
    knowledge.importMarkdown(policy('1', '待核内容禁止传出。', 'unverified').replace('reviewed', 'sample'))
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    owned = true
    await client.query(`SET search_path TO "${schema}"`)

    // Exercise both migration and a workspace created before origin links existed.
    assert.equal((await client.query('SELECT * FROM wiki_origin_links')).rowCount, 0)
    await client.query('ALTER TABLE wiki_origin_links RENAME TO legacy_empty_links')
    assert.deepEqual((await review.dashboard()).pages, [])
    assert.equal((await client.query("SELECT to_regclass('wiki_origin_links') AS target")).rows[0].target, null)
    await unavailable.run()
    const blocked = await unavailable.snapshot()
    assert.equal(blocked.failure, '')
    assert.equal(blocked.published, 0)
    assert.equal(blocked.exceptions.length, 2)
    await review.run(true)
    assert.equal(calls, 2)
    assert.ok((await review.snapshot()).exceptions.some(entry => entry.question.includes('制度冲突')))
    assert.equal((await review.dashboard()).pages.length, 0)
    conflict = false
    await Promise.all([review.run(true), review.run(true)])
    const first = await review.dashboard()
    assert.equal(first.autoReview.failure, '')
    assert.equal(first.autoReview.published, 1)
    assert.equal(first.autoReview.exceptions.length, 1)
    assert.equal(first.logs.filter(row => row.action === 'approve').length, 1)
    assert.equal(first.drafts.length, 0)
    const page = first.pages[0]!
    assert.equal(page.version, 1)
    assert.ok(page.body.includes(message))
    assert.equal((await searchWiki(client, '请假办理'))[0]?.id, page.id)
    assert.equal((await review.history(page.id)).length, 1)
    const pins = await client.query('SELECT origin_id, origin_passage_id, origin_sha256 FROM wiki_origin_links')
    assert.deepEqual(pins.rows, [{
      origin_id: 'leave', origin_passage_id: 'p1',
      origin_sha256: createHash('sha256').update(policy()).digest('hex'),
    }])
    // A changed heading outside the cited passage must invalidate the whole page.
    await client.query("UPDATE knowledge_documents SET markdown=markdown || chr(10) || '## 新增' WHERE document_id='leave'")
    assert.equal((await review.dashboard()).pages[0]?.stale, true)
    assert.equal((await searchWiki(client, '请假办理')).length, 0)
    await client.query("UPDATE knowledge_documents SET markdown=$1 WHERE document_id='leave'", [policy()])
    assert.equal((await review.dashboard()).pages[0]?.stale, false)

    async function replace(expectedVersion: string, version: string, text: string) {
      const markdown = policy(version, text)
      await replaceRehearsalPolicy(client, schema, {
        documentId: 'leave', expectedVersion, markdown,
        approvedSha256: createHash('sha256').update(markdown).digest('hex'),
      })
    }
    await replace('1', '2', '请假须提前三天联系带班老师。')
    onDraft = () => replace('2', '3', replacement)
    await review.run()
    const versions = await review.history(page.id)
    assert.equal(versions.length, 2)
    assert.equal(versions[0]?.sources[0]?.version, '3')
    assert.ok(versions[0]?.body.includes(replacement))
    assert.ok(versions[1]?.body.includes(message))
    await assert.rejects(review.withdraw(page.id, 1, 'reviewer'), e => e instanceof RequestError && e.statusCode === 409)
    await review.withdraw(page.id, 2, 'reviewer')
    await review.run(true)
    const withdrawn = await review.dashboard()
    assert.equal(withdrawn.pages.length, 0)
    assert.equal(withdrawn.autoReview.published, 0)
    assert.equal(withdrawn.logs[0]?.action, 'withdraw')
    assert.equal((await review.history(page.id)).length, 2)
    assert.equal((await searchWiki(client, '请假办理')).length, 0)
  } finally {
    try {
      await Promise.all([review.stop(), unavailable.stop(), fixture.close()])
      if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    } finally {
      db.close()
      await Promise.all([client.end(), pool.end()])
    }
  }
})
