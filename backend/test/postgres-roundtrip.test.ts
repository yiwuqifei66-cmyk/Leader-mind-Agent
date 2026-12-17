import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { AccountAuth } from '../src/account-auth.js';
import { PostgresAccountAuth } from '../src/postgres/auth.js';
import { migrateSqliteToPostgres, verifyMigration } from '../src/postgres/migration.js';
import { PostgresWorkbench } from '../src/postgres/workbench.js';
import { WorkbenchStore } from '../src/workbench-store.js';

const SCHEMA_RE = /^leader_test_[0-9a-f]{32}$/;
const LOAD_SIZES = [5, 10, 20, 50] as const;

function parseValidatedTestUrl(raw: string): string {
  assert.ok(!raw.includes('?') && !raw.includes('#'), 'WORKBENCH_PG_TEST_URL must not contain query or fragment');
  const url = new URL(raw);
  assert.ok(url.protocol === 'postgres:' || url.protocol === 'postgresql:', 'Invalid PostgreSQL protocol');
  assert.equal(url.hostname, '127.0.0.1', 'Test URL host must be 127.0.0.1');
  assert.equal(url.port, '56547', 'Test URL port must be 56547');
  assert.equal(url.pathname, '/leader_pg_test', 'Test URL database must be /leader_pg_test');
  assert.equal(url.search, '', 'Test URL must not include query parameters');
  assert.equal(url.hash, '', 'Test URL must not include fragments');
  return raw;
}

function snapshotSqlite(db: DatabaseSync): Record<string, string> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    const safeName = name.replaceAll('"', '""');
    const rows = db.prepare(`SELECT * FROM "${safeName}"`).all();
    out[name] = JSON.stringify(rows, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v));
  }
  return out;
}

const rawPgUrl = process.env.WORKBENCH_PG_TEST_URL?.trim();

