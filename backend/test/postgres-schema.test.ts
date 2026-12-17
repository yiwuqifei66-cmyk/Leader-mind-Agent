import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { createApp } from '../src/app.js';
import { openDatabase } from '../src/database.js';
import { migrateSqliteToPostgres, verifyMigration } from '../src/postgres/migration.js';
import { rebuildSearchIndexes } from '../src/postgres/search.js';

const EXPECTED_HOST = '127.0.0.1';
const EXPECTED_PORT = 56547;
const EXPECTED_DB = 'leader_pg_test';
const KEY_TABLES = [
  'wiki_catalog_nodes',
  'wiki_maintenance_tasks',
  'wiki_gap_events',
  'workbench_accounts',
  'personal_memory_tombstones',
] as const;

const SEED_SQL = `
  INSERT INTO knowledge_documents (document_id, version, title, source, status, markdown, active)
  VALUES ('test-doc', 'v1', '教务测试制度', '测试制度手册', 'reviewed', '# 教务测试制度\n试听课排课与核对说明。', 1);
  INSERT INTO knowledge_passages (document_id, version, passage_id, section, text)
  VALUES ('test-doc', 'v1', 'p-1', '排课核对', '教务老师在排课前应核对试听课时间与授课教室安排。');
  INSERT INTO wiki_pages (page_id, current_version, latest_version, updated_at)
  VALUES ('test-page', 1, 1, '2026-12-17T00:00:00.000Z');
  INSERT INTO wiki_page_versions (page_id, version, title, kind, body, aliases_json, created_at, created_by)
  VALUES ('test-page', 1, '试听排课规范', 'policy', '试听课程需提前确认学员年级、排课时间与反馈记录。', '[]', '2026-12-17T00:00:00.000Z', '测试员');
  INSERT INTO wiki_sources (page_id, version, position, document_id, source_version, passage_id)
  VALUES ('test-page', 1, 0, 'test-doc', 'v1', 'p-1');
  INSERT INTO sessions (id) VALUES ('sess-1');
  INSERT INTO conversations (id, session_id, title, updated_at)
  VALUES ('conv-1', 'sess-1', '排课咨询测试', '2026-12-17T00:00:00.000Z');
  INSERT INTO attachments (id, conversation_id, name, media_type, bytes, expires_at)
  VALUES ('att-1', 'conv-1', '测试附件.bin', 'application/octet-stream', X'00FF01', 1900000000000);
`;

function buildPgClient(raw: string): Client {
  if (/\s/.test(raw) || raw.includes('?') || raw.includes('#')) {
    throw new Error('WORKBENCH_PG_TEST_URL must not contain whitespace, query, or hash');
  }
  let parsed: URL;
  let user: string;
  let password: string;
  try {
    parsed = new URL(raw);
    user = decodeURIComponent(parsed.username);
    password = decodeURIComponent(parsed.password);
  } catch {
    throw new Error('Malformed WORKBENCH_PG_TEST_URL');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('Unsupported PostgreSQL URL protocol');
  }
  if (parsed.hostname !== EXPECTED_HOST || parsed.port !== String(EXPECTED_PORT) || parsed.pathname !== `/${EXPECTED_DB}`) {
    throw new Error('WORKBENCH_PG_TEST_URL must target 127.0.0.1:56547/leader_pg_test');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('WORKBENCH_PG_TEST_URL must not contain query or hash');
  }
  return new Client({ host: EXPECTED_HOST, port: EXPECTED_PORT, database: EXPECTED_DB, user, password, ssl: false });
}

const rawTestUrl = process.env.WORKBENCH_PG_TEST_URL;

test('migrates synthetic SQLite schema and data to isolated PostgreSQL schema', { skip: !rawTestUrl }, async () => {
  const client = buildPgClient(rawTestUrl!);
  const source = openDatabase(':memory:');
  let app: ReturnType<typeof createApp> | undefined;
  let ownedSchema: string | undefined;
  let testFailed = false;

  try {
    app = createApp({
      db: source,
      wikiEnabled: true,
      wikiOrganizationEnabled: true,
      wikiMaintenanceEnabled: false,
      accountLogin: false,
      defaultRole: 'member',
    });
    source.exec(SEED_SQL);

    await client.connect();
    const conn = await client.query<{ db: string; port: number; addr: string }>(
      'SELECT current_database() AS db, inet_server_port() AS port, inet_server_addr()::text AS addr',
    );
    assert.equal(conn.rows[0]?.db, EXPECTED_DB);
    assert.equal(Number(conn.rows[0]?.port), EXPECTED_PORT);
    assert.ok(conn.rows[0]?.addr === EXPECTED_HOST || conn.rows[0]?.addr === `${EXPECTED_HOST}/32`);

    const schema = `leader_test_${randomUUID().replace(/-/g, '').slice(0, 14).toLowerCase()}`;
    const report = await migrateSqliteToPostgres(source, client, schema, { apply: true });
    if (report.applied) ownedSchema = schema;
    assert.equal(report.applied, true);
    assert.equal(report.verification?.ok, true);

    const verification = await verifyMigration(source, client, schema);
    assert.equal(verification.ok, true);
    assert.deepEqual(verification.mismatches, []);

    await client.query(`SET search_path TO "${schema}"`);
    const curSchema = await client.query<{ schema: string }>('SELECT current_schema() AS schema');
    assert.equal(curSchema.rows[0]?.schema, schema);

    await rebuildSearchIndexes(client);
    const ks = await client.query<{ count: number }>('SELECT count(*)::int AS count FROM knowledge_search');
    const ws = await client.query<{ count: number }>('SELECT count(*)::int AS count FROM wiki_search');
    assert.ok((ks.rows[0]?.count ?? 0) > 0);
    assert.ok((ws.rows[0]?.count ?? 0) > 0);

    const att = await client.query<{ hex: string; expires: string }>(
      "SELECT encode(bytes, 'hex') AS hex, expires_at::text AS expires FROM attachments WHERE id = 'att-1'",
    );
    assert.equal(att.rows[0]?.hex, '00ff01');
    assert.equal(att.rows[0]?.expires, '1900000000000');

    const sqliteTables = (source.prepare('PRAGMA table_list').all() as Array<{ schema: string; name: string; type: string }>)
      .filter((row) => row.schema === 'main' && row.type === 'table' && !row.name.startsWith('sqlite_'))
      .map((row) => row.name)
      .sort();
    const reportTables = report.tables.map((item) => item.table).sort();
    assert.deepEqual(reportTables, sqliteTables);

    const pgRes = await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name",
      [schema],
    );
    const pgTableSet = new Set(pgRes.rows.map((row) => row.table_name));
    assert.ok(pgTableSet.size >= 45);
    for (const name of [...reportTables, ...KEY_TABLES]) {
      assert.ok(pgTableSet.has(name), `missing migrated table: ${name}`);
    }
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    let cleanupError: unknown;
    if (ownedSchema) {
      try {
        await client.query('ROLLBACK');
        await client.query(`DROP SCHEMA "${ownedSchema}" CASCADE`);
      } catch (error) {
        cleanupError ??= error;
      }
    }
    try { await client.end(); } catch (error) { cleanupError ??= error; }
    if (app) { try { await app.close(); } catch (error) { cleanupError ??= error; } }
    try { source.close(); } catch (error) { cleanupError ??= error; }
    if (!testFailed && cleanupError) throw cleanupError;
  }
});
