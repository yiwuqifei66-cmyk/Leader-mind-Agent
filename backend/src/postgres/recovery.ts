import type { Client, PoolClient } from 'pg'
import { validateSchemaName } from './migration.js'

type Table = { name: string; kind: string }
type Identity = { table_name: string; column_name: string; sequence_name: string }
type ForeignKey = { table_name: string; constraint_name: string; definition: string; referenced_schema: string }

function quote(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"'
}
function qualified(schema: string, table: string): string {
  return quote(schema) + '.' + quote(table)
}

/**
 * Rehearse recovery of writes committed after migration into a new schema.
 * This is a logical same-instance snapshot, not independent disaster recovery.
 * For cutover the caller must keep writers stopped from snapshot to handoff.
 */
export async function copyPostgresRecovery(client: Client | PoolClient, sourceSchema: string, targetSchema: string) {
  validateSchemaName(sourceSchema)
  validateSchemaName(targetSchema)
  if (sourceSchema === targetSchema) throw new Error('Recovery target must differ from source')
  if (process.env.NODE_ENV === 'production') throw new Error('Recovery rehearsal is disabled in production')
  const guard = await client.query(
    `SELECT 1 WHERE current_database() = 'leader_pg_test' AND host(inet_server_addr()) = '127.0.0.1'
     AND inet_server_port() = 56547 AND current_setting('server_version_num')::int / 10000 = 17`,
  )
  if (!guard.rowCount) throw new Error('Invalid recovery rehearsal target')
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL search_path TO pg_catalog')
    await client.query("SET LOCAL lock_timeout TO '15s'")
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [sourceSchema])
    if ((await client.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [targetSchema])).rowCount) {
      throw new Error('Recovery target already exists')
    }
    const { rows: relations } = await client.query<Table>(
      `SELECT c.relname AS name, c.relkind AS kind FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind NOT IN ('i','S') ORDER BY c.relname`, [sourceSchema],
    )
    if (!relations.length || relations.some(row => row.kind !== 'r')) {
      throw new Error('Unsupported or missing recovery source')
    }
    const tables = relations.map(row => row.name)
    await client.query('LOCK TABLE ' + tables.map(table => qualified(sourceSchema, table)).join(', ') + ' IN SHARE MODE')
    const { rows: identities } = await client.query<Identity>(
      `SELECT t.relname AS table_name, a.attname AS column_name, s.relname AS sequence_name
       FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attidentity <> ''
       JOIN pg_depend d ON d.refobjid = t.oid AND d.refobjsubid = a.attnum AND d.deptype = 'i'
       JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
       WHERE n.nspname = $1 ORDER BY t.relname, a.attname`, [sourceSchema],
    )
    const sequences = await client.query(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind = 'S'`, [sourceSchema],
    )
    if (sequences.rowCount !== identities.length) throw new Error('Unsupported recovery sequence')
    const { rows: foreignKeys } = await client.query<ForeignKey>(
      `SELECT t.relname AS table_name, c.conname AS constraint_name, pg_get_constraintdef(c.oid) AS definition,
       remote.nspname AS referenced_schema FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace local ON local.oid = t.relnamespace
       JOIN pg_class reference ON reference.oid = c.confrelid JOIN pg_namespace remote ON remote.oid = reference.relnamespace
       WHERE local.nspname = $1 AND c.contype = 'f'`, [sourceSchema],
    )
    if (foreignKeys.some(key => key.referenced_schema !== sourceSchema)) throw new Error('Cross-schema foreign key is unsupported')
    await client.query('CREATE SCHEMA ' + quote(targetSchema))
    for (const table of tables) {
      const original = qualified(sourceSchema, table)
      const restored = qualified(targetSchema, table)
      await client.query(`CREATE TABLE ${restored} (LIKE ${original} INCLUDING ALL)`)
      await client.query(`INSERT INTO ${restored} OVERRIDING SYSTEM VALUE SELECT * FROM ${original}`)
    }
    for (const key of foreignKeys) {
      const sourceReference = 'REFERENCES ' + sourceSchema + '.'
      const quotedReference = 'REFERENCES ' + quote(sourceSchema) + '.'
      const targetReference = 'REFERENCES ' + quote(targetSchema) + '.'
      const definition = key.definition.replace(sourceReference, targetReference).replace(quotedReference, targetReference)
      if (definition === key.definition) throw new Error('Unable to relocate recovery foreign key')
      await client.query(`ALTER TABLE ${qualified(targetSchema, key.table_name)} ADD CONSTRAINT ${quote(key.constraint_name)} ${definition}`)
    }
    for (const identity of identities) {
      const result = await client.query<{ last_value: string; is_called: boolean }>(
        'SELECT last_value, is_called FROM ' + qualified(sourceSchema, identity.sequence_name),
      )
      const state = result.rows[0]!
      const restoredSequence = await client.query<{ sequence: string }>(
        'SELECT pg_get_serial_sequence($1, $2) AS sequence',
        [qualified(targetSchema, identity.table_name), identity.column_name],
      )
      const sequence = restoredSequence.rows[0]?.sequence
      if (!sequence) throw new Error('Missing restored identity sequence')
      await client.query('SELECT setval($1::regclass, $2::bigint, $3)', [sequence, state.last_value, state.is_called])
    }
    let rowCount = 0
    for (const table of tables) {
      const original = qualified(sourceSchema, table)
      const restored = qualified(targetSchema, table)
      const result = await client.query<{ exact: boolean; count: string }>(
        `SELECT NOT EXISTS (
          (SELECT to_jsonb(s) FROM ${original} s EXCEPT ALL SELECT to_jsonb(t) FROM ${restored} t)
          UNION ALL
          (SELECT to_jsonb(t) FROM ${restored} t EXCEPT ALL SELECT to_jsonb(s) FROM ${original} s)
        ) AS exact, (SELECT count(*) FROM ${restored}) AS count`,
      )
      if (!result.rows[0]?.exact) throw new Error('Restored data differs from recovery source')
      rowCount += Number(result.rows[0].count)
    }
    await client.query('COMMIT')
    return { sourceSchema, targetSchema, tableCount: tables.length, rowCount, foreignKeyCount: foreignKeys.length,
      identityCount: identities.length, verified: true as const }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  }
}
