import { publishQuote } from './quote-fixture.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { createApp } from '../src/app.js'
import { RequestError } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { PostgresEvidenceStore } from '../src/postgres/evidence.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { retryFailed } from '../src/postgres/retry.js'
import { PostgresWorkbench } from '../src/postgres/workbench.js'
import { WikiStore } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const url = process.env.WORKBENCH_PG_TEST_URL
const conflict = (error: unknown) => error instanceof RequestError && error.statusCode === 409
const missing = (error: unknown) => error instanceof RequestError && error.statusCode === 404

test('PG retry reuses the failed message and follow-ups recheck the preceding quote', { skip: !url }, async () => {
  const connectionString = validatePgTestUrl(url)
  const target = new URL(connectionString)
  assert.equal(target.hostname, '127.0.0.1')
  assert.equal(target.port, '56547')
  const schema = 'leader_test_retry_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  const client = new pg.Client({ connectionString })
  const pool = new pg.Pool({ connectionString, max: 4 })
  let owned = false
  try {
    const owner = randomUUID()
    const other = randomUUID()
    const store = new WorkbenchStore(db)
    store.createSession(owner)
    store.createSession(other)
    const key = { documentId: 'team-edu-v1-course-pricing', version: '1', passageId: 'p1' }
    new KnowledgeStore(db).importMarkdown([
      '---', 'id: ' + key.documentId, 'version: 1', 'title: 课程报价', 'source: 合成测试',
      'status: reviewed', 'desensitized: true', 'scope: {"campus":{"kind":"all"},"format":"any"}', '---',
      '## 班型', '| 项目 | 线下课程 | 线上课程 |', '| --- | --- | --- |',
      '| 课程原价 | 800 元 | 700 元 |', '| 试听优惠价 | 600 元 | 500 元 |',
      '| 优惠有效规则 | 试听结束 3 小时内报名享受优惠价 | 添加老师后 24 小时内报名享受优惠价 |',
    ].join('\n'))
    const wiki = new WikiStore(db)
    const draft = wiki.propose({
      id: 'edu-review-pricing', title: '报价核对', kind: 'policy', body: '只用于导航',
      aliases: [], links: [], sources: [key],
    }, 'test')
    wiki.approve(draft.id, 1, 'test')
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    owned = true
    await client.query(`SET search_path TO "${schema}"`)
    const workbench = new PostgresWorkbench(pool, schema)
    const evidence = new PostgresEvidenceStore(pool, schema)
    const conversation = await workbench.createConversation(owner, '合成追问')
    const submit = (question: string) => workbench.submit(owner, conversation.id, randomUUID(), question)
    const first = await submit('线上课多少钱？')
    await assert.rejects(retryFailed(pool, schema, owner, first.runId), conflict)
    await workbench.failPendingRun(owner, first.runId, 0)
    await assert.rejects(retryFailed(pool, schema, other, first.runId), missing)
    const retry = () => retryFailed(pool, schema, owner, first.runId)
    const retries = await Promise.all([retry(), retry(), retry()])
    assert.equal(retries.filter(result => !result.deduplicated).length, 1)
    assert.equal(new Set(retries.map(result => result.runId)).size, 1)
    const rerun = retries[0]!
    assert.equal(rerun.messageId, first.messageId)
    assert.notEqual(rerun.runId, first.runId)
    const online = await publishQuote(evidence, key, owner, rerun.runId, 0)
    assert.match(online.deliverable!.text, /700 元.+500 元/)
    assert.equal((await retry()).status, 'completed')
    await assert.rejects(retryFailed(pool, schema, owner, rerun.runId), conflict)
    const followUp = await submit('那线下呢？')
    const offline = await publishQuote(evidence, key, owner, followUp.runId, 0, 'offline')
    assert.match(offline.deliverable!.text, /800 元.+600 元/)
    assert.doesNotMatch(offline.deliverable!.text, /700 元/)
    const again = await submit('优惠价呢？')
    const repeated = await publishQuote(evidence, key, owner, again.runId, 0, 'offline')
    assert.match(repeated.deliverable!.text, /600 元/)
    assert.equal((await workbench.history(owner, conversation.id)).items.length, 3)
    const unrelated = await workbench.createConversation(owner, '新对话')
    const isolated = await workbench.submit(owner, unrelated.id, randomUUID(), '那线下呢？')
    await assert.rejects(publishQuote(evidence, key, owner, isolated.runId, 0, null), conflict)
    await client.query("UPDATE knowledge_documents SET withdrawn = 1, active = 0 WHERE document_id = $1", [key.documentId])
    const stale = await submit('那线上呢？')
    await assert.rejects(evidence.preview(owner, again.runId, key), conflict)
    await assert.rejects(publishQuote(evidence, key, owner, stale.runId, 0), conflict)
  } finally {
    try {
      await fixture.close()
      if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    } finally {
      db.close()
      await Promise.all([client.end(), pool.end()])
    }
  }
})
