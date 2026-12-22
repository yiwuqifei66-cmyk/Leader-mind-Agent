import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupWorkbench, backupChanges, restoreWorkbench } from '../src/postgres/archive.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { WikiStore } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'
import { PostgresWorkbench } from '../src/postgres/workbench.js'
import { PostgresEvidenceStore } from '../src/postgres/evidence.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { copyPostgresRecovery } from '../src/postgres/recovery.js'

const url = process.env.WORKBENCH_PG_TEST_URL

test('post-cutover recovery preserves newly committed messages, attachments, and references without replacing the source',
  { skip: !url }, async () => {
    const connectionString = validatePgTestUrl(url)
    const source = 'leader_test_rs_' + randomUUID().replaceAll('-', '')
    const target = 'leader_test_rt_' + randomUUID().replaceAll('-', '')
    const client = new pg.Client({ connectionString })
    const pool = new pg.Pool({ connectionString, max: 4 })
    const db = openDatabase(':memory:')
    const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
    const folder = mkdtempSync(join(tmpdir(), 'leader-recovery-'))
    const full = join(folder, 'baseline.json')
    const changes = join(folder, 'delta.json')
    const restored = 'leader_test_ra_' + randomUUID().replaceAll('-', '')
    let restoredOwned = false
    let sourceOwned = false
    let targetOwned = false
    const owner = randomUUID()
    const other = randomUUID()
    const key = { documentId: 'team-edu-v1-course-pricing', version: '1', passageId: 'p1' }
    try {
      const store = new WorkbenchStore(db)
      store.createSession(owner)
      store.createSession(other)
      const knowledge = new KnowledgeStore(db)
      knowledge.importMarkdown([
        '---', 'id: ' + key.documentId, 'version: 1', 'title: 课程报价', 'source: 合成测试',
        'status: reviewed', 'desensitized: true', 'scope: {"campus":{"kind":"all"},"format":"any"}',
        '---', '## 班型', '| 项目 | 线下课程 | 线上课程 |', '| --- | --- | --- |',
        '| 课程原价 | 800 元 | 700 元 |', '| 试听优惠价 | 600 元 | 500 元 |',
        '| 优惠有效规则 | 试听结束 3 小时内报名享受优惠价 | 添加老师后 24 小时内报名享受优惠价 |',
        '## 附加说明', '本次演练的额外说明不得自动出现在报价引用中。'
      ].join('\n'))
      const wiki = new WikiStore(db)
      const draft = wiki.propose({ id: 'edu-review-pricing', title: '报价核对', kind: 'policy', body: '只用于导航',
        aliases: [], links: [], sources: [key, { ...key, passageId: 'p2' }] }, 'test')
      wiki.approve(draft.id, 1, 'test')
      await client.connect()
      await migrateSqliteToPostgres(db, client, source, { apply: true, withSearch: true })
      sourceOwned = true
      const wb = new PostgresWorkbench(pool, source)
      const evidence = new PostgresEvidenceStore(pool, source)
      const previous = await wb.createConversation(owner, '待修改标题')
      const removed = await wb.createConversation(owner, '待删除')
      const baseline = await backupWorkbench(client, source, full)
      await assert.rejects(backupWorkbench(client, source, full), /EEXIST/)
      await client.query(`UPDATE "${source}".conversations SET title=$1 WHERE id=$2`, ['修改成功', previous.id])
      await client.query(`DELETE FROM "${source}".conversations WHERE id=$1`, [removed.id])
      const conversation = await wb.createConversation(owner, '合成恢复演练')
      const bytes = Buffer.from([0, 128, 255])
      const submission = await wb.submit(owner, conversation.id, randomUUID(), '保全附件', {
        name: 'synthetic.txt', mediaType: 'text/plain', bytes, expiresAt: null,
      })
      const appended = await wb.append(owner, submission.runId, submission.sequence, '新增内容')
      const answerId = randomUUID()
      await wb.complete(owner, submission.runId, appended.sequence, answerId, {
        id: answerId, kind: 'answered', title: '新增内容', steps: [], citations: [],
      })
      const quote = await wb.submit(owner, conversation.id, randomUUID(), '线上课多少钱，优惠从什么时候开始算？')
      const match = await evidence.register(owner, quote.runId, key, { format: 'online' })
      // publish completes the run and marks its references visible to preview in one transaction.
      await evidence.publish(owner, quote.runId, quote.sequence, {
        id: randomUUID(), kind: 'answered', title: match.title, steps: [match.text], citations: [],
      }, [match.referenceId], match.text)
      const originalPreview = await evidence.preview(owner, quote.runId, key)
      assert.equal(originalPreview.text, match.text)
      const before = await wb.history(owner, conversation.id)
      const report = await copyPostgresRecovery(client, source, target)
      targetOwned = true
      assert.ok(report.verified && report.rowCount > 0 && report.foreignKeyCount > 0 && report.identityCount > 0)
      const recovered = new PostgresWorkbench(pool, target)
      const recoveredEvidence = new PostgresEvidenceStore(pool, target)
      assert.deepEqual(await recovered.history(owner, conversation.id), before)
      assert.deepEqual(Buffer.from((await recovered.download(owner, submission.attachmentId!)).bytes), bytes)
      assert.deepEqual(await recoveredEvidence.preview(owner, quote.runId, key), await evidence.preview(owner, quote.runId, key))
      await assert.rejects(recoveredEvidence.preview(other, quote.runId, key))
      await assert.rejects(copyPostgresRecovery(client, source, source), /must differ/)
      await assert.rejects(copyPostgresRecovery(client, target, source), /already exists/)
      await assert.rejects(copyPostgresRecovery(client, source, target), /already exists/)
      const delta = await backupChanges(client, source, full, changes)
      assert.ok(delta.inserted > 0 && delta.updated > 0 && delta.deleted > 0)
      assert.notEqual(delta.sha256, baseline.sha256)
      await client.query(`DROP SCHEMA "${source}" CASCADE`)
      sourceOwned = false
      const check = await restoreWorkbench(client, db, restored, full, changes)
      restoredOwned = true
      assert.equal(check.sha256, delta.sha256)
      assert.ok(check.verified)
      await assert.rejects(restoreWorkbench(client, db, restored, full, changes), /already exists/)
      const independent = new PostgresWorkbench(pool, restored)
      assert.equal((await independent.history(owner, previous.id)).conversation.title, '修改成功')
      await assert.rejects(independent.history(owner, removed.id))
      assert.deepEqual(await independent.history(owner, conversation.id), before)
      assert.deepEqual(Buffer.from((await independent.download(owner, submission.attachmentId!)).bytes), bytes)
      const restoredEvidence = new PostgresEvidenceStore(pool, restored)
      assert.deepEqual(await restoredEvidence.preview(owner, quote.runId, key), originalPreview)
      await assert.rejects(independent.download(other, submission.attachmentId!))
      writeFileSync(changes, '{"data":{"version":1},"sha256":"broken"}')
      await assert.rejects(restoreWorkbench(client, db, source, full, changes), /integrity/)
      const next = await recovered.submit(owner, conversation.id, randomUUID(), '恢复后续写')
      await recovered.append(owner, next.runId, next.sequence, '恢复成功')
      assert.equal((await recovered.history(owner, conversation.id)).items.length, before.items.length + 1)
      assert.deepEqual(await independent.history(owner, conversation.id), before)
      assert.equal(db.prepare('SELECT count(*) AS count FROM messages').get()?.count, 0)
    } finally {
      await fixture.close()
      await pool.end()
      rmSync(folder, { recursive: true, force: true })
      if (restoredOwned) await client.query(`DROP SCHEMA "${restored}" CASCADE`)
      if (targetOwned) await client.query(`DROP SCHEMA "${target}" CASCADE`)
      if (sourceOwned) await client.query(`DROP SCHEMA "${source}" CASCADE`)
      await client.end()
      db.close()
    }
  })
