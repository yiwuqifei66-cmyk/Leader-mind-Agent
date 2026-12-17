import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import pg from 'pg';
import type { Client } from 'pg';
import {
  MigrationError,
  migrateSqliteToPostgres,
  validateSchemaName,
  verifyMigration,
} from '../src/postgres/migration.js';
import {
  parseCliArgs,
  sanitizeErrorMessage,
  validatePgTestUrl,
} from '../src/postgres/migration-cli.js';

function randomTestSchema(): string {
  return `leader_test_${randomBytes(6).toString('hex')}`;
}

function createMockPgClient(options?: {
  schemaExists?: boolean;
  failOnSql?: RegExp;
}): { client: Client; queries: string[] } {
  const queries: string[] = [];
  const mock = {
    host: '127.0.0.1',
    async query(sql: string) {
      queries.push(sql);
      if (options?.failOnSql && options.failOnSql.test(sql)) {
        throw new Error('Simulated PostgreSQL write failure');
      }
      if (sql.includes('current_database()')) {
        return {
          rows: [
            {
              db: 'leader_pg_test',
              server_addr: '127.0.0.1/32',
              version_num: '170002',
            },
          ],
        };
      }
      if (sql.includes('FROM pg_namespace')) {
        return { rows: [{ exists: options?.schemaExists === true }] };
      }
      if (sql.includes('pg_get_serial_sequence')) {
        return { rows: [{ seq: 'leader_test_mock.messages_rowid_seq' }] };
      }
      return { rows: [] };
    },
  };
  return { client: mock as unknown as Client, queries };
}

