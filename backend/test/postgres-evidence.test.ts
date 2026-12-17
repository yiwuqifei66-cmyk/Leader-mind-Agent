import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { RequestError } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { PostgresEvidenceStore } from '../src/postgres/evidence.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { replaceRehearsalPolicy } from '../src/postgres/policy.js'
import { PostgresWorkbench } from '../src/postgres/workbench.js'
import { WikiStore } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const url = process.env.WORKBENCH_PG_TEST_URL
const key = { documentId: 'team-edu-v1-course-pricing', version: '1', passageId: 'p1' }
const missing = (e: unknown) => e instanceof RequestError && e.statusCode === 404
const stale = (e: unknown) => e instanceof RequestError && e.statusCode === 409

function priceTable(version: string) {
  return [
    '---', 'id: ' + key.documentId, 'version: ' + version, 'title: 课程报价', 'source: 合成测试',
    'status: reviewed', 'desensitized: true', 'scope: {"campus":{"kind":"all"},"format":"any"}', '---',
    '## 班型', '| 项目 | 线下课程 | 线上课程 |', '| --- | --- | --- |',
    '| 课程原价 | 800 元 | 700 元 |', '| 试听优惠价 | 600 元 | 500 元 |',
    '| 优惠有效规则 | 试听结束 3 小时内报名享受优惠价 | 添加老师后 24 小时内报名享受优惠价 |',
    '## 附加说明', '本次演练的额外说明不得自动出现在报价引用中。',
  ].join('\n')
}

test('PG quotes publish the exact reviewed source with the answer and recheck scope on preview',
  { skip: !url }, async () => {
    const connectionString = validatePgTestUrl(url)
    const target = new URL(connectionString)
    assert.equal(target.hostname, '127.0.0.1')
    assert.equal(target.port, '56547')
    const schema = 'leader_test_e_' + randomUUID().replaceAll('-', '')
    const db = openDatabase(':memory:')
    const pool = new pg.Pool({ connectionString, max: 4 })
    const client = new pg.Client({ connectionString })
    let owned = false
    const owner = randomUUID()
    const other = randomUUID()
    try {
      const store = new WorkbenchStore(db)
      store.createSession(owner)
      store.createSession(other)
      const knowledge = new KnowledgeStore(db)
      knowledge.importMarkdown(priceTable('1'))
      const wiki = new WikiStore(db)
      const draft = wiki.propose({
        id: 'edu-review-pricing', title: '报价核对', kind: 'policy', body: '只用于导航',
        aliases: [], links: [], sources: [key, { ...key, passageId: 'p2' }],
      }, 'test')
      wiki.approve(draft.id, 1, 'test')
      await client.connect()
      await migrateSqliteToPostgres(db, client, schema, { apply: true })
      owned = true
      await client.query(`SET search_path TO "${schema}"`)
      const workbench = new PostgresWorkbench(pool, schema)
      const evidence = new PostgresEvidenceStore(pool, schema)
      const conversation = await workbench.createConversation(owner, '合成报价问题')
      const submit = (question: string) => workbench.submit(owner, conversation.id, randomUUID(), question)

      const online = await submit('线上课多少钱，优惠从什么时候开始算？')
      await assert.rejects(evidence.register(other, online.runId, key), missing)
      await assert.rejects(evidence.answerQuote(other, online.runId, 0), missing)
      await assert.rejects(evidence.register(owner, online.runId, { ...key, version: '999' }), stale)
      const hit = await evidence.register(owner, online.runId, key)
      assert.equal((await evidence.register(owner, online.runId, key)).referenceId, hit.referenceId)
      await assert.rejects(evidence.preview(owner, online.runId, key), missing)
      await assert.rejects(evidence.answerQuote(owner, online.runId, 5), stale)

      // Fail after publishing the reference to exercise the same-transaction rollback.
      await client.query("ALTER TABLE runs ADD CONSTRAINT reject_completion CHECK (status <> 'completed')")
      await assert.rejects(evidence.answerQuote(owner, online.runId, 0), { code: '23514' })
      const rolledBack = await client.query('SELECT published::int FROM run_references WHERE run_id=$1', [online.runId])
      assert.deepEqual(rolledBack.rows, [{ published: 0 }])
      await client.query('ALTER TABLE runs DROP CONSTRAINT reject_completion')

      const answer = await evidence.answerQuote(owner, online.runId, 0)
      assert.match(answer.deliverable!.text, /700 元.+500 元[\s\S]+添加老师后 24 小时/u)
      assert.doesNotMatch(answer.deliverable!.text, /试听结束/u)
      assert.deepEqual(answer.citations.map(({ documentId, version, passageId }) => ({ documentId, version, passageId })), [key])
      const preview = await evidence.preview(owner, online.runId, key)
      assert.ok(preview.text.includes('优惠有效规则'))
      await assert.rejects(evidence.preview(other, online.runId, key), missing)
      await assert.rejects(evidence.preview(owner, online.runId, { ...key, passageId: 'p2' }), missing)
      await assert.rejects(evidence.answerQuote(owner, online.runId, 0), stale)
      const history = await workbench.history(owner, conversation.id)
      assert.deepEqual(history.items[0]?.latestRun?.answer, answer)

      const offline = await submit('线下班的价格是多少？')
      const invalidStates = [
        ["status = 'sample'", "status = 'reviewed'"],
        ["owner_session = 'private-owner'", 'owner_session = NULL'],
        ['withdrawn = 1, active = 0', 'withdrawn = 0, active = 1'],
        ["scope_json = '{\"campus\":{\"kind\":\"all\"},\"format\":\"online\"}'",
          "scope_json = '{\"campus\":{\"kind\":\"all\"},\"format\":\"any\"}'"],
      ] as const
      for (const [change, reset] of invalidStates) {
        await client.query(`UPDATE knowledge_documents SET ${change} WHERE document_id=$1`, [key.documentId])
        await assert.rejects(evidence.register(owner, offline.runId, key), stale)
        await assert.rejects(evidence.answerQuote(owner, offline.runId, 0), stale)
        await client.query(`UPDATE knowledge_documents SET ${reset} WHERE document_id=$1`, [key.documentId])
      }
      await client.query("UPDATE knowledge_passages SET text='如下。' WHERE passage_id='p1'")
      await assert.rejects(evidence.answerQuote(owner, offline.runId, 0), stale)
      await client.query("UPDATE knowledge_passages SET text=$1 WHERE passage_id='p1'", [preview.text])
      const second = await evidence.answerQuote(owner, offline.runId, 0)
      assert.match(second.deliverable!.text, /800 元.+600 元[\s\S]+试听结束 3 小时/u)
      assert.doesNotMatch(second.deliverable!.text, /添加老师后/u)

      const pending = await submit('线上课程价格是多少？')
      await evidence.register(owner, pending.runId, key)
      const markdown = priceTable('2').replace('700 元', '750 元')
      await replaceRehearsalPolicy(client, schema, {
        documentId: key.documentId, expectedVersion: '1', markdown,
        approvedSha256: createHash('sha256').update(markdown).digest('hex'),
      })
      await assert.rejects(evidence.answerQuote(owner, pending.runId, 0), stale)
      await assert.rejects(evidence.preview(owner, online.runId, key), stale)
      const remaining = await client.query('SELECT 1 FROM run_references WHERE run_id=$1 AND published=1', [pending.runId])
      assert.equal(remaining.rowCount, 0)
    } finally {
      try {
        if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
      } finally {
        db.close()
        await Promise.all([client.end(), pool.end()])
      }
    }
  })
