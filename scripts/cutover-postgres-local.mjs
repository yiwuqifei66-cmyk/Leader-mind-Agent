// Build a candidate with the old server running. A separate activation refuses
// a busy port, a changed SQLite source, an incomplete backup or a reused target.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { backupWorkbench, backupChanges, restoreWorkbench } from '../backend/src/postgres/archive.ts'
import { openPostgresRehearsal } from '../backend/src/postgres/connection.ts'
import { inventorySqliteJobs, inspectPostgresJobs } from '../backend/src/postgres/jobs.ts'
import { migrateSqliteToPostgres, verifyMigration } from '../backend/src/postgres/migration.ts'
import { validatePgTestUrl } from '../backend/src/postgres/migration-cli.ts'
import { activeLocalSchema, connectionUrl, liveSchema, marker, profile, localWikiSettings } from '../backend/src/postgres/profile.ts'
import { isLinkedKnowledgeId } from '../backend/src/team-knowledge.ts'
import { RequestError } from '../backend/src/contracts.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const local = resolve(root, '.data/pg-local')
const sourcePath = resolve(root, '.data/workbench.sqlite')
const unique = () => randomUUID().replaceAll('-', '')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
const readonly = path => new DatabaseSync(path, { readOnly: true })
let stage = 'configuration'

