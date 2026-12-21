import { targetSql } from './profile.js'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { Client } from 'pg'
import { APPROVED_TABLES, IDENTIFIER_PATTERN, restoreWorkbenchSchema, validateSchemaName } from './migration.js'

// Preserve PostgreSQL's own JSON representation as a string. Parsing a bigint
// through a JavaScript number would lose precision, including message ordering.
type RecordImage = [id: string, json: string]
type TableImage = {
  name: string
  identity: string
  columns: string
  last: string
  called: boolean
  rows: RecordImage[]
}
type Image = { version: 1; source: string; tables: TableImage[] }
type Delta = {
  version: 1
  base: string
  result: string
  changes: { name: string; last: string; called: boolean; upsert: RecordImage[]; remove: string[] }[]
}

function checksum(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

function save(path: string, data: Image | Delta) {
  const sha256 = checksum(data)
  writeFileSync(path, JSON.stringify({ sha256, data }), { flag: 'wx', mode: 0o600 })
  return sha256
}

function load<T extends Image | Delta>(path: string): T {
  const { data, sha256 } = JSON.parse(readFileSync(path, 'utf8'))
  if (data?.version !== 1 || sha256 !== checksum(data)) throw new Error('Backup integrity check failed')
  return data
}

function identifier(value: string) {
  if (!IDENTIFIER_PATTERN.test(value)) throw new Error('Invalid archive identifier')
  return '"' + value + '"'
}

async function guard(client: Client, schema: string) {
  validateSchemaName(schema)
  if (process.env.NODE_ENV === 'production' || client.getTransactionStatus() !== 'I') {
    throw new Error('Archive requires a dedicated non-production connection')
  }
  const result = await client.query(`SELECT 1 WHERE ${targetSql}`)
  if (!result.rowCount) throw new Error('Invalid archive target')
}

async function image(client: Client, schema: string): Promise<Image> {
  await client.query('SET LOCAL search_path=pg_catalog')
  await client.query("SET LOCAL bytea_output='hex'")
  const relations = await client.query<{ name: string; kind: string }>(
    `SELECT c.relname AS name, c.relkind AS kind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$1 AND c.relkind NOT IN ('S','i') ORDER BY c.relname COLLATE "C"`, [schema])
  const names: string[] = []
  for (const { name, kind } of relations.rows) {
    if (kind !== 'r') throw new Error('Unexpected relation in workbench')
    if (name === 'knowledge_search' || name === 'wiki_search') continue
    if (!APPROVED_TABLES.has(name)) throw new Error('Unrecognized table in workbench')
    names.push(name)
  }
  if (!names.includes('runs') || !names.includes('messages')) throw new Error('Missing workbench tables')
  const tables: TableImage[] = []
  for (const name of names) {
    const table = identifier(schema) + '.' + identifier(name)
    const fields = await client.query<{ column_name: string; type: string; identity: boolean }>(
      `SELECT attname AS column_name, format_type(atttypid,atttypmod) AS type, attidentity<>'' AS identity
       FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`, [table])
    // A repaired legacy link table appends rowid. Match the migration's logical
    // order for its fingerprint. Restore maps the JSON fields by name.
    if (name === 'wiki_origin_links') {
      fields.rows.sort((a, b) => Number(b.column_name === 'rowid') - Number(a.column_name === 'rowid'))
    }
    const ids = fields.rows.filter(row => row.identity)
    if (ids.length !== 1) throw new Error('Expected one identity per migrated table')
    const identity = ids[0]!.column_name
    const sequence = await client.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname=$1 AND c.oid=pg_get_serial_sequence($2,$3)::regclass`, [schema, table, identity])
    if (!sequence.rows[0]) throw new Error('Missing workbench sequence')
    const state = await client.query<{ last: string; called: boolean }>(
      'SELECT last_value::text AS last, is_called AS called FROM ' + identifier(schema) + '.' + identifier(sequence.rows[0].name))
    const rows = await client.query<{ id: string; json: string }>(
      `SELECT t.${identifier(identity)}::text AS id, to_jsonb(t)::text AS json FROM ${table} t ORDER BY t.${identifier(identity)}`)
    tables.push({ name, identity, columns: checksum(fields.rows), ...state.rows[0]!,
      rows: rows.rows.map(row => [row.id, row.json]) })
  }
  return { version: 1, source: schema, tables }
}

async function capture(client: Client, schema: string) {
  await guard(client, schema)
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    const result = await image(client, schema)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

function summary(data: Image) {
  return { tables: data.tables.length, rows: data.tables.reduce((total, table) => total + table.rows.length, 0),
    sha256: checksum(data) }
}

export async function backupWorkbench(client: Client, schema: string, path: string) {
  const data = await capture(client, schema)
  save(path, data)
  return summary(load<Image>(path))
}

export async function backupChanges(client: Client, schema: string, basePath: string, deltaPath: string) {
  const base = load<Image>(basePath)
  const current = await capture(client, schema)
  if (base.source !== schema || base.tables.length !== current.tables.length) throw new Error('Backup source changed')
  let inserted = 0
  let updated = 0
  let deleted = 0
  const changes = current.tables.map((table, index) => {
    const before = base.tables[index]!
    if (table.name !== before.name || table.columns !== before.columns) throw new Error('Table structure changed')
    const previous = new Map(before.rows)
    const upsert: RecordImage[] = []
    for (const [id, json] of table.rows) {
      if (!previous.has(id)) inserted++
      else if (previous.get(id) !== json) updated++
      if (previous.get(id) !== json) upsert.push([id, json])
      previous.delete(id)
    }
    deleted += previous.size
    return { name: table.name, last: table.last, called: table.called, upsert, remove: [...previous.keys()] }
  })
  save(deltaPath, { version: 1, base: checksum(base), result: checksum(current), changes })
  return { inserted, updated, deleted, ...summary(replay(base, load<Delta>(deltaPath))) }
}

function replay(base: Image, delta: Delta) {
  if (delta.base !== checksum(base)) throw new Error('Delta does not match backup')
  for (const change of delta.changes) {
    const table = base.tables.find(item => item.name === change.name)
    if (!table) throw new Error('Unknown delta table')
    const rows = new Map(table.rows)
    for (const id of change.remove) {
      if (!rows.delete(id)) throw new Error('Delta deletion does not match backup')
    }
    for (const [id, json] of change.upsert) rows.set(id, json)
    table.rows = [...rows].sort(([a], [b]) => BigInt(a) < BigInt(b) ? -1 : 1)
    table.last = change.last
    table.called = change.called
  }
  if (checksum(base) !== delta.result) throw new Error('Delta verification failed')
  return base
}

export async function restoreWorkbench(
  client: Client, template: DatabaseSync, target: string, basePath: string, deltaPath?: string,
) {
  await guard(client, target)
  const base = load<Image>(basePath)
  const data = deltaPath ? replay(base, load<Delta>(deltaPath)) : base
  if (data.source === target) throw new Error('Restore must use a new schema')
  await restoreWorkbenchSchema(template, client, target, async (name, identity) => {
    const table = data.tables.find(item => item.name === name)
    if (!table || table.identity !== identity) throw new Error('Template differs from archive')
    const relation = identifier(target) + '.' + identifier(name)
    for (let offset = 0; offset < table.rows.length; offset += 128) {
      const rows = table.rows.slice(offset, offset + 128).map(([, json]) => json)
      await client.query(`INSERT INTO ${relation} OVERRIDING SYSTEM VALUE
        SELECT * FROM jsonb_populate_recordset(NULL::${relation}, $1::jsonb)`, ['[' + rows.join(',') + ']'])
    }
    await client.query('SELECT setval(pg_get_serial_sequence($1,$2)::regclass,$3::bigint,$4::boolean)',
      [relation, identity, table.last, table.called])
  }, async () => {
    const check = await image(client, target)
    if (checksum(check.tables) !== checksum(data.tables)) throw new Error('Restored table content or sequence differs')
  })
  return { ...summary(data), verified: true }
}
