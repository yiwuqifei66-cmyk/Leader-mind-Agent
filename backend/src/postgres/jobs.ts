import { profile } from './profile.js'
import type { DatabaseSync } from 'node:sqlite'
import type { Client, PoolClient } from 'pg'
import { REQUIRED_PG_DATABASE, REQUIRED_PG_MAJOR, validateSchemaName } from './migration.js'

// Only fixed identifiers appear in inventory SQL. Never return job IDs, payloads,
// (possibly user-provided) unknown statuses, session IDs or error messages.
const queues = [
  { table: 'runs', active: 'running', waiting: '', other: ['failed', 'completed'] },
  { table: 'personal_memory_jobs', active: 'running', waiting: 'queued', other: ['failed', 'completed'] },
  { table: 'personal_knowledge_uploads', active: 'processing', waiting: '', other: ['failed', 'ready'] },
  { table: 'wiki_auto_reviews', active: 'checking', waiting: '', other: ['blocked', 'published'] },
  { table: 'wiki_maintenance_tasks', active: 'running', waiting: 'pending', other: ['done', 'failed', 'manual_required'] },
  { table: 'wiki_catalog_jobs', active: 'running', waiting: 'pending', other: ['done', 'failed'] },
] as const

type Queue = typeof queues[number]
type PgClient = Client | PoolClient
type StateCount = { state: unknown; amount: unknown }
type QueueCounts = {
  table: Queue['table']
  present: boolean
  active: number
  waiting: number
  other: number
  unknown: number
}

export interface JobRecoveryOptions {
  apply?: boolean
  writersPaused?: boolean
  maintenanceEnabled?: boolean
  catalogEnabled?: boolean
  maintenanceMaxAttempts?: number
}

function groupByState(queue: Queue, prefix: string) {
  const column = queue.table === 'wiki_auto_reviews' ? 'state' : 'status'
  return `SELECT ${column} AS state, COUNT(*) AS amount FROM ${prefix}${queue.table} GROUP BY ${column}`
}

function summarize(queue: Queue, rows?: StateCount[]): QueueCounts {
  const counts = { table: queue.table, present: Boolean(rows), active: 0, waiting: 0, other: 0, unknown: 0 }
  for (const row of rows ?? []) {
    const n = Number(row.amount)
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid task count')
    if (row.state === queue.active) counts.active += n
    else if (queue.waiting && row.state === queue.waiting) counts.waiting += n
    else if (queue.other.some(status => status === row.state)) counts.other += n
    else counts.unknown += n
  }
  return counts
}

/** Take a single consistent read snapshot, including when called on a read-only backup. */
export function inventorySqliteJobs(source: DatabaseSync): QueueCounts[] {
  const ownSnapshot = !source.isTransaction
  if (ownSnapshot) source.exec('BEGIN')
  try {
    const tables = new Set(source.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'")
      .all().map(row => row.name))
    return queues.map(queue => {
      if (!tables.has(queue.table)) return summarize(queue)
      const rows = source.prepare(groupByState(queue, 'main.')).all()
      return summarize(queue, rows.map(row => ({ state: row.state, amount: row.amount })))
    })
  } finally {
    if (ownSnapshot) source.exec('ROLLBACK')
  }
}

async function pgInventory(client: PgClient, prefix: string, tables: Set<string>) {
  const inventory: QueueCounts[] = []
  for (const queue of queues) {
    const rows = tables.has(queue.table)
      ? (await client.query<StateCount>(groupByState(queue, prefix))).rows
      : undefined
    inventory.push(summarize(queue, rows))
  }
  return inventory
}

