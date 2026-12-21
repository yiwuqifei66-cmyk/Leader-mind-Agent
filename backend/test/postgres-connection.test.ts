import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { openDatabase, storageTarget } from '../src/database.js';
import { withMaintenanceStore } from '../src/maintenance-storage.js';
import { openPostgresRehearsal } from '../src/postgres/connection.js';
import { migrateSqliteToPostgres } from '../src/postgres/migration.js';
import { rebuildSearchIndexes } from '../src/postgres/search.js';

function getValidRehearsalUrl(): string | null {
  const raw = process.env.WORKBENCH_PG_TEST_URL;
  if (!raw || process.env.NODE_ENV === 'production') {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:') &&
      parsed.hostname === '127.0.0.1' &&
      parsed.port === '56547' &&
      parsed.pathname === '/leader_pg_test' &&
      parsed.search === '' &&
      parsed.hash === ''
    ) {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

async function withEnv(
  overrides: { WORKBENCH_PG_TEST_URL?: string; NODE_ENV?: string },
  fn: () => Promise<void>,
): Promise<void> {
  const prevUrl = process.env.WORKBENCH_PG_TEST_URL;
  const prevNodeEnv = process.env.NODE_ENV;

  if (overrides.WORKBENCH_PG_TEST_URL === undefined) {
    delete process.env.WORKBENCH_PG_TEST_URL;
  } else {
    process.env.WORKBENCH_PG_TEST_URL = overrides.WORKBENCH_PG_TEST_URL;
  }

  if (overrides.NODE_ENV === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = overrides.NODE_ENV;
  }

  try {
    await fn();
  } finally {
    if (prevUrl === undefined) {
      delete process.env.WORKBENCH_PG_TEST_URL;
    } else {
      process.env.WORKBENCH_PG_TEST_URL = prevUrl;
    }
    if (prevNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prevNodeEnv;
    }
  }
}

async function closeAppSafely(app: unknown): Promise<void> {
  if (
    app &&
    typeof app === 'object' &&
    'close' in app &&
    typeof (app as { close?: unknown }).close === 'function'
  ) {
    await (app as { close: () => unknown }).close();
  }
}

function closeDbSafely(db: unknown): void {
  if (
    db &&
    typeof db === 'object' &&
    'close' in db &&
    typeof (db as { close?: unknown }).close === 'function'
  ) {
    (db as { close: () => unknown }).close();
  }
}

const rehearsalUrl = getValidRehearsalUrl();

test('storage target requires an explicit non-production rehearsal schema', () => {
  const config = { WORKBENCH_STORAGE: 'postgres-rehearsal', WORKBENCH_PG_SCHEMA: 'leader_test_roles' };
  assert.deepEqual(storageTarget({}), { driver: 'sqlite' });
  assert.deepEqual(storageTarget(config), { driver: 'postgres-rehearsal', schema: config.WORKBENCH_PG_SCHEMA });
  assert.throws(() => storageTarget({ WORKBENCH_STORAGE: 'unknown' }));
  assert.throws(() => storageTarget({ WORKBENCH_STORAGE: 'postgres-rehearsal' }));
  assert.throws(() => storageTarget({ ...config, WORKBENCH_STORAGE: 'sqlite' }));
  assert.throws(() => storageTarget({ ...config, NODE_ENV: 'production' }));
});

test('openPostgresRehearsal rejects invalid schema names and invalid config without connecting', async () => {
  await withEnv(
    {
      WORKBENCH_PG_TEST_URL: 'postgres://postgres:postgres@127.0.0.1:56547/leader_pg_test',
      NODE_ENV: 'test',
    },
    async () => {
      await assert.rejects(() => openPostgresRehearsal('public'));
      await assert.rejects(() => openPostgresRehearsal('leader_test_InvalidUpper'));
      await assert.rejects(() => openPostgresRehearsal('leader_test_bad-dash'));
    },
  );

  await withEnv({ WORKBENCH_PG_TEST_URL: undefined, NODE_ENV: 'test' }, async () => {
    await assert.rejects(() => openPostgresRehearsal('leader_test_cfg_missing'));
  });

  await withEnv(
    {
      WORKBENCH_PG_TEST_URL:
        'postgres://postgres:postgres@127.0.0.1:56547/leader_pg_test?sslmode=disable',
      NODE_ENV: 'test',
    },
    async () => {
      await assert.rejects(() => openPostgresRehearsal('leader_test_cfg_query'));
    },
  );

  await withEnv(
    {
      WORKBENCH_PG_TEST_URL: 'postgres://postgres:postgres@127.0.0.1:5432/leader_pg_test',
      NODE_ENV: 'test',
    },
    async () => {
      await assert.rejects(() => openPostgresRehearsal('leader_test_cfg_port'));
    },
  );

  await withEnv(
    {
      WORKBENCH_PG_TEST_URL: 'postgres://postgres:postgres@127.0.0.1:56547/other_db',
      NODE_ENV: 'test',
    },
    async () => {
      await assert.rejects(() => openPostgresRehearsal('leader_test_cfg_db'));
    },
  );

  await withEnv(
    {
      WORKBENCH_PG_TEST_URL: 'postgres://postgres:postgres@127.0.0.1:56547/leader_pg_test',
      NODE_ENV: 'production',
    },
    async () => {
      await assert.rejects(() => openPostgresRehearsal('leader_test_cfg_prod'));
    },
  );
});

test(
  'openPostgresRehearsal rejects nonexistent database schema',
  { skip: !rehearsalUrl },
  async () => {
    const missingSchema = `leader_test_missing_${randomBytes(6).toString('hex')}`;
    await assert.rejects(() => openPostgresRehearsal(missingSchema));
  },
);

test(
  'openPostgresRehearsal integrates migrated SQLite data, search, conversation creation, and owner isolation',
  { skip: !rehearsalUrl },
  async () => {
    const schema = `leader_test_conn_${randomBytes(6).toString('hex')}`;
    const ownerId = `owner_${randomBytes(4).toString('hex')}`;
    const foreignOwnerId = `foreign_${randomBytes(4).toString('hex')}`;

    const db = openDatabase(':memory:');
    const app = createApp({
      db,
      wikiEnabled: true,
      wikiMaintenanceEnabled: false,
      wikiOrganizationEnabled: false,
      defaultRole: 'member',
    });

    const adminClient = new pg.Client({ connectionString: rehearsalUrl! });
    let migrationSucceeded = false;

    try {
      db.prepare('INSERT INTO sessions (id) VALUES (?)').run(ownerId);
      db.prepare("INSERT INTO feedback (id,session_id,reason,created_at,updated_at) VALUES ('f1', ?, '示例','a','a')").run(ownerId);

      await adminClient.connect();
      await migrateSqliteToPostgres(db, adminClient, schema, { apply: true });
      migrationSucceeded = true;

      await adminClient.query(`SET search_path TO "${schema}", pg_catalog`);
      await rebuildSearchIndexes(adminClient);

      const rehearsal = await openPostgresRehearsal(schema);
      try {
        await assert.rejects(() => rehearsal.search('   ', 'synthetic'));

        const searchResult = await rehearsal.search(ownerId, 'synthetic');
        assert.deepEqual(searchResult.pages, []);
        assert.deepEqual(searchResult.passages, []);
        assert.equal((await rehearsal.workbench.listFeedback(ownerId)).length, 1);
        const registration = await rehearsal.auth.register('testrole', 'Training synthetic1234', false, undefined, undefined);
        const previous = process.env;
        process.env = { ...previous, WORKBENCH_STORAGE: 'postgres-rehearsal', WORKBENCH_PG_SCHEMA: schema };
        try {
          assert.throws(() => openDatabase());
          await withMaintenanceStore(async store => {
            assert.equal(await store.setRole('testrole', 'leader'), true);
            assert.deepEqual((await store.listAllFeedback()).map(item => item.id), ['f1']);
          });
          assert.equal((await rehearsal.auth.current(registration.token))?.user.role, 'leader');
        } finally {
          process.env = previous;
        }

        const created = await rehearsal.workbench.createConversation(ownerId, 'title');
        assert.ok(created);

        await assert.rejects(() => rehearsal.search(foreignOwnerId, 'synthetic'));
        await assert.rejects(() =>
          rehearsal.workbench.history(foreignOwnerId, created.id),
        );
      } finally {
        await rehearsal.close();
      }
    } finally {
      if (migrationSucceeded) {
        await adminClient.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      }
      await adminClient.end().catch(() => undefined);
      await closeAppSafely(app);
      closeDbSafely(db);
    }
  },
);
