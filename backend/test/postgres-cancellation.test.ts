import assert from 'node:assert/strict'
import test from 'node:test'
import { executeLocalRun } from '../src/postgres/local-run.js'
import { ModelCatalog } from '../src/model-catalog.js'
import type { PostgresRehearsalHandle } from '../src/postgres/connection.js'

test('PG run passes cancellation to an in-flight model', async () => {
  const controller = new AbortController()
  let received: AbortSignal | undefined
  let release!: () => void
  const started = Promise.withResolvers<void>()
  const models = new ModelCatalog([{ id: 'mock', label: 'mock', client: { supportsImage: true,
    async generate(_request, signal) {
      received = signal
      started.resolve()
      await new Promise<void>(resolve => { release = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
      signal.throwIfAborted()
      return {}
    },
  } }])
  const store = {
    workbench: {
      history: async () => ({ conversation: { temporary: true }, items: [{ messageId: 'message', attachment: { id: 'image' }, question: '读取附件', latestRun: { id: 'run', status: 'running' } }] }),
      download: async () => ({ name: 'fixture.png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=', 'base64') }),
      ownedRun: async () => ({ modelId: 'mock' }),
      saveProgress: async () => {}, failPendingRun: async () => {},
    },
    knowledge: { catalog: async () => [], fileCatalog: async () => [] },
    evidence: {},
  } as unknown as PostgresRehearsalHandle
  const run = executeLocalRun(store, 'owner', { runId: 'run', messageId: 'message', conversationId: 'conversation', sequence: 0, deduplicated: false, attachmentId: null, status: 'running' }, models, false, undefined, controller.signal)
  try {
    await Promise.race([started.promise, run.then(() => { throw new Error("model never started") })])
    controller.abort(new Error('conversation deleted'))
    assert.equal(received?.aborted, true)
  } finally {
    release?.()
    await run
  }
})

// Uses only the explicitly configured isolated test database.
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { WorkbenchStore } from '../src/workbench-store.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { createPostgresPilot } from '../src/postgres/pilot-app.js'

const url = process.env.WORKBENCH_PG_TEST_URL
test('PG delete commits before aborting the owned conversation model', { skip: !url }, async () => {
  const client = new pg.Client({ connectionString: validatePgTestUrl(url!) })
  const schema = 'leader_test_cancel_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  let app: Awaited<ReturnType<typeof createPostgresPilot>> | undefined
  let migrated = false
  let release: (() => void) | undefined
  const started = Promise.withResolvers<AbortSignal>()
  const models = new ModelCatalog([{ id: 'mock', label: 'mock', client: {
    async generate(_request, signal) {
      started.resolve(signal)
      await new Promise<void>(resolve => { release = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
      signal.throwIfAborted()
      return {}
    },
  } }])
  try {
    const auth = new AccountAuth(db, '', 'member')
    const user = await auth.register('cancel_owner', 'ExamplePwd123', false, undefined, undefined)
    const other = await auth.register('cancel_other', 'ExamplePwd123', false, undefined, undefined)
    const owner = auth.current(user.token)!.ownerId
    const id = randomUUID()
    new WorkbenchStore(db).createConversation(owner, id)
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    migrated = true
    app = await createPostgresPilot(schema, { models })
    const cookies = { [accountCookie]: user.token }
    assert.equal((await app.inject({ method: 'POST', url: `/api/conversations/${id}/messages`, cookies,
      payload: { requestId: randomUUID(), question: '如何提升团队协作效率？', modelId: 'mock' } })).statusCode, 202)
    const signal = await Promise.race([started.promise, new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('model did not start')), 5000); timer.unref()
    })])
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}`, cookies: { [accountCookie]: other.token } })).statusCode, 404)
    assert.equal(signal.aborted, false)
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}`, cookies })).statusCode, 200)
    assert.equal(signal.aborted, true)
    assert.equal((await app.inject({ method: 'GET', url: `/api/conversations/${id}`, cookies })).statusCode, 404)
  } finally {
    release?.()
    await app?.close()
    if (migrated) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    await client.end()
    await fixture.close()
    db.close()
  }
})