function inspect(source) {
  assert.equal(source.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(source.prepare('PRAGMA foreign_key_check').all().length, 0)
  const jobs = inventorySqliteJobs(source)
  assert.ok(jobs.every(job => !job.active && !job.waiting && !job.unknown))
  const { wikiReviewerIds = [] } = localWikiSettings(process.env)
  for (const id of wikiReviewerIds) {
    assert.equal(source.prepare('SELECT COUNT(*) AS n FROM workbench_accounts WHERE id=?').get(id).n, 1)
  }
  return jobs
}

async function compare(source, client, schema) {
  const jobs = inspect(source)
  const result = await verifyMigration(source, client, schema, { withSearch: true })
  assert.equal(result.ok, true)
  assert.deepEqual((await inspectPostgresJobs(client, schema)).before, jobs)
  return { tables: result.tables.length, rows: result.tables.reduce((n, row) => n + row.targetRowCount, 0), jobs }
}

// Compare the exact reference, version and owner. Sources outside this workspace
// are never opened or treated as locally available. No user content enters the log.
async function history(source, schema) {
  const store = await openPostgresRehearsal(schema)
  const counts = { completed: 0, traces: 0, progress: 0, citations: 0, current: 0, archived: 0, external: 0, unavailable: 0, lost: 0 }
  const original = source.prepare(`SELECT p.text, d.active FROM knowledge_passages p
    JOIN knowledge_documents d USING (document_id,version)
    WHERE p.document_id=? AND p.version=? AND p.passage_id=? AND d.withdrawn=0
      AND (d.owner_session IS NULL OR d.owner_session=?)`)
  try {
    const records = source.prepare(`SELECT c.session_id,r.id,r.answer,r.trace,r.thinking FROM runs r
      JOIN conversations c ON r.conversation_id=c.id WHERE r.status='completed' AND r.answer IS NOT NULL`).all()
    for (const { session_id: owner, id, answer, trace, thinking } of records) {
      const run = await store.workbench.ownedRun(owner, id)
      assert.deepEqual(run.answer, JSON.parse(answer))
      assert.deepEqual(run.trace ?? null, JSON.parse(trace ?? 'null'))
      assert.equal(run.thinking ?? '', thinking ?? '')
      if (trace) counts.traces++
      if (thinking) counts.progress++
      counts.completed++
      for (const key of run.answer.citations) {
        counts.citations++
        const linked = isLinkedKnowledgeId(key.documentId)
        const row = linked ? undefined : original.get(key.documentId, key.version, key.passageId, owner)
        try {
          const display = await store.evidence.displayReference(owner, id, key, true)
          assert.ok(row && row.text === display.passage.text)
          assert.equal(Boolean(row.active), display.isCurrent)
          if (display.isCurrent) counts.current++
          else counts.archived++
        } catch (error) {
          if (!(error instanceof RequestError && [404, 409].includes(error.statusCode))) throw error
          if (row) counts.lost++
          else if (linked) counts.external++
          else counts.unavailable++
        }
      }
    }
    assert.equal(counts.lost, 0)
    return counts
  } finally { await store.close() }
}

async function proveRestore(client, template, base, delta) {
  const target = 'leader_local_chk_' + unique()
  const { verified, sha256 } = await restoreWorkbench(client, template, target, base, delta)
  try {
    assert.equal(verified, true)
    if (!delta) assert.equal((await verifyMigration(template, client, target, { withSearch: true })).ok, true)
    return sha256
  } finally {
    // This random check schema was just created by this invocation, never reused.
    assert.match(target, /^leader_local_chk_[0-9a-f]{32}$/)
    await client.query(`DROP SCHEMA "${target}" CASCADE`)
  }
}

function files(id) {
  assert.match(id, /^[0-9a-f]{32}$/)
  const folder = resolve(local, 'backups', id)
  const schema = 'leader_local_live_' + id
  assert.match(schema, liveSchema)
  return {
    id, folder, schema, template: resolve(folder, 'rehearsal-copy.sqlite'), base: resolve(folder, 'full.json'),
    manifest: resolve(folder, 'manifest.json'),
  }
}

async function prepare(client) {
  stage = 'consistent-copy'
  const paths = files(unique())
  const { folder, schema, template, base, manifest } = paths
  mkdirSync(resolve(local, 'backups'), { recursive: true })
  mkdirSync(folder)
  const source = readonly(sourcePath)
  try {
    inspect(source)
    await backup(source, template)
  } finally { source.close() }
  const copy = readonly(template)
  try {
    stage = 'migration'
    inspect(copy)
    const report = await migrateSqliteToPostgres(copy, client, schema, { apply: true, withSearch: true })
    assert.ok(report.applied && report.verification?.ok)
    stage = 'reconciliation'
    const comparison = await compare(copy, client, schema)
    stage = 'history'
    const references = await history(copy, schema)
    stage = 'archive'
    const full = await backupWorkbench(client, schema, base)
    assert.equal(full.rows, comparison.rows)
    assert.equal(full.tables, comparison.tables)
    stage = 'restore'
    assert.equal(await proveRestore(client, copy, base), full.sha256)
    const data = {
      prepared: new Date().toISOString(), id: paths.id, schema,
      ...comparison, references, full, restored: true, baseDigest: digest(base), sourceDigest: digest(template),
    }
    save(manifest, data)
    console.log(JSON.stringify({ state: 'prepared', ...data }))
  } finally { copy.close() }
}

function manifestFor(paths) {
  const data = json(paths.manifest)
  assert.ok(data.restored && data.schema === paths.schema && data.id === paths.id)
  assert.equal(data.baseDigest, digest(paths.base))
  assert.equal(data.sourceDigest, digest(paths.template))
  return data
}

async function activate(client, paths) {
  stage = 'quiesce'
  const gate = createServer((_request, response) => {
    response.writeHead(503, { 'Retry-After': '10', Connection: 'close' })
    response.end()
  })
  await new Promise((accept, reject) => {
    gate.once('error', reject)
    gate.listen({ port: 3001, host: '127.0.0.1', exclusive: true }, accept)
  })
  try {
    stage = 'last-comparison'
    const data = manifestFor(paths)
    const source = readonly(sourcePath)
    try {
      const version = () => source.prepare('PRAGMA data_version').get().data_version
      const initialVersion = version()
      const checked = await compare(source, client, paths.schema)
      assert.equal(checked.rows, data.rows)
      assert.equal(checked.tables, data.tables)
      const changes = await backupChanges(client, paths.schema, paths.base, resolve(paths.folder, 'before-' + unique() + '.json'))
      assert.equal(changes.inserted + changes.updated + changes.deleted, 0)
      assert.equal(changes.sha256, data.full.sha256)
      assert.equal(version(), initialVersion)
      stage = 'activation'
      const activated = new Date().toISOString()
      save(resolve(paths.folder, 'verified-' + unique() + '.json'), { activated, ...checked, changes })
      writeFileSync(marker, paths.schema + '\n', { flag: 'wx', mode: 0o600 })
      console.log(JSON.stringify({ state: 'active', activated, ...checked, changes }))
    } finally { source.close() }
  } finally { gate.close() }
}

async function checkpoint(client, paths) {
  stage = 'checkpoint'
  assert.equal(activeLocalSchema(process.env), paths.schema)
  manifestFor(paths)
  const copy = readonly(paths.template)
  try {
    const delta = resolve(paths.folder, 'delta-' + unique() + '.json')
    const changes = await backupChanges(client, paths.schema, paths.base, delta)
    stage = 'restore-checkpoint'
    assert.equal(await proveRestore(client, copy, paths.base, delta), changes.sha256)
    save(delta + '.verified', { at: new Date().toISOString(), ...changes })
    console.log(JSON.stringify({ state: 'restored-checkpoint', ...changes }))
  } finally { copy.close() }
}

async function main([action, id, ...extra]) {
  assert.equal(extra.length, 0)
  assert.ok(['prepare', 'activate', 'checkpoint'].includes(action))
  assert.equal(action === 'prepare', id === undefined)
  assert.ok(profile.local && process.env.WORKBENCH_STORAGE === 'postgres-local')
  assert.ok(!process.env.WORKBENCH_PG_SCHEMA && !process.env.WORKBENCH_DB_PATH)
  if (action !== 'checkpoint') assert.ok(!existsSync(marker))
  const connectionString = validatePgTestUrl(connectionUrl(process.env))
  assert.equal(new URL(connectionString).host, '127.0.0.1:56549')
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 })
  try {
    await client.connect()
    const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtextextended('local-workbench-cutover', 2)) AS acquired")
    assert.equal(rows[0]?.acquired, true)
    if (action === 'prepare') await prepare(client)
    if (action === 'activate') await activate(client, files(id))
    if (action === 'checkpoint') await checkpoint(client, files(id))
  } finally { await client.end() }
}

main(process.argv.slice(2)).catch(error => {
  const code = /^[A-Z0-9_]{1,48}$/.test(error?.code ?? '') ? error.code : 'FAILED'
  console.error('本机迁移检查未通过。请核对服务、任务、快照与目标配置。', stage, code)
  process.exitCode = 1
})
