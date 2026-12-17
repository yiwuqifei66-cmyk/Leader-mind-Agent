import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Client } from 'pg'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { inspectPostgresJobs, inventorySqliteJobs } from '../src/postgres/jobs.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { WorkbenchStore } from '../src/workbench-store.js'

function seedJobs(db: DatabaseSync) {
  db.exec(`
    INSERT INTO sessions(id) VALUES ('pilot');
    INSERT INTO conversations(id,session_id,title,updated_at) VALUES ('conversation','pilot','test','now');
    INSERT INTO messages(id,conversation_id,request_id,question) VALUES ('message','conversation','req','synthetic question');
    INSERT INTO runs(id,conversation_id,message_id,status,sequence,text)
      VALUES ('run','conversation','message','running',3,'partial output');
    INSERT INTO personal_memory_jobs(id,owner,source_key,input_json,automatic,status,created_at,epoch,attempts,available_at)
      VALUES ('one','pilot','one','{}',1,'running','now',7,1,0),
             ('two','pilot','two','{}',0,'future_state','now',8,1,0),
             ('three','pilot','three','{}',0,'completed','now',8,1,0);
    INSERT INTO personal_knowledge_uploads(id,owner,name,bytes,fingerprint,status,updated_at)
      VALUES ('upload','pilot','file',X'4142','hash','processing','now');
    INSERT INTO wiki_auto_reviews(page_id,title,fingerprint,state,question,updated_at)
      VALUES ('p','test','hash','checking','','now');
    INSERT INTO wiki_maintenance_tasks(id,kind,page_id,page_version,trigger_document_id,trigger_version,
      dedup_key,status,affected_sources_json,attempts,available_at,created_at,updated_at)
      VALUES ('w1','source_revision','p',1,'doc','v2','one','running','[]',2,0,'now','now'),
             ('w2','source_revision','p',1,'doc','v3','two','running','[]',3,0,'now','now');
    INSERT INTO wiki_catalog_jobs(id,mode,dedup_key,status,attempts,available_at,created_by,created_at,updated_at)
      VALUES ('c1','incremental','one','running',1,0,'test','now','now'),
             ('c2','incremental','two','running',2,0,'test','now','now');
  `)
}

test('task inventory on minimal SQLite leaves the caller transaction and optional queues untouched', () => {
  const db = openDatabase(':memory:')
  try {
    new WorkbenchStore(db)
    db.exec('BEGIN')
    const report = inventorySqliteJobs(db)
    assert.deepEqual(report.filter(row => row.present).map(row => row.table), ['runs'])
    assert.equal(db.isTransaction, true)
    db.exec('ROLLBACK')
    assert.deepEqual(inventorySqliteJobs(db), report)
    assert.equal(db.isTransaction, false)
  } finally {
    db.close()
  }
})

const url = process.env.WORKBENCH_PG_TEST_URL
test('PG paused restart is atomic, preserves unfinished work and never launches workers', { skip: !url }, async () => {
  const target = new URL(validatePgTestUrl(url))
  assert.equal(target.hostname, '127.0.0.1')
  assert.equal(target.port, '56547')
  const client = new Client({ connectionString: target.href })
  const schema = 'leader_test_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const app = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false,
    wikiOrganizationEnabled: true, defaultRole: 'member' })
  let owned = false
  try {
    seedJobs(db)
    const original = inventorySqliteJobs(db)
    assert.equal(original.length, 6)
    assert.ok(original.every(row => row.present && row.active > 0))
    assert.ok(!JSON.stringify(original).includes('future_state'))
    await client.connect()
    const migrated = await migrateSqliteToPostgres(db, client, schema, { apply: true })
    owned = migrated.applied
    assert.equal(migrated.verification?.ok, true)

    const dryRun = await inspectPostgresJobs(client, schema)
    assert.deepEqual(dryRun, { before: original, after: original, changed: 0 })
    await assert.rejects(inspectPostgresJobs(client, schema, { apply: true }), /Pause writers/)
    await assert.rejects(inspectPostgresJobs(client, 'public'))
    await client.query('BEGIN')
    await assert.rejects(inspectPostgresJobs(client, schema), /idle/)
    assert.equal(client.getTransactionStatus(), 'T')
    await client.query('ROLLBACK')

    const paused = { apply: true, writersPaused: true }
    const withWiki = { ...paused, maintenanceEnabled: true, catalogEnabled: true, maintenanceMaxAttempts: 3 }
    // Introduce a fault after the chat and memory updates, and verify complete rollback.
    await client.query(`ALTER TABLE "${schema}".wiki_catalog_jobs ADD CONSTRAINT block_retry CHECK(status <> 'pending')`)
    await assert.rejects(inspectPostgresJobs(client, schema, withWiki), { code: '23514' })
    assert.deepEqual(await inspectPostgresJobs(client, schema), dryRun)
    await client.query(`ALTER TABLE "${schema}".wiki_catalog_jobs DROP CONSTRAINT block_retry`)

    const first = await inspectPostgresJobs(client, schema, paused)
    assert.equal(first.changed, 2)
    assert.deepEqual(first.before, original)
    assert.deepEqual(first.after.filter(row => row.table.startsWith('wiki_')),
      original.filter(row => row.table.startsWith('wiki_')))
    const run = (await client.query(`SELECT status, sequence, text, error FROM "${schema}".runs`)).rows[0]
    assert.equal(run.status, 'failed')
    assert.equal(Number(run.sequence), 4)
    assert.equal(run.text, 'partial output')
    assert.equal(JSON.parse(run.error).code, 'INTERRUPTED')
    const jobs = await client.query(`SELECT status, epoch::int, attempts::int FROM "${schema}".personal_memory_jobs ORDER BY id`)
    assert.deepEqual(jobs.rows, [
      { status: 'queued', epoch: 7, attempts: 1 },
      { status: 'completed', epoch: 8, attempts: 1 },
      { status: 'future_state', epoch: 8, attempts: 1 },
    ])
    const wiki = await inspectPostgresJobs(client, schema, withWiki)
    assert.equal(wiki.changed, 4)
    for (const table of ['wiki_maintenance_tasks', 'wiki_catalog_jobs']) {
      const rows = await client.query(`SELECT status, finished_at FROM "${schema}".${table} ORDER BY id`)
      assert.deepEqual(rows.rows.map(row => row.status), ['pending', 'failed'])
      assert.equal(rows.rows[0].finished_at, null)
      assert.ok(rows.rows[1].finished_at)
    }
    assert.deepEqual(wiki.after.filter(row => row.active > 0).map(row => row.table),
      ['personal_knowledge_uploads', 'wiki_auto_reviews'])
    assert.equal(wiki.after.find(row => row.table === 'personal_memory_jobs')?.unknown, 1)
    const replay = await inspectPostgresJobs(client, schema, withWiki)
    assert.deepEqual(replay, { before: wiki.after, after: wiki.after, changed: 0 })
    assert.deepEqual(inventorySqliteJobs(db), original)
  } finally {
    try {
      if (owned) {
        await client.query('ROLLBACK')
        await client.query(`DROP SCHEMA "${schema}" CASCADE`)
      }
    } finally {
      await client.end()
      await app.close()
      db.close()
    }
  }
})
