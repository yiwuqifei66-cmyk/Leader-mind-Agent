import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { isolatedPg, pgOnly } from './isolated-pg.js'
import { verifiedWikiVersions } from '../src/postgres/trace-check.js'
import pg from 'pg'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { openPostgresRehearsal } from '../src/postgres/connection.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { searchKnowledge, searchWiki } from '../src/postgres/search.js'
import { digest } from '../src/wiki-auto-sources.js'
import { WikiStore } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const documentId = 'edu-verified-card'
const key = { documentId, version: '1', passageId: 'p1' }
const answer = () => ({ id: randomUUID(), kind: 'answered' as const, title: '校车制卡', steps: ['交申请单'], citations: [] })
const md = (id: string, title: string, body: string, source = '合成', version = '1') => [
  '---', 'id: ' + id, 'version: ' + version, 'title: ' + title, 'source: ' + source,
  'status: ' + (id === 'origin' ? 'sample' : 'reviewed'), 'desensitized: true',
  'scope: {"campus":{"kind":"all"},"format":"any"}', '---', '## 条款', body,
].join('\n')
const body = '校车制卡需要蓝色申请单，交给教务。'
function fixture(t: TestContext) {
  const db = openDatabase(':memory:')
  const app = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  t.after(async () => { await app.close(); db.close() })
  const wb = new WorkbenchStore(db), owner = randomUUID()
  wb.createSession(owner)
  const { knowledge, wiki } = seedCard(db)
  return { db, wb, owner, knowledge, wiki }
}

function seedCard(db: ReturnType<typeof openDatabase>) {
  const knowledge = new KnowledgeStore(db), wiki = new WikiStore(db)
  const original = md('origin', '原件', body)
  knowledge.importMarkdown(original)
  knowledge.importMarkdown(md('independent', '值班安排', '值班老师请在下班前登记值班结果。'))
  db.prepare("INSERT INTO wiki_source_assessments VALUES ('origin','1',?,'reference','','2026-12-01')").run(digest(original))
  knowledge.importMarkdown(md(documentId, '校车制卡', body, '教务共享资料逐条核对摘录 · origin@1#p1'))
  assert.equal(knowledge.preview(documentId, '1', 'p1'), null)
  const draft = wiki.propose({ id: 'card', title: '校车制卡', body: '- [S1] ' + body,
    aliases: [], links: [], kind: 'policy', sources: [key] }, 'author')
  wiki.approve(draft.id, draft.revision, 'reviewer')
  return { knowledge, wiki }
}

test('K01 普通检索、知识页、阅读、文件和预览采用同一份原件及发布审批记录', t => {
  const { db, knowledge: k, wiki } = fixture(t)
  function expectLive(expected: boolean) {
    assert.equal(wiki.search('校车制卡').length > 0, expected)
    assert.equal(k.search('校车制卡').some(row => row.documentId === documentId), expected)
    assert.equal(k.readDocument(documentId).length > 0, expected)
    assert.equal(!!k.preview(documentId, '1', 'p1'), expected)
    assert.equal(k.catalog().some(row => row.documentId === documentId), expected)
    assert.equal(!!k.downloadMarkdown(documentId), expected)
    assert.equal(k.fileDocuments(undefined, documentId).length > 0, expected)
    assert.equal(k.isCurrent('independent', '1'), true)
    assert.equal(k.search('值班安排')[0]?.documentId, 'independent')
  }
  expectLive(true)
  for (const update of [
    "UPDATE knowledge_documents SET withdrawn=1, active=0 WHERE document_id='origin'",
    "UPDATE knowledge_documents SET markdown=markdown||char(10) WHERE document_id='origin'",
    "UPDATE knowledge_passages SET text='发生变化的原文内容' WHERE document_id='origin'",
    "DELETE FROM knowledge_passages WHERE document_id='origin'",
    "UPDATE wiki_source_assessments SET disposition='question'",
    "DELETE FROM wiki_source_assessments",
    "UPDATE wiki_origin_links SET source_sha256='changed'",
    "DELETE FROM wiki_origin_links",
  ]) {
    db.exec('SAVEPOINT recheck')
    db.exec(update)
    expectLive(false)
    db.exec('ROLLBACK TO recheck; RELEASE recheck')
    expectLive(true)
  }
  k.importMarkdown(md('origin', '原件', body, '合成', '2'))
  expectLive(false)
})

test('K01 已登记后再撤回会回滚整次答复，原版本恢复并通过核验后可以重新引用', t => {
  const { db, wb, owner, knowledge: k } = fixture(t)
  const conversation = randomUUID()
  wb.createConversation(owner, conversation)
  const { runId } = wb.submit(owner, conversation, randomUUID(), '校车制卡需要什么？').submission
  const reference = wb.registerReference(runId, key)
  assert.equal(k.withdraw('origin', '1'), true)
  assert.throws(() => wb.registerReference(runId, key), { code: 'WIKI_CHANGED' })
  assert.throws(() => wb.complete(runId, answer(), [reference]), { code: 'WIKI_CHANGED' })
  assert.equal(wb.canPreview(owner, key), false)
  assert.equal(db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status, 'running')
  db.exec("UPDATE knowledge_documents SET withdrawn=0,active=1 WHERE document_id='origin'")
  assert.equal(wb.complete(runId, answer(), [reference]).status, 'completed')
  assert.equal(wb.canPreview(owner, key), true)
  k.withdraw('origin', '1')
  assert.equal(k.preview(documentId, '1', 'p1'), null)
})