function buildRichSyntheticSqlite(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      answer_id TEXT,
      resolved_at TEXT
    );
    CREATE INDEX idx_messages_created_desc ON messages (created_at DESC, id ASC);
    CREATE INDEX idx_messages_unresolved ON messages (conversation_id) WHERE resolved_at IS NULL;
    CREATE INDEX idx_messages_answered ON messages (conversation_id) WHERE answer_id IS NOT NULL;

    CREATE TABLE attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      content BLOB
    );

    CREATE TABLE feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      score INTEGER NOT NULL CHECK (score IN (1, 2, 3, 4, 5)),
      big_counter INTEGER NOT NULL,
      weight REAL NOT NULL,
      comment TEXT
    );

    CREATE TABLE trial_feedback (
      id INTEGER PRIMARY KEY,
      active INTEGER NOT NULL DEFAULT 1,
      withdrawn INTEGER NOT NULL DEFAULT 0,
      CHECK (active = 0 OR withdrawn = 0)
    );
    CREATE INDEX idx_trial_feedback_active ON trial_feedback (id) WHERE active = 1;

    CREATE TABLE wiki_pages (
      id TEXT PRIMARY KEY,
      parent_id TEXT REFERENCES wiki_pages(id) ON DELETE CASCADE,
      slug TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('draft', 'published')),
      version INTEGER NOT NULL CHECK (version >= 1)
    );

    CREATE TABLE wiki_links (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      PRIMARY KEY (source_id, target_id),
      FOREIGN KEY (source_id) REFERENCES wiki_pages(id) ON DELETE CASCADE,
      FOREIGN KEY (target_id) REFERENCES wiki_pages(id) ON DELETE CASCADE
    );

    CREATE TABLE wiki_catalog_jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed'))
    );
    CREATE INDEX idx_catalog_jobs_inflight
      ON wiki_catalog_jobs (id)
      WHERE status = 'pending' OR status = 'running';

    CREATE VIRTUAL TABLE knowledge_search USING fts5(title, body);
  `);

  db.prepare('INSERT INTO conversations (id, title, created_at) VALUES (?, ?, ?)').run(
    'conv-1',
    'Onboarding Policy',
    '2026-12-17T08:00:00Z',
  );

  // Same timestamp, intentionally unordered string IDs, and non-contiguous explicit rowids
  const insertMsg = db.prepare(
    'INSERT INTO messages (rowid, id, conversation_id, created_at, payload_json, answer_id, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  insertMsg.run(10, 'msg-z', 'conv-1', '2026-12-17T09:00:00Z', '{"step":1,"text":"first"}', null, null);
  insertMsg.run(25, 'msg-a', 'conv-1', '2026-12-17T09:00:00Z', '{"step":2,"text":"second"}', 'ans-1', null);
  insertMsg.run(42, 'msg-m', 'conv-1', '2026-12-17T09:00:00Z', '{"step":3,"text":"third"}', 'ans-2', '2026-12-17T09:05:00Z');

  // Binary attachments: arbitrary bytes with NUL and high bytes, empty Uint8Array, and NULL
  const insertAtt = db.prepare(
    'INSERT INTO attachments (id, message_id, filename, content) VALUES (?, ?, ?, ?)',
  );
  insertAtt.run('att-1', 'msg-z', 'sample.bin', new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]));
  insertAtt.run('att-2', 'msg-a', 'empty.bin', new Uint8Array(0));
  insertAtt.run('att-3', 'msg-m', 'null.bin', null);

  // AUTOINCREMENT with sqlite_sequence higher than max(id) and 64-bit bigint > MAX_SAFE_INTEGER
  const insertFb = db.prepare(
    'INSERT INTO feedback (id, score, big_counter, weight, comment) VALUES (?, ?, ?, ?, ?)',
  );
  insertFb.run(1, 5, 9007199254740995n, 1.5, 'great');
  insertFb.run(2, 4, -9007199254740997n, 0.25, null);
  // Advance sqlite_sequence beyond max(id) by inserting and deleting id=100
  insertFb.run(100, 3, 42n, 0.0, 'temp');
  db.prepare('DELETE FROM feedback WHERE id = ?').run(100);

  db.prepare('INSERT INTO trial_feedback (id, active, withdrawn) VALUES (?, ?, ?)').run(1, 1, 0);
  db.prepare('INSERT INTO trial_feedback (id, active, withdrawn) VALUES (?, ?, ?)').run(2, 0, 1);

  // Self-referencing hierarchy
  const insertPage = db.prepare(
    'INSERT INTO wiki_pages (id, parent_id, slug, status, version) VALUES (?, ?, ?, ?, ?)',
  );
  insertPage.run('page-root', null, 'root-guide', 'published', 1);
  insertPage.run('page-child', 'page-root', 'child-guide', 'draft', 2);

  db.prepare('INSERT INTO wiki_links (source_id, target_id, relation) VALUES (?, ?, ?)').run(
    'page-root',
    'page-child',
    'references',
  );

  db.prepare('INSERT INTO wiki_catalog_jobs (id, status) VALUES (?, ?)').run('job-1', 'pending');
  db.prepare('INSERT INTO wiki_catalog_jobs (id, status) VALUES (?, ?)').run('job-2', 'done');

  db.prepare('INSERT INTO knowledge_search (title, body) VALUES (?, ?)').run('ignored', 'fts content');

  return db;
}

describe('PostgreSQL migration offline validation & CLI rules', () => {
  it('validates schema names strictly', () => {
    assert.equal(validateSchemaName('leader_test_run_01'), 'leader_test_run_01');
    assert.throws(() => validateSchemaName('public'), MigrationError);
    assert.throws(() => validateSchemaName('leader_test_'), MigrationError);
    assert.throws(() => validateSchemaName('leader_test_UPPER'), MigrationError);
    assert.throws(() => validateSchemaName('leader_test_a;DROP'), MigrationError);
  });

  it('validates WORKBENCH_PG_TEST_URL and rejects production or unsafe URLs', () => {
    assert.equal(
      validatePgTestUrl('postgresql://tester:secret@127.0.0.1:5432/leader_pg_test', 'test'),
      'postgresql://tester:secret@127.0.0.1:5432/leader_pg_test',
    );
    assert.equal(
      validatePgTestUrl('postgres://localhost:5432/leader_pg_test', undefined),
      'postgres://localhost:5432/leader_pg_test',
    );
    assert.throws(
      () => validatePgTestUrl('postgresql://127.0.0.1:5432/leader_pg_test', 'production'),
      MigrationError,
    );
    assert.throws(
      () => validatePgTestUrl('postgresql://192.168.1.5:5432/leader_pg_test', 'test'),
      MigrationError,
    );
    assert.throws(
      () => validatePgTestUrl('postgresql://127.0.0.1:5432/other_db', 'test'),
      MigrationError,
    );
    assert.throws(
      () => validatePgTestUrl('postgresql://127.0.0.1:5432/leader_pg_test?sslmode=disable', 'test'),
      MigrationError,
    );
    assert.throws(
      () => validatePgTestUrl('postgresql://127.0.0.1:5432/leader_pg_test#frag', 'test'),
      MigrationError,
    );
    assert.throws(
      () => validatePgTestUrl('http://127.0.0.1:5432/leader_pg_test', 'test'),
      MigrationError,
    );
  });

  it('parses CLI arguments explicitly and sanitizes errors', () => {
    assert.deepEqual(
      parseCliArgs(['--source', './db.sqlite', '--schema', 'leader_test_cli_4', '--apply', '--with-search']),
      { source: './db.sqlite', schema: 'leader_test_cli_4', apply: true, verify: false, withSearch: true },
    );
    assert.deepEqual(
      parseCliArgs(['--source', './db.sqlite', '--schema', 'leader_test_cli_1']),
      { source: './db.sqlite', schema: 'leader_test_cli_1', apply: false, verify: false },
    );
    assert.deepEqual(
      parseCliArgs(['--source=./db.sqlite', '--schema=leader_test_cli_2', '--apply']),
      { source: './db.sqlite', schema: 'leader_test_cli_2', apply: true, verify: false },
    );
    assert.deepEqual(
      parseCliArgs(['--source', './db.sqlite', '--schema', 'leader_test_cli_3', '--verify']),
      { source: './db.sqlite', schema: 'leader_test_cli_3', apply: false, verify: true },
    );
    assert.throws(
      () => parseCliArgs(['--source', './db.sqlite', '--schema', 'leader_test_cli_1', '--apply', '--verify']),
      MigrationError,
    );
    assert.throws(() => parseCliArgs(['--schema', 'leader_test_cli_1']), MigrationError);
    assert.throws(() => parseCliArgs(['--source', './db.sqlite']), MigrationError);

    const sanitized = sanitizeErrorMessage(
      new Error('Failed connecting to postgresql://admin:supersecret@127.0.0.1:5432/leader_pg_test'),
    );
    assert.ok(!sanitized.includes('supersecret'));
    assert.ok(sanitized.includes('[REDACTED_PG_URL]'));
  });

  it('dry run performs inventory without writes and preserves expected sequence & rowid metadata', async () => {
    const db = buildRichSyntheticSqlite();
    try {
      const { client, queries } = createMockPgClient({ schemaExists: false });
      const report = await migrateSqliteToPostgres(db, client, 'leader_test_dry_01');

      assert.equal(report.mode, 'dry-run');
      assert.equal(report.applied, false);
      assert.equal(report.schemaExisted, false);
      assert.ok(report.tables.length === 8);

      const messagesSummary = report.tables.find((t) => t.table === 'messages');
      assert.ok(messagesSummary);
      assert.equal(messagesSummary.rowCount, 3);
      assert.equal(messagesSummary.hasSyntheticRowid, true);
      assert.equal(messagesSummary.identityColumn, 'rowid');
      assert.equal(messagesSummary.expectedSequenceValue, '42');

      const feedbackSummary = report.tables.find((t) => t.table === 'feedback');
      assert.ok(feedbackSummary);
      assert.equal(feedbackSummary.hasSyntheticRowid, false);
      assert.equal(feedbackSummary.identityColumn, 'id');
      assert.equal(feedbackSummary.expectedSequenceValue, '100');

      assert.ok(!queries.some((q) => /CREATE|INSERT|BEGIN|COMMIT/i.test(q)));
    } finally {
      db.close();
    }
  });

  it('rejects unknown tables, empty sources, views, unsupported CHECK syntax, and FK violations', async () => {
    const { client } = createMockPgClient({ schemaExists: false });

    // Empty source
    const emptyDb = new DatabaseSync(':memory:');
    try {
      await assert.rejects(
        () => migrateSqliteToPostgres(emptyDb, client, 'leader_test_empty_01'),
        (err: unknown) => err instanceof MigrationError && err.code === 'EMPTY_SOURCE',
      );
    } finally {
      emptyDb.close();
    }

    // Unknown table
    const unknownDb = new DatabaseSync(':memory:');
    try {
      unknownDb.exec('CREATE TABLE rogue_table (id INTEGER PRIMARY KEY);');
      await assert.rejects(
        () => migrateSqliteToPostgres(unknownDb, client, 'leader_test_unknown_01'),
        (err: unknown) => err instanceof MigrationError && err.code === 'UNKNOWN_TABLE',
      );
    } finally {
      unknownDb.close();
    }

    // View rejected
    const viewDb = new DatabaseSync(':memory:');
    try {
      viewDb.exec(`
        CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL);
        CREATE VIEW v_conversations AS SELECT id FROM conversations;
      `);
      await assert.rejects(
        () => migrateSqliteToPostgres(viewDb, client, 'leader_test_view_01'),
        (err: unknown) => err instanceof MigrationError && err.code === 'UNSUPPORTED_OBJECT',
      );
    } finally {
      viewDb.close();
    }

    // Unsupported CHECK constraint
    const badCheckDb = new DatabaseSync(':memory:');
    try {
      badCheckDb.exec(`
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL CHECK (length(title) > 0)
        );
      `);
      await assert.rejects(
        () => migrateSqliteToPostgres(badCheckDb, client, 'leader_test_check_01'),
        (err: unknown) =>
          err instanceof MigrationError && err.code === 'UNSUPPORTED_CHECK_CONSTRAINT',
      );
    } finally {
      badCheckDb.close();
    }

    // Foreign key violation in SQLite
    const badFkDb = new DatabaseSync(':memory:');
    try {
      badFkDb.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL);
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id)
        );
        INSERT INTO messages (id, conversation_id) VALUES ('m1', 'missing-conv');
      `);
      await assert.rejects(
        () => migrateSqliteToPostgres(badFkDb, client, 'leader_test_fk_01'),
        (err: unknown) => err instanceof MigrationError && err.code === 'SQLITE_FK_VIOLATION',
      );
    } finally {
      badFkDb.close();
    }
  });

  it('issues ROLLBACK on simulated apply failure', async () => {
    const db = buildRichSyntheticSqlite();
    try {
      const { client, queries } = createMockPgClient({
        schemaExists: false,
        failOnSql: /INSERT INTO/i,
      });
      await assert.rejects(
        () => migrateSqliteToPostgres(db, client, 'leader_test_rb_01', { apply: true }),
        /Simulated PostgreSQL write failure/,
      );
      assert.ok(queries.includes('BEGIN'));
      assert.ok(queries.includes('ROLLBACK'));
      assert.ok(!queries.includes('COMMIT'));
    } finally {
      db.close();
    }
  });

  it('rejects NUL bytes in TEXT values', async () => {
    const { client } = createMockPgClient({ schemaExists: false });
    const nulDb = new DatabaseSync(':memory:');
    try {
      nulDb.exec(`
        CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL);
        INSERT INTO conversations (id, title) VALUES ('conv-nul', 'a' || char(0) || 'b');
      `);
      await assert.rejects(
        () => migrateSqliteToPostgres(nulDb, client, 'leader_test_nul_01'),
        (err: unknown) => err instanceof MigrationError && err.code === 'INVALID_TEXT_VALUE',
      );
    } finally {
      nulDb.close();
    }
  });

  it('rejects an ordinary fake shadow table named wiki_search_data', async () => {
    const { client } = createMockPgClient({ schemaExists: false });
    const fakeShadowDb = new DatabaseSync(':memory:');
    try {
      fakeShadowDb.exec(`
        CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL);
        CREATE TABLE wiki_search_data (id INTEGER PRIMARY KEY);
      `);
      await assert.rejects(
        () => migrateSqliteToPostgres(fakeShadowDb, client, 'leader_test_shadow_01'),
        (err: unknown) => err instanceof MigrationError && err.code === 'UNKNOWN_TABLE',
      );
    } finally {
      fakeShadowDb.close();
    }
  });
});

