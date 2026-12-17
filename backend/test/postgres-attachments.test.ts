import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import Fastify from 'fastify'
import pg from 'pg'
import { openDatabase } from '../src/database.js'
import { registerAttachments } from '../src/postgres/attachments.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { PostgresWorkbench, WorkbenchError } from '../src/postgres/workbench.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const url = process.env.WORKBENCH_PG_TEST_URL

test('PG attachments enforce quotas, ownership, expiry and atomic claim by message', { skip: !url }, async () => {
  const connectionString = validatePgTestUrl(url)
  assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
  const schema = 'leader_test_a_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const pool = new pg.Pool({ connectionString })
  const client = new pg.Client({ connectionString })
  const app = Fastify()
  let migrated = false
  try {
    const fixture = new WorkbenchStore(db)
    const owner = randomUUID()
    const other = randomUUID()
    const id = randomUUID()
    const second = randomUUID()
    fixture.createSession(owner)
    fixture.createSession(other)
    fixture.createConversation(owner, id)
    fixture.createConversation(owner, second)
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true })
    migrated = true
    await client.query(`SET search_path TO "${schema}"`)
    const store = new PostgresWorkbench(pool, schema)
    app.setErrorHandler((error, _req, reply) => {
      if (error instanceof WorkbenchError && error.code === 'NOT_FOUND') return reply.code(404).send({})
      throw error
    })
    registerAttachments(app, store, async request => request.headers['x-test-owner'] as string)
    const upload = (fileName = 'sample.md', account = owner) => app.inject({
      method: 'POST', url: `/api/conversations/${id}/attachments?fileName=${fileName}`,
      headers: { 'content-type': 'application/octet-stream', 'x-test-owner': account },
      payload: Buffer.from('synthetic text'),
    })
    const download = (file: string, account = owner, conversation = id) => app.inject({
      method: 'GET', url: `/api/conversations/${conversation}/attachments/${file}`,
      headers: { 'x-test-owner': account },
    })
    assert.equal((await upload('fake.png')).statusCode, 400)
    assert.equal((await upload('other.txt', other)).statusCode, 404)
    const expired = (await upload()).json().attachmentId
    await client.query('UPDATE attachments SET expires_at = 1 WHERE id = $1', [expired])
    assert.equal((await download(expired)).statusCode, 404)
    await assert.rejects(store.submit(owner, id, randomUUID(), '', expired), { code: 'NOT_FOUND' })

    const response = await upload()
    assert.equal(response.statusCode, 201)
    const file = response.json()
    assert.equal(file.size, 14)
    const read = await download(file.attachmentId)
    assert.equal(read.body, 'synthetic text')
    assert.equal(read.headers['x-content-type-options'], 'nosniff')
    assert.equal((await download(file.attachmentId, other)).statusCode, 404)
    assert.equal((await download(file.attachmentId, owner, second)).statusCode, 404)
    await assert.rejects(store.submit(owner, second, randomUUID(), '', file.attachmentId), { code: 'NOT_FOUND' })
    const requestId = randomUUID()
    const submit = () => store.submit(owner, id, requestId, '', file.attachmentId)
    const first = await submit()
    assert.equal((await submit()).runId, first.runId)
    assert.equal((await store.download(owner, file.attachmentId)).expiresAt, null)
    const history = await store.history(owner, id)
    assert.equal(history.items.length, 1)
    assert.equal(history.items[0]?.attachmentSize, file.size)
    await client.query(`INSERT INTO attachments (id, conversation_id, name, media_type, bytes, expires_at)
      SELECT 'file-' || i, $1, 'test.txt', 'text/plain', 'test'::bytea, NULL
      FROM generate_series(1, 28) i`, [id])
    const race = await Promise.all([upload(), upload()])
    assert.deepEqual(race.map(r => r.statusCode).sort(), [201, 400])
  } finally {
    try {
      await app.close()
      if (migrated) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    } finally {
      db.close()
      await Promise.all([client.end(), pool.end()])
    }
  }
})
