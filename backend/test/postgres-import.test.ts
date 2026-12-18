import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { importPolicies, PolicyImportError } from '../src/postgres/import.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { searchKnowledge, searchWiki } from '../src/postgres/search.js'
import { WikiStore } from '../src/wiki-store.js'

const url = process.env.WORKBENCH_PG_TEST_URL

function policy(id: string, version = '1', text = '申请转班前，请先核对已付款记录和可选时段。') {
  return [
    '---', 'id: ' + id, 'version: ' + version, 'title: 转班申请', 'source: 合成制度',
    'status: reviewed', 'desensitized: true', 'scope: {"campus":{"kind":"all"},"format":"any"}',
    '---', '## 申请条件', text,
  ].join('\n')
}

test('PG policy import rejects samples, invalid scope and private data before querying', async () => {
  const client = new pg.Client()
  const markdown = policy('transfer')
  for (const invalid of [
    markdown.replace('reviewed', 'sample'),
    markdown.replace('true', 'false'),
    markdown.replace('desensitized: true', '') + '\ndesensitized: true',
    markdown.replace('any', 'unknown'),
    policy('personal-1'), policy('leader-script-1'), markdown + '\n手机号 13800000000',
  ]) {
    await assert.rejects(importPolicies(client, 'leader_test_import', [invalid]), PolicyImportError)
  }
})

test('PG policy batches are atomic, serialized, idempotent and keep retired Wiki sources out of search',
  { skip: !url }, async () => {
    const connectionString = validatePgTestUrl(url)
    assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
    const schema = 'leader_test_i_' + randomUUID().replaceAll('-', '')
    const db = openDatabase(':memory:')
    const app = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
    const client = new pg.Client({ connectionString })
    const concurrent = new pg.Client({ connectionString })
    let owned = false
    try {
      const knowledge = new KnowledgeStore(db)
      knowledge.importMarkdown(policy('sampledoc').replace('reviewed', 'sample'))
      knowledge.importMarkdown(policy('transfer'))
      const wiki = new WikiStore(db)
      const draft = wiki.propose({
        id: 'transfer-guide', title: '转班指南', body: '转班申请资料清单与核实步骤。', kind: 'policy',
        aliases: [], links: [], sources: [{ documentId: 'transfer', version: '1', passageId: 'p1' }],
      }, 'test')
      wiki.approve(draft.id, 1, 'test')
      await Promise.all([client.connect(), concurrent.connect()])
      await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
      owned = true
      await client.query(`SET search_path TO "${schema}"`)
      assert.equal((await searchWiki(client, '转班指南')).length, 1)
      let notifications = 0
      client.on('notification', message => {
        if (message.channel === 'leader_wiki_change' && message.payload === schema) notifications += 1
      })
      await client.query('LISTEN leader_wiki_change')
      const first = policy('first')
      const second = policy('second')
      const batches = await Promise.all([client, concurrent].map(c => importPolicies(c, schema, [first, second])))
      assert.deepEqual(batches.map(batch => batch.filter(row => row.imported).length).sort(), [0, 2])
      const load = (...inputs: string[]) => importPolicies(client, schema, inputs)
      await assert.rejects(load(policy('sampledoc', '2')), PolicyImportError)
      await assert.rejects(load(policy('transfer', '2').replace('any', 'online')), PolicyImportError)
      await assert.rejects(load(policy('rollback'), second + '请再次核对日期。'), PolicyImportError)
      assert.equal((await client.query("SELECT 1 FROM knowledge_documents WHERE document_id='rollback'")).rowCount, 0)
      await client.query("UPDATE knowledge_documents SET owner_session='foreign' WHERE document_id='second'")
      await assert.rejects(load(second), PolicyImportError)
      const replacement = policy('transfer', '2', '紫罗兰测试流程要求先登记班级并核对场地。')
      assert.equal((await load(replacement))[0]?.imported, true)
      assert.equal((await load(policy('transfer'), replacement.replaceAll('\n', '\r\n'))).some(row => row.imported), false)
      assert.equal((await searchWiki(client, '转班指南')).length, 0)
      assert.equal(notifications, 2)
      const hits = await searchKnowledge(client, '紫罗兰')
      assert.ok(hits.some(row => row.documentId === 'transfer' && row.version === '2'))
      assert.equal((await client.query("SELECT 1 FROM knowledge_change_events WHERE document_id='first'")).rowCount, 1)
    } finally {
      try {
        if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
      } finally {
        await app.close()
        db.close()
        await Promise.all([client.end(), concurrent.end()])
      }
    }
  })
