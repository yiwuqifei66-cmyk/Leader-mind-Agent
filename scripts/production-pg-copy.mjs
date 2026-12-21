import { DatabaseSync } from 'node:sqlite'
import { copyFileSync } from 'node:fs'
import { WikiStore } from '../backend/dist/wiki-store.js'
import assert from 'node:assert/strict'
import pg from 'pg'
import { connectionUrl, profile } from '../backend/dist/postgres/profile.js'
import { migrateSqliteToPostgres, verifyMigration } from '../backend/dist/postgres/migration.js'

assert.ok(profile.offline)
// Production SQLite installations without Wiki lack the tables required by PG search.
copyFileSync('/snapshot.sqlite', '/tmp/normalized.sqlite')
const db = new DatabaseSync('/tmp/normalized.sqlite')
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='wiki_pages'").get()) new WikiStore(db)
const client = new pg.Client({ connectionString: connectionUrl(process.env) })
try {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0)
  assert.equal(db.prepare("SELECT count(*) n FROM runs WHERE status='running'").get().n, 0)
  await client.connect()
  const schema = 'leader_live'
  if (process.argv[2] === 'copy') {
    const report = await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    assert.ok(report.applied && report.verification?.ok)
    console.log('tables', report.tables.length, 'rows', report.totalRows)
  }
  const result = await verifyMigration(db, client, schema, { withSearch: true })
  assert.ok(result.ok)
  console.log('verified', result.tables.length)
} catch (error) {
  console.error('Snapshot verification failed', error.code ?? error.name)
  process.exitCode = 1
} finally {
  await client.end()
  db.close()
}