async function recoverWiki(
  client: PgClient,
  prefix: string,
  table: 'wiki_maintenance_tasks' | 'wiki_catalog_jobs',
  maxAttempts: number,
  now: Date,
) {
  const reason = table === 'wiki_catalog_jobs'
    ? '服务重启前编目任务已达到最大重试次数，请重新触发扫描。'
    : '服务重启前任务已达到最大重试次数，请人工处理或重新触发巡检。'
  const exhausted = await client.query(`
    UPDATE ${prefix}${table}
       SET status = 'failed', reason = $1, updated_at = $2, finished_at = $2
     WHERE status = 'running' AND attempts >= $3`, [reason, now.toISOString(), maxAttempts])
  const retry = await client.query(`
    UPDATE ${prefix}${table}
       SET status = 'pending', available_at = $1, updated_at = $2
     WHERE status = 'running' AND attempts < $3`, [now.getTime(), now.toISOString(), maxAttempts])
  return (exhausted.rowCount ?? 0) + (retry.rowCount ?? 0)
}

/**
 * Caller owns a dedicated idle connection. Run the mutating pass only after
 * migration verification, with all writers drained on the disposable target.
 * Uploads and automatic reviews keep their original processing/checking flags
 * for their normal workers. No worker, model, file import or timer starts here.
 */
export async function inspectPostgresJobs(client: PgClient, schema: string, options: JobRecoveryOptions = {}) {
  validateSchemaName(schema)
  if (process.env.NODE_ENV === 'production' && !profile.production) throw new Error('Recovery rehearsal is disabled in production')
  if (client.getTransactionStatus() !== 'I') throw new Error('Expected an idle PostgreSQL connection')
  const apply = options.apply === true
  if (apply && options.writersPaused !== true) throw new Error('Pause writers before recovering tasks')
  const attempts = options.maintenanceMaxAttempts ?? 2
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new Error('Invalid maintenance attempt limit')

  const prefix = `"${schema}".`
  await client.query(apply ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    await client.query('SET LOCAL search_path = pg_catalog')
    const target = (await client.query(`
      SELECT current_database() AS db, host(inet_server_addr()) AS addr,
             inet_server_port() AS port, current_setting('server_version_num')::int AS version`)).rows[0]
    if (target?.db !== REQUIRED_PG_DATABASE || target.addr !== '127.0.0.1' || target.port !== profile.port
      || Math.floor(target.version / 10000) !== REQUIRED_PG_MAJOR) {
      throw new Error('Unexpected recovery rehearsal database')
    }
    const relations = await client.query<{ name: string }>(`
      SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'r'`, [schema])
    const tables = new Set(relations.rows.map(row => row.name))
    const present = queues.filter(queue => tables.has(queue.table))
    if (!tables.has('runs')) throw new Error('Missing migrated workbench schema')
    if (apply) {
      const targets = present.map(queue => prefix + queue.table)
      // Fail before changing anything if a writer is still active.
      await client.query(`LOCK TABLE ${targets.join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`)
    }

    const before = await pgInventory(client, prefix, tables)
    let changed = 0
    if (apply) {
      const error = { code: 'INTERRUPTED', message: '服务已重启，之前的回复中断了。可以重试。' }
      const interrupted = await client.query(`
        UPDATE ${prefix}runs SET status = 'failed', sequence = sequence + 1, error = $1
         WHERE status = 'running'`, [JSON.stringify(error)])
      changed += interrupted.rowCount ?? 0
      if (tables.has('personal_memory_jobs')) {
        const memory = await client.query(`
          UPDATE ${prefix}personal_memory_jobs SET status = 'queued' WHERE status = 'running'`)
        changed += memory.rowCount ?? 0
      }
      const now = new Date()
      if (options.maintenanceEnabled === true && tables.has('wiki_maintenance_tasks')) {
        changed += await recoverWiki(client, prefix, 'wiki_maintenance_tasks', attempts, now)
      }
      if (options.catalogEnabled === true && tables.has('wiki_catalog_jobs')) {
        changed += await recoverWiki(client, prefix, 'wiki_catalog_jobs', 2, now)
      }
    }
    const after = apply ? await pgInventory(client, prefix, tables) : before
    await client.query('COMMIT')
    return { before, after, changed }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}
