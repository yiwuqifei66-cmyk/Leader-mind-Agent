import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import pg from 'pg'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { openPostgresRehearsal, type PostgresRehearsalHandle } from '../src/postgres/connection.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'

export const pgOnly = { skip: !process.env.WORKBENCH_PG_TEST_URL }
export async function isolatedPg(run: (store: PostgresRehearsalHandle, client: pg.Client, schema: string) => Promise<void>,
  seed?: (db: DatabaseSync) => void) {
  const url = validatePgTestUrl(process.env.WORKBENCH_PG_TEST_URL)
  assert.equal(new URL(url).host, '127.0.0.1:56547')
  assert.equal(new URL(url).pathname, '/leader_pg_test')
  const schema = 'leader_test_case_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const app = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  const client = new pg.Client({ connectionString: url })
  let migrated = false, store: PostgresRehearsalHandle | undefined
  try {
    seed?.(db)
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    migrated = true
    await client.query('SET search_path TO "' + schema + '"')
    store = await openPostgresRehearsal(schema)
    await run(store, client, schema)
  } finally {
    try {
      await store?.close()
      if (migrated) await client.query('DROP SCHEMA "' + schema + '" CASCADE')
    } finally {
      await client.end()
      await app.close()
      db.close()
    }
  }
}