const livePgUrl = process.env.WORKBENCH_PG_TEST_URL;

describe('PostgreSQL 17 live migration rehearsal', { skip: !livePgUrl }, () => {
  async function withLiveClient<T>(
    fn: (client: Client, trackSchema: (schema: string) => void) => Promise<T>,
  ): Promise<T> {
    const validatedUrl = validatePgTestUrl(livePgUrl);
    const client = new pg.Client({ connectionString: validatedUrl });
    const createdSchemas: string[] = [];
    const trackSchema = (schema: string): void => {
      validateSchemaName(schema);
      if (!createdSchemas.includes(schema)) {
        createdSchemas.push(schema);
      }
    };

    await client.connect();
    try {
      return await fn(client, trackSchema);
    } finally {
      try {
        for (const schema of createdSchemas) {
          validateSchemaName(schema);
          await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
      } finally {
        await client.end();
      }
    }
  }

  it('supports dry run without creating target schema', async () => {
    const db = buildRichSyntheticSqlite();
    const schema = randomTestSchema();
    try {
      await withLiveClient(async (client) => {
        const report = await migrateSqliteToPostgres(db, client, schema);
        assert.equal(report.mode, 'dry-run');
        assert.equal(report.applied, false);
        assert.equal(report.schemaExisted, false);

        const existsRes = await client.query<{ exists: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists',
          [schema],
        );
        assert.equal(existsRes.rows[0]?.exists, false);
      });
    } finally {
      db.close();
    }
  });

  it('migrates constraints, binary, bigint, sequences, rowid order, rejects duplicate target, and detects drift', async () => {
    const db = buildRichSyntheticSqlite();
    const schema = randomTestSchema();

    try {
      await withLiveClient(async (client, trackSchema) => {
        const report = await migrateSqliteToPostgres(db, client, schema, { apply: true });
        trackSchema(schema);
        assert.equal(report.mode, 'apply');
        assert.equal(report.applied, true);
        assert.equal(report.verification?.ok, true);

        // Independent read-only verification
        const verifyReport = await verifyMigration(db, client, schema);
        assert.equal(verifyReport.ok, true);
        assert.equal(verifyReport.mismatches.length, 0);

        // Verify unordered message IDs with identical timestamps preserve exact SQLite rowid order
        const msgRes = await client.query<{ id: string; rowid: string }>(
          `SELECT id, rowid::text AS rowid FROM "${schema}"."messages" ORDER BY created_at ASC, rowid ASC`,
        );
        assert.deepEqual(
          msgRes.rows.map((r) => ({ id: r.id, rowid: r.rowid })),
          [
            { id: 'msg-z', rowid: '10' },
            { id: 'msg-a', rowid: '25' },
            { id: 'msg-m', rowid: '42' },
          ],
        );

        // Verify binary BLOB fidelity
        const attRes = await client.query<{ id: string; content: Buffer | null }>(
          `SELECT id, content FROM "${schema}"."attachments" ORDER BY id ASC`,
        );
        assert.deepEqual(
          attRes.rows[0]?.content,
          Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]),
        );
        assert.deepEqual(attRes.rows[1]?.content, Buffer.alloc(0));
        assert.equal(attRes.rows[2]?.content, null);

        // Verify CHECK constraint enforcement
        await assert.rejects(
          () =>
            client.query(
              `INSERT INTO "${schema}"."wiki_pages" (id, parent_id, slug, status, version) VALUES ('bad', NULL, 'bad-slug', 'invalid', 1)`,
            ),
          (err: unknown) =>
            typeof err === 'object' && err !== null && (err as { code?: string }).code === '23514',
        );

        // Verify duplicate target schema is rejected without dropping or modifying it
        await assert.rejects(
          () => migrateSqliteToPostgres(db, client, schema, { apply: true }),
          (err: unknown) => err instanceof MigrationError && err.code === 'TARGET_SCHEMA_EXISTS',
        );

        // Verify sequence continuation on INTEGER PK (respecting sqlite_sequence = 100)
        const nextFb = await client.query<{ id: string }>(
          `INSERT INTO "${schema}"."feedback" (score, big_counter, weight, comment) VALUES (5, '1', 1.0, 'next') RETURNING id::text AS id`,
        );
        assert.equal(nextFb.rows[0]?.id, '101');

        // Verify synthetic rowid sequence continuation (max rowid = 42 -> next = 43)
        const nextMsg = await client.query<{ rowid: string }>(
          `INSERT INTO "${schema}"."messages" (id, conversation_id, created_at, payload_json) VALUES ('msg-new', 'conv-1', '2026-12-17T09:00:00Z', '{}') RETURNING rowid::text AS rowid`,
        );
        assert.equal(nextMsg.rows[0]?.rowid, '43');

        // After mutations above, read-only verifyMigration must detect drift
        const drifted = await verifyMigration(db, client, schema);
        assert.equal(drifted.ok, false);
        assert.ok(drifted.mismatches.length > 0);
      });
    } finally {
      db.close();
    }
  });

  it('rolls back completely when an error occurs mid-transaction during apply', async () => {
    const db = buildRichSyntheticSqlite();
    const schema = randomTestSchema();
    try {
      await withLiveClient(async (client) => {
        let sawCreateSchema = false;
        const originalQuery = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        const faultingClient = Object.create(client) as Client;
        (faultingClient as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query =
          async (...args: unknown[]) => {
            const sql = typeof args[0] === 'string' ? args[0] : '';
            if (sql.startsWith('CREATE SCHEMA')) {
              sawCreateSchema = true;
            }
            if (sql.startsWith('INSERT INTO')) {
              throw new Error('Simulated mid-transaction INSERT failure');
            }
            return originalQuery(...args);
          };

        await assert.rejects(
          () => migrateSqliteToPostgres(db, faultingClient, schema, { apply: true }),
          /Simulated mid-transaction INSERT failure/,
        );

        assert.equal(sawCreateSchema, true);

        const existsRes = await client.query<{ exists: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists',
          [schema],
        );
        assert.equal(existsRes.rows[0]?.exists, false);
      });
    } finally {
      db.close();
    }
  });
});