test(
  'SQLite to PostgreSQL roundtrip migration, auth, workbench, and load comparison',
  { skip: !rawPgUrl ? 'WORKBENCH_PG_TEST_URL is not set' : false },
  async (t) => {
    const connectionString = parseValidatedTestUrl(rawPgUrl!);
    const schema = `leader_test_${randomUUID().replaceAll('-', '')}`;
    assert.match(schema, SCHEMA_RE);

    const db = new DatabaseSync(':memory:');
    const pool = new pg.Pool({ connectionString, max: 6 });
    let ownsSchema = false;

    try {
      const store = new WorkbenchStore(db);
      const auth = new AccountAuth(db, '', 'member');
      const { token } = await auth.register('pilotone', 'synthetic-test123', false, undefined, undefined);
      assert.ok(token);

      const session = auth.current(token);
      assert.ok(session && session.ownerId && session.user);
      const { ownerId } = session;

      const conversationId = randomUUID();
      store.createConversation(ownerId, conversationId);
      const { submission } = store.submit(ownerId, conversationId, randomUUID(), 'previous');
      store.append(submission.runId, 'earlier');
      store.complete(submission.runId, { id: randomUUID(), kind: 'answered', title: 'earlier', steps: [], citations: [] }, []);

      const sqliteBefore = snapshotSqlite(db);

      const client = await pool.connect();
      try {
        const exists = await client.query<{ exists: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1) AS exists',
          [schema],
        );
        assert.equal(exists.rows[0]?.exists, false, `Schema ${schema} must not already exist`);
        await migrateSqliteToPostgres(db, client, schema, { apply: true });
        ownsSchema = true;
        const verification = await verifyMigration(db, client, schema);
        assert.equal(verification.ok, true);
      } finally {
        client.release();
      }

      const pgAuth = await PostgresAccountAuth.create(pool, schema, '', 'member');
      const pgSession = await pgAuth.current(token);
      assert.ok(pgSession);
      assert.equal(pgSession.ownerId, ownerId);

      const wb = new PostgresWorkbench(pool, schema);
      const payload = Buffer.from('synthetic-pg-attachment', 'utf8');
      const sub = await wb.submit(ownerId, conversationId, randomUUID(), 'later', {
        name: 'note.txt',
        mediaType: 'text/plain',
        bytes: payload,
        expiresAt: null,
      });
      assert.ok(sub.runId && sub.messageId && sub.attachmentId);

      const a1 = await wb.append(ownerId, sub.runId, sub.sequence, 'later ');
      const a2 = await wb.append(ownerId, sub.runId, a1.sequence, 'reply');
      const answerId = randomUUID();
      await wb.complete(ownerId, sub.runId, a2.sequence, answerId, {
        id: answerId,
        kind: 'answered',
        title: 'later reply',
        steps: [],
        citations: [],
      });

      const history = await wb.history(ownerId, conversationId);
      assert.equal(history.items.length, 2);
      assert.equal(history.items[0].question, 'previous');
      assert.equal(history.items[0].latestRun.text, 'earlier');
      assert.equal(history.items[1].question, 'later');
      assert.equal(history.items[1].latestRun.text, 'later reply');
      assert.ok(history.items[0].latestRun.status);
      assert.equal(history.items[1].latestRun.status, history.items[0].latestRun.status);

      const downloaded = await wb.download(ownerId, sub.attachmentId);
      assert.deepEqual(Buffer.from(downloaded.bytes), payload);

      assert.deepEqual(snapshotSqlite(db), sqliteBefore, 'Original SQLite database must remain unchanged');

      for (const count of LOAD_SIZES) {
        const sqStart = performance.now();
        const sqIds = await Promise.all(
          Array.from({ length: count }, async (_, i) => {
            const cid = randomUUID();
            const q = `sq-${count}-${i}`;
            const full = `s1-${i}|s2-${i}`;
            store.createConversation(ownerId, cid);
            const { submission: s } = store.submit(ownerId, cid, randomUUID(), q);
            store.append(s.runId, `s1-${i}|`);
            store.append(s.runId, `s2-${i}`);
            store.complete(s.runId, { id: randomUUID(), kind: 'answered', title: full, steps: [], citations: [] }, []);
            const h = store.conversation(ownerId, cid);
            assert.ok(h);
            assert.equal(h.exchanges.length, 1);
            assert.equal(h.exchanges[0].question, q);
            assert.equal(h.exchanges[0].run.text, full);
            return cid;
          }),
        );
        const sqMs = performance.now() - sqStart;
        assert.equal(new Set(sqIds).size, count);

        const pgStart = performance.now();
        const pgIds = await Promise.all(
          Array.from({ length: count }, async (_, i) => {
            const q = `pg-${count}-${i}`;
            const full = `p1-${i}|p2-${i}`;
            const { id: cid } = await wb.createConversation(ownerId, q);
            const s = await wb.submit(ownerId, cid, randomUUID(), q);
            const c1 = await wb.append(ownerId, s.runId, s.sequence, `p1-${i}|`);
            const c2 = await wb.append(ownerId, s.runId, c1.sequence, `p2-${i}`);
            const ansId = randomUUID();
            await wb.complete(ownerId, s.runId, c2.sequence, ansId, {
              id: ansId,
              kind: 'answered',
              title: full,
              steps: [],
              citations: [],
            });
            const h = await wb.history(ownerId, cid);
            assert.equal(h.items.length, 1);
            assert.equal(h.items[0].question, q);
            assert.equal(h.items[0].latestRun.text, full);
            return cid;
          }),
        );
        const pgMs = performance.now() - pgStart;
        assert.equal(new Set(pgIds).size, count);

        t.diagnostic(`load=${count} sqlite=${sqMs.toFixed(1)}ms pg=${pgMs.toFixed(1)}ms`);
      }
    } finally {
      try {
        if (ownsSchema && SCHEMA_RE.test(schema)) {
          await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
      } finally {
        await pool.end();
        db.close();
      }
    }
  },
);
