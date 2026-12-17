import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { validatePgTestUrl } from '../src/postgres/migration-cli.js';
import { migrateSqliteToPostgres, verifyMigration } from '../src/postgres/migration.js';

const SCHEMA_RE = /^leader_test_[a-z0-9_]{1,40}$/;
const EXPECTED_BYTES = Buffer.from([0, 128, 255]);
const OLD_TEXT = '合成测试旧版条文';
const ACTIVE_TEXT = '合成测试新版生效条文';

function randomSchema(tag: string): string {
  const schema = `leader_test_${tag}_${randomBytes(6).toString('hex')}`;
  assert.match(schema, SCHEMA_RE);
  return schema;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) {
    const val = row[key];
    out[key] = val instanceof Uint8Array ? Buffer.from(val).toString('hex') : val;
  }
  return out;
}

function computeSqliteDigest(db: DatabaseSync): string {
  const queries: [string, string][] = [
    ['attachments', 'SELECT id, bytes FROM attachments ORDER BY id'],
    ['knowledge_documents', 'SELECT document_id, version, active FROM knowledge_documents ORDER BY document_id, version'],
    ['knowledge_passages', 'SELECT row_id, document_id, version, passage_id, text FROM knowledge_passages ORDER BY row_id'],
    ['wiki_sources', 'SELECT page_id, version, position, document_id, source_version, passage_id FROM wiki_sources ORDER BY page_id, version, position'],
  ];
  const payload = queries.map(([table, sql]) => [
    table,
    (db.prepare(sql).all() as Record<string, unknown>[]).map(normalizeRow),
  ]);
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function hashInventory(tables: { table: string; rowCount: number; digest: string }[]): string {
  const sorted = [...tables]
    .sort((a, b) => a.table.localeCompare(b.table))
    .map((t) => [t.table, t.rowCount, t.digest]);
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

function seedSyntheticDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE attachments (id TEXT PRIMARY KEY, bytes BLOB NOT NULL);
    CREATE TABLE knowledge_documents (
      document_id TEXT NOT NULL,
      version TEXT NOT NULL,
      active INTEGER NOT NULL,
      PRIMARY KEY (document_id, version)
    );
    CREATE TABLE knowledge_passages (
      row_id INTEGER PRIMARY KEY,
      document_id TEXT NOT NULL,
      version TEXT NOT NULL,
      passage_id TEXT NOT NULL,
      text TEXT NOT NULL,
      FOREIGN KEY (document_id, version) REFERENCES knowledge_documents (document_id, version)
    );
    CREATE TABLE wiki_sources (
      page_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      position INTEGER NOT NULL,
      document_id TEXT NOT NULL,
      source_version TEXT NOT NULL,
      passage_id TEXT NOT NULL,
      PRIMARY KEY (page_id, version, position)
    );
  `);
  db.prepare('INSERT INTO attachments (id, bytes) VALUES (?, ?)').run('att-synth-1', EXPECTED_BYTES);
  const insDoc = db.prepare('INSERT INTO knowledge_documents (document_id, version, active) VALUES (?, ?, ?)');
  insDoc.run('doc-synth-1', 'v1', 0);
  insDoc.run('doc-synth-1', 'v2', 1);
  const insPas = db.prepare('INSERT INTO knowledge_passages (row_id, document_id, version, passage_id, text) VALUES (?, ?, ?, ?, ?)');
  insPas.run(1, 'doc-synth-1', 'v1', 'p-synth-1', OLD_TEXT);
  insPas.run(2, 'doc-synth-1', 'v2', 'p-synth-1', ACTIVE_TEXT);
  db.prepare('INSERT INTO wiki_sources (page_id, version, position, document_id, source_version, passage_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run('wiki-synth-1', 1, 1, 'doc-synth-1', 'v2', 'p-synth-1');
  return db;
}

async function restoreFromBackup(backupPath: string, restorePath: string): Promise<DatabaseSync> {
  const backupDb = new DatabaseSync(backupPath, { readOnly: true });
  try {
    await backup(backupDb, restorePath);
  } finally {
    backupDb.close();
  }
  const restored = new DatabaseSync(restorePath);
  restored.exec('PRAGMA foreign_keys = ON;');
  return restored;
}

function verifyRestoredSqlite(db: DatabaseSync, expectedDigest: string): void {
  const integrity = db.prepare('PRAGMA integrity_check').all() as Record<string, unknown>[];
  assert.deepEqual(integrity.map(normalizeRow), [{ integrity_check: 'ok' }]);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  const att = db.prepare('SELECT id, bytes FROM attachments WHERE id = ?').get('att-synth-1') as Record<string, unknown>;
  assert.ok(att && att.bytes instanceof Uint8Array);
  assert.deepEqual(Buffer.from(att.bytes), EXPECTED_BYTES);
  const citations = db.prepare(`
    SELECT ws.page_id, ws.source_version, kp.text, kd.active
    FROM wiki_sources ws
    JOIN knowledge_passages kp ON kp.document_id = ws.document_id AND kp.version = ws.source_version AND kp.passage_id = ws.passage_id
    JOIN knowledge_documents kd ON kd.document_id = kp.document_id AND kd.version = kp.version
    ORDER BY ws.page_id, ws.version, ws.position
  `).all() as Record<string, unknown>[];
  assert.deepEqual(citations.map(normalizeRow), [{ active: 1, page_id: 'wiki-synth-1', source_version: 'v2', text: ACTIVE_TEXT }]);
  assert.equal(computeSqliteDigest(db), expectedDigest);
}

test('pre-cutover SQLite freeze, backup, and offline restore before reopening writes', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'leader-pg-recovery-'));
  const openDbs = new Set<DatabaseSync>();
  t.after(() => {
    for (const db of openDbs) db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });
  const liveDb = seedSyntheticDb(join(tempDir, 'live.sqlite'));
  openDbs.add(liveDb);
  const expectedDigest = computeSqliteDigest(liveDb);
  const backupPath = join(tempDir, 'frozen-backup.sqlite');
  await backup(liveDb, backupPath);
  liveDb.close();
  openDbs.delete(liveDb);
  const restoredDb = await restoreFromBackup(backupPath, join(tempDir, 'restored.sqlite'));
  openDbs.add(restoredDb);
  verifyRestoredSqlite(restoredDb, expectedDigest);
});

test('pre-cutover interrupted PostgreSQL migration rollback and clean restore rehearsal', { skip: !process.env.WORKBENCH_PG_TEST_URL }, async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'leader-pg-recovery-live-'));
  const openDbs = new Set<DatabaseSync>();
  const client = new pg.Client({ connectionString: validatePgTestUrl(process.env.WORKBENCH_PG_TEST_URL) });
  let createdSchema: string | null = null;
  let connected = false;
  t.after(async () => {
    try {
      if (connected && createdSchema) {
        assert.match(createdSchema, SCHEMA_RE);
        await client.query(`DROP SCHEMA IF EXISTS "${createdSchema}" CASCADE`);
      }
    } finally {
      if (connected) await client.end();
      for (const db of openDbs) db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
  await client.connect();
  connected = true;

  const liveDb = seedSyntheticDb(join(tempDir, 'live.sqlite'));
  openDbs.add(liveDb);
  const expectedSqliteDigest = computeSqliteDigest(liveDb);
  const backupPath = join(tempDir, 'frozen-backup.sqlite');
  await backup(liveDb, backupPath);

  const failedSchema = randomSchema('fail');
  const targetSchema = randomSchema('ok');
  assert.notEqual(failedSchema, targetSchema);
  const dryRun = await migrateSqliteToPostgres(liveDb, client, failedSchema, { apply: false });
  assert.equal(dryRun.applied, false);
  const expectedInventoryDigest = hashInventory(dryRun.tables);

  const boundQuery = client.query.bind(client);
  let insertCount = 0;
  const faultingClient = Object.create(client) as pg.Client;
  (faultingClient as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const first = args[0];
    const sql = typeof first === 'string' ? first : first && typeof first === 'object' && 'text' in first ? String((first as { text: unknown }).text) : '';
    if (sql.trimStart().startsWith('INSERT INTO')) {
      insertCount += 1;
      if (insertCount === 2) throw new Error('Simulated interrupted migration after first INSERT');
    }
    return (boundQuery as (...inner: unknown[]) => unknown)(...args);
  };

  await assert.rejects(() => migrateSqliteToPostgres(liveDb, faultingClient, failedSchema, { apply: true }), /Simulated interrupted migration/);
  assert.ok(insertCount >= 2);
  const missingNs = await client.query('SELECT nspname FROM pg_namespace WHERE nspname = $1', [failedSchema]);
  assert.equal(missingNs.rowCount, 0);

  liveDb.close();
  openDbs.delete(liveDb);
  const restoredDb = await restoreFromBackup(backupPath, join(tempDir, 'restored.sqlite'));
  openDbs.add(restoredDb);
  verifyRestoredSqlite(restoredDb, expectedSqliteDigest);
  const restoredDryRun = await migrateSqliteToPostgres(restoredDb, client, targetSchema, { apply: false });
  assert.equal(hashInventory(restoredDryRun.tables), expectedInventoryDigest);

  const applied = await migrateSqliteToPostgres(restoredDb, client, targetSchema, { apply: true });
  createdSchema = targetSchema;
  assert.equal(applied.applied, true);
  assert.equal(applied.verification?.ok, true);
  assert.equal(hashInventory(applied.tables), expectedInventoryDigest);
  const independent = await verifyMigration(restoredDb, client, targetSchema);
  assert.equal(independent.ok, true);
  assert.equal(independent.schema, targetSchema);
  assert.equal(independent.tables.length, 4);
  assert.deepEqual(independent.mismatches, []);

  const pgDocs = await client.query(`SELECT document_id, version, active::int AS active FROM "${targetSchema}".knowledge_documents ORDER BY document_id, version`);
  assert.deepEqual(pgDocs.rows, [{ document_id: 'doc-synth-1', version: 'v1', active: 0 }, { document_id: 'doc-synth-1', version: 'v2', active: 1 }]);
  const pgCite = await client.query(`
    SELECT ws.page_id, ws.source_version, kp.text, kd.active::int AS active
    FROM "${targetSchema}".wiki_sources ws
    JOIN "${targetSchema}".knowledge_passages kp ON kp.document_id = ws.document_id AND kp.version = ws.source_version AND kp.passage_id = ws.passage_id
    JOIN "${targetSchema}".knowledge_documents kd ON kd.document_id = kp.document_id AND kd.version = kp.version
    ORDER BY ws.page_id, ws.version, ws.position
  `);
  assert.deepEqual(pgCite.rows, [{ page_id: 'wiki-synth-1', source_version: 'v2', text: ACTIVE_TEXT, active: 1 }]);
  const pgAtt = await client.query(`SELECT id, bytes FROM "${targetSchema}".attachments WHERE id = $1`, ['att-synth-1']);
  assert.equal(pgAtt.rowCount, 1);
  assert.deepEqual(Buffer.from(pgAtt.rows[0].bytes as Uint8Array), EXPECTED_BYTES);
});
