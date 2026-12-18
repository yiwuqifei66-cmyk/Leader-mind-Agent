import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { WorkbenchStore } from '../src/workbench-store.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { PostgresPersonalStore } from '../src/postgres/personal.js'

const url = process.env.WORKBENCH_PG_TEST_URL

test('maintenance commands target one PG schema and roll back invalid handbook imports', { skip: !url }, async () => {
  const connectionString = validatePgTestUrl(url)
  assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
  const schema = 'leader_test_cli_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  const owner = randomUUID()
  new WorkbenchStore(db).createSession(owner)
  const client = new pg.Client({ connectionString })
  const pool = new pg.Pool({ connectionString })
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const folder = mkdtempSync(join(root, '.pg-cli-'))
  const policy = (id: string, version = '1') => [
    '---', 'id: ' + id, 'version: ' + version, 'title: 合成请假办理', 'source: 合成制度',
    'status: reviewed', 'desensitized: true', 'scope: {"campus":{"kind":"all"},"format":"any"}',
    '---', '## 请假条件', '请假须提前一天联系合成测试老师，提交请假申请。',
  ].join('\n')
  function run(file: string, args: string[], expected = 0) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'backend/src/' + file + '.ts'), ...args], {
      cwd: root, windowsHide: true, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, WORKBENCH_STORAGE: 'postgres-rehearsal', WORKBENCH_PG_SCHEMA: schema },
    })
    assert.equal(result.status, expected, result.stderr)
    return result.stdout
  }
  let owned = false
  try {
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    owned = true
    await client.query(`SET search_path TO "${schema}"`)
    const file = join(folder, 'example.md')
    const original = join(folder, 'sample.txt')
    writeFileSync(file, policy('cli-doc'))
    writeFileSync(original, 'synthetic original')
    run('build-canonical-knowledge', ['--import', file, '--topic', 'consultation'])
    assert.equal((await client.query('SELECT topic FROM canonical_documents')).rows[0].topic, 'consultation')
    assert.equal((await client.query('SELECT 1 FROM knowledge_canonical_links')).rowCount, 1)
    run('attach-knowledge-file', ['cli-doc', original])
    assert.equal((await client.query('SELECT bytes FROM knowledge_files')).rows[0].bytes.toString(), 'synthetic original')
    const personal = new PostgresPersonalStore(pool, schema)
    const uploaded = await personal.upload(owner, 'notes.md', Buffer.from('合成个人笔记不允许通过共享资料命令添加原件。'))
    run('attach-knowledge-file', [uploaded.id, original], 1)
    run('build-canonical-knowledge', [])
    assert.equal((await client.query('SELECT 1 FROM canonical_documents')).rowCount, 1)
    assert.equal((await client.query('SELECT 1 FROM knowledge_files')).rowCount, 1)
    run('scan-wiki', [])
    assert.ok((await client.query('SELECT 1 FROM wiki_change_requests')).rowCount)
    assert.equal((await client.query('SELECT 1 FROM wiki_pages')).rowCount, 0)
    await client.query('UPDATE canonical_documents SET withdrawn=1, active=0')
    writeFileSync(file, policy('cli-doc', '2'))
    const second = join(folder, 'second.md')
    writeFileSync(second, policy('extra'))
    run('build-canonical-knowledge', ['--import', second, file], 1)
    assert.equal((await client.query('SELECT 1 FROM knowledge_documents WHERE owner_session IS NULL')).rowCount, 1)
    assert.equal((await client.query('SELECT 1 FROM knowledge_change_events')).rowCount, 1)
    assert.equal((await client.query('SELECT 1 FROM canonical_documents WHERE withdrawn=0')).rowCount, 0)
    assert.equal((await client.query('SELECT 1 FROM knowledge_canonical_links')).rowCount, 1)
    writeFileSync(file, policy('invalid').replace('desensitized: true', 'desensitized: false'))
    run('build-canonical-knowledge', ['--import', file], 1)
  } finally {
    try {
      if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    } finally {
      await fixture.close()
      db.close()
      await Promise.all([pool.end(), client.end()])
      rmSync(folder, { recursive: true, force: true })
    }
  }
})