const url = process.env.WORKBENCH_PG_TEST_URL
test('K01 PG 原文撤回后检索、登记与事务提交均停止，恢复后复核', { skip: !url }, async t => {
  assert.equal(new URL(url!).host, '127.0.0.1:56547')
  assert.equal(new URL(url!).pathname, '/leader_pg_test')
  const { db, owner } = fixture(t)
  const client = new pg.Client({ connectionString: validatePgTestUrl(url!) })
  const schema = 'leader_test_trace_' + randomUUID().replaceAll('-', '')
  let migrated = false, store: Awaited<ReturnType<typeof openPostgresRehearsal>> | undefined
  try {
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    migrated = true
    await client.query('SET search_path TO "' + schema + '"')
    store = await openPostgresRehearsal(schema)
    const id = (await store.workbench.createConversation(owner, '合成测试')).id
    const { runId, sequence } = await store.workbench.submit(owner, id, randomUUID(), '校车制卡需要什么？')
    const match = await store.evidence.register(owner, runId, key)
    for (const live of [true, false, true]) {
      await client.query("UPDATE knowledge_documents SET active=$1,withdrawn=$2 WHERE document_id='origin'", live ? [1, 0] : [0, 1])
      assert.equal((await searchKnowledge(client, '校车制卡')).some(row => row.documentId === documentId), live)
      assert.equal((await searchWiki(client, '校车制卡')).length > 0, live)
      assert.equal((await store.knowledge.readDocument(owner, documentId)).length > 0, live)
      assert.equal((await store.evidence.registerMatches(owner, runId, [match])).length > 0, live)
      if (!live) {
        await assert.rejects(store.evidence.publish(owner, runId, sequence, answer(), [match.referenceId], body), { code: 'WIKI_CHANGED' })
        assert.equal((await client.query('SELECT published::int AS published FROM run_references WHERE id=$1', [match.referenceId])).rows[0].published, 0)
      }
    }
    await store.evidence.publish(owner, runId, sequence, answer(), [match.referenceId], body)
    await client.query("UPDATE knowledge_documents SET active=0,withdrawn=1 WHERE document_id='origin'")
    await assert.rejects(store.evidence.preview(owner, runId, key), { code: 'WIKI_CHANGED' })
  } finally {
    await store?.close()
    if (migrated) await client.query('DROP SCHEMA "' + schema + '" CASCADE')
    await client.end()
  }
})

test('O04 two live pages with unrelated inactive policies', pgOnly, async t => {
  for (const round of [1, 2]) {
    await isolatedPg(async (store, client) => {
      let previous = 0
      for (const count of [0, 100, 500]) {
        if (count) {
          const range = [previous + 1, count]
          await client.query(`INSERT INTO knowledge_documents
            (document_id,version,title,source,status,markdown,active,withdrawn,category)
            SELECT 'demo-'||g,'1','演练资料','演练','sample',repeat('合成资料正文',400),0,0,'policy'
            FROM generate_series($1::integer,$2::integer) AS g`, range)
          await client.query(`INSERT INTO knowledge_passages (document_id,version,passage_id,section,text)
            SELECT 'demo-'||g,'1','p1','演练段落',repeat('合成资料正文',400)
            FROM generate_series($1::integer,$2::integer) AS g`, range)
        }
        previous = count
        const measures = {
          verified: async () => (await verifiedWikiVersions(client)).size,
          dashboard: async () => (await store.wiki.dashboard()).pages.filter(page => !page.stale).length,
        }
        for (const [operation, measure] of Object.entries(measures)) {
          const samples = []
          for (let i = 0; i < 9; i++) {
            const start = performance.now()
            assert.equal(await measure(), 2)
            if (i >= 2) samples.push(Number((performance.now() - start).toFixed(2)))
          }
          samples.sort((a, b) => a - b)
          t.diagnostic(JSON.stringify({ round, count, operation, samples, median: samples[3] }))
        }
      }
      await client.query("UPDATE knowledge_documents SET active=0, withdrawn=1 WHERE document_id='origin'")
      assert.equal((await verifiedWikiVersions(client)).size, 1)
      assert.equal((await store.wiki.dashboard()).pages.filter(page => !page.stale).length, 1)
    }, db => {
      const { wiki } = seedCard(db)
      const draft = wiki.propose({ id: 'duty', title: '值班安排', body: '下班前登记值班结果。',
        aliases: [], links: [], kind: 'policy', sources: [{ ...key, documentId: 'independent' }] }, 'author')
      wiki.approve(draft.id, draft.revision, 'reviewer')
    })
  }
})
