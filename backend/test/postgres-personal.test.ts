import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { KnowledgeFileStore } from '../src/knowledge-files.js'
import { PersonalKnowledge } from '../src/personal-knowledge.js'
import { PersonalMemory } from '../src/personal-memory.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { PostgresPersonalStore } from '../src/postgres/personal.js'
import { rebuildSearchIndexes, searchKnowledge } from '../src/postgres/search.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const rawUrl = process.env.WORKBENCH_PG_TEST_URL

test('PG personal memory and private uploads preserve ownership after migration', { skip: !rawUrl }, async t => {
  const connectionString = validatePgTestUrl(rawUrl)
  const url = new URL(connectionString)
  assert.equal(url.host, '127.0.0.1:56547')
  assert.equal(url.pathname, '/leader_pg_test')
  const pool = new pg.Pool({ connectionString, max: 3 })
  const client = new pg.Client({ connectionString })
  const schema = 'leader_test_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const app = createApp({
    db, wikiEnabled: true, wikiOrganizationEnabled: true, wikiMaintenanceEnabled: false, defaultRole: 'member',
  })
  let owned = false
  try {
    const localStore = new WorkbenchStore(db)
    const local = new PersonalMemory(db)
    const files = new PersonalKnowledge(db, new KnowledgeStore(db), new KnowledgeFileStore(db))
    const a = randomUUID()
    const b = randomUUID()
    localStore.createSession(a)
    localStore.createSession(b)
    const submit = (owner: string, temp: boolean) => {
      const conversation = randomUUID()
      localStore.createConversation(owner, conversation, temp)
      return localStore.submit(owner, conversation, randomUUID(), '以后请先列结论。').submission.messageId
    }
    const messageId = submit(a, false)
    const tempId = submit(a, true)
    const foreignId = submit(b, false)
    const preference = { scope: '通用', kind: 'preference' as const }
    local.updateSettings(a, { enabled: true, autoExtract: true })
    const original = local.remember(a, { ...preference, messageId })
    const bytes = Buffer.from('这是仅在自己账号可见的行星观察手册。')
    const oldFile = files.upload(a, '观察记录.txt', bytes)

    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true })
    owned = true
    await client.query(`SET search_path TO "${schema}"`)
    await rebuildSearchIndexes(client)
    const store = new PostgresPersonalStore(pool, schema)

    await t.test('settings, epochs and sources survive transfer without activating temporary messages', async () => {
      assert.deepEqual(await store.settings(a), local.settings(a))
      assert.deepEqual(await store.list(a), local.list(a))
      assert.deepEqual(await store.context(a, '请求'), local.context(a, '请求'))
      assert.equal(await store.stillCurrent(a, original), true)
      assert.equal(await store.stillCurrent(b, original), false)
      await assert.rejects(store.settings('missing'), { statusCode: 404 })
      await assert.rejects(store.remember(a, { ...preference, messageId: tempId }), { statusCode: 400 })
      await assert.rejects(store.remember(a, { ...preference, messageId: foreignId }), { statusCode: 404 })
      await assert.rejects(store.remove(b, original.id), { statusCode: 404 })
      await assert.rejects(store.update(b, original.id, { text: '越权' }), { statusCode: 404 })
      assert.deepEqual(await store.list(b), { version: 0, items: [] })
      assert.equal((await store.list(a)).version, 1)
      await store.updateSettings(a, { autoExtract: false, enabled: false })
      await store.updateSettings(a, { autoExtract: false })
      assert.equal(await store.context(a, '请求'), undefined)
      const epoch = await client.query('SELECT epoch::int FROM personal_memory_settings WHERE owner=$1', [a])
      assert.equal(epoch.rows[0].epoch, 2)
      await store.updateSettings(a, { enabled: true })
      await client.query('UPDATE messages SET question=$1 WHERE id=$2', ['原文已换版', messageId])
      assert.equal(await store.context(a, '请求'), undefined)
      assert.equal(await store.stillCurrent(a, original), false)
      const suspended = (await store.list(a)).items[0]!
      assert.equal(suspended.status, 'suspended')
      assert.deepEqual(suspended.sources, [])
      await assert.rejects(store.update(a, original.id, { action: 'confirm' }), { statusCode: 400 })
    })

    await t.test('manual edits, racing saves, tombstones, redaction and index updates stay atomic', async () => {
      const edited = await store.update(a, original.id, { text: '汇报先列结论', action: 'confirm' })
      assert.equal(edited.version, 2)
      assert.equal(edited.status, 'active')
      const repeated = await Promise.all([1, 2].map(() => store.remember(a, {
        ...preference, scope: '工作汇报', text: '周报最后列出下一步',
      })))
      assert.equal(repeated[0]!.id, repeated[1]!.id)
      const general = await store.context(a, '周报')
      assert.deepEqual(general?.items.map(item => item.id), [original.id])
      const context = await store.context(a, '工作汇报周报')
      assert.equal(context?.version, 4)
      assert.deepEqual(context?.items.map(i => i.id), [repeated[0]!.id, original.id])
      await store.remove(a, original.id)
      await assert.rejects(store.remove(a, original.id), { statusCode: 404 })
      assert.equal(await store.stillCurrent(a, edited), false)
      assert.equal((await store.list(a)).items.length, 1)
      const erased = await client.query('SELECT text, status, confirmed_at, sources_json FROM personal_memory_items WHERE id=$1', [original.id])
      assert.deepEqual(erased.rows[0], { text: '', status: 'deleted', confirmed_at: null, sources_json: '[]' })
      const tombstones = await client.query('SELECT item_key FROM personal_memory_tombstones WHERE owner=$1', [a])
      assert.equal(tombstones.rowCount, 2)
      const index = await client.query('SELECT version::int, entries_json FROM personal_memory_index WHERE owner=$1', [a])
      assert.equal(index.rows[0].version, 5)
      assert.deepEqual(JSON.parse(index.rows[0].entries_json), [{ id: repeated[0]!.id, scope: '工作汇报' }])
    })

    await t.test('only the owner can list, read, search and delete private files', async () => {
      assert.deepEqual((await store.personalUpload(a, oldFile.id)).bytes, bytes)
      assert.deepEqual(await store.listUploads(b), [])
      await assert.rejects(store.personalUpload(b, oldFile.id), { statusCode: 404 })
      await assert.rejects(store.removeUpload(b, oldFile.id), { statusCode: 404 })
      const payload = Buffer.from('---\nstatus: reviewed\n---\n北极光观测依赖晴朗天气与观测点位置。')
      const uploaded = await store.upload(a, '资料.md', payload)
      assert.equal(uploaded.status, 'ready')
      assert.equal((await store.upload(a, '资料.md', payload)).id, uploaded.id)
      const ownHits = await searchKnowledge(client, '北极光', {}, a)
      assert.ok(ownHits.some(hit => hit.documentId === uploaded.id && hit.status === 'sample' && hit.visibility === 'personal'))
      assert.deepEqual(await searchKnowledge(client, '北极光', {}, b), [])
      assert.deepEqual(await searchKnowledge(client, '北极光'), [])
      const failed = await store.upload(a, '错误.txt', Buffer.from([255]))
      assert.equal(failed.status, 'failed')
      await assert.rejects(store.personalUpload(a, failed.id), { statusCode: 404 })
      await store.removeUpload(a, uploaded.id)
      assert.deepEqual(await searchKnowledge(client, '北极光', {}, a), [])
      assert.equal((await client.query('SELECT 1 FROM knowledge_change_events')).rowCount, 0)
    })
  } finally {
    try {
      if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    } finally {
      await pool.end()
      await client.end()
      await app.close()
      db.close()
    }
  }
})
