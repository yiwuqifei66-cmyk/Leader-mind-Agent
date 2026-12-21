import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { extractPersonalMemory as extract } from '../src/agent/memory-extraction.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import type { MemoryExtractor } from '../src/personal-memory.js'
import { PostgresMemoryJobs } from '../src/postgres/memory-jobs.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { PostgresPersonalStore } from '../src/postgres/personal.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const rawUrl = process.env.WORKBENCH_PG_TEST_URL

const extractPersonalMemory: MemoryExtractor = input => extract({ ...input, model: {
  async generate(request) {
    const [{ sourceId, quotes: [quote] }] = JSON.parse(request.input)
    const text = quote === '以后我希望先交代背景。' ? '先交代背景' : '先讲结论'
    return { summary: quote, candidates: [{ sourceId, text, scope: '通用', quote, kind: 'preference', confidence: 'explicit' }] }
  },
} })

function gate() {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { open, promise }
}

test('PG memory extraction uses owner-bound sources and publishes atomically', { skip: !rawUrl, timeout: 60_000 }, async t => {
  const connectionString = validatePgTestUrl(rawUrl)
  const url = new URL(connectionString)
  assert.equal(url.host, '127.0.0.1:56547')
  assert.equal(url.pathname, '/leader_pg_test')
  const schema = 'leader_test_' + randomUUID().replaceAll('-', '')
  const pool = new pg.Pool({ connectionString, max: 3 })
  const client = new pg.Client({ connectionString })
  const db = openDatabase(':memory:')
  const app = createApp({
    db, wikiEnabled: true, wikiOrganizationEnabled: true, wikiMaintenanceEnabled: false, defaultRole: 'member',
  })
  const workers: PostgresMemoryJobs[] = []
  function worker(extract?: MemoryExtractor) {
    const instance = new PostgresMemoryJobs(pool, schema, extract)
    workers.push(instance)
    return instance
  }

  let owned = false
  try {
    const local = new WorkbenchStore(db)
    const owner = randomUUID()
    const other = randomUUID()
    local.createSession(owner)
    local.createSession(other)
    function conversation(temporary: boolean, completed = true) {
      const id = randomUUID()
      local.createConversation(owner, id, temporary)
      const { submission } = local.submit(owner, id, randomUUID(), '以后我希望先讲结论。')
      if (completed) local.complete(submission.runId, {
        id: randomUUID(), kind: 'answered', title: '合成测试', steps: [], citations: [],
      }, [])
      return id
    }
    const eligible = conversation(false)
    const excluded = conversation(false)
    const temporary = conversation(true)
    const running = conversation(false, false)
    db.prepare('UPDATE conversations SET updated_at = ? WHERE session_id = ?')
      .run(new Date(Date.now() - 3_600_000).toISOString(), owner)

    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true })
    owned = true
    await client.query(`SET search_path TO "${schema}"`)
    const personal = new PostgresPersonalStore(pool, schema)
    await personal.updateSettings(owner, { autoExtract: true, enabled: true })
    const localExtractor = worker(extractPersonalMemory)
    const disabled = worker()

    await t.test('unconfigured worker cannot enqueue or process sources', async () => {
      await assert.rejects(disabled.enqueue(owner, { text: '样例' }), { statusCode: 503 })
      await assert.rejects(disabled.retry(owner, randomUUID()), { statusCode: 503 })
      await disabled.enqueueRecent(owner, excluded)
      assert.deepEqual(await disabled.jobs(owner), [])
      await assert.rejects(localExtractor.enqueue(owner, { conversationId: temporary }), { statusCode: 400 })
      await assert.rejects(localExtractor.enqueue(other, { conversationId: eligible }), { statusCode: 404 })
    })

    await t.test('concurrent recent scans skip excluded, running and temporary conversations', async () => {
      const second = worker(extractPersonalMemory)
      await Promise.all([localExtractor.enqueueRecent(owner, excluded), second.enqueueRecent(owner, excluded)])
      await Promise.all([localExtractor.waitForIdle(), second.waitForIdle()])
      const jobs = await second.jobs(owner)
      assert.deepEqual(jobs.map(job => [job.conversationId, job.status]), [[eligible, 'completed']])
      assert.deepEqual(await second.jobs(other), [])
      const context = await personal.context(owner, '总结')
      assert.equal(context?.version, 1)
      assert.deepEqual(context?.items.map(item => item.text), ['先讲结论'])
      assert.equal(await personal.context(other, '总结'), undefined)
      const duplicate = await second.enqueue(owner, { conversationId: eligible })
      assert.equal(duplicate.id, jobs[0]!.id)
      await second.waitForIdle()
      assert.equal((await personal.list(owner)).version, 1)
    })

    await t.test('conflicts require confirmation and fabricated quotes cannot create items', async () => {
      const synthetic = worker(async input => {
        const result = await extractPersonalMemory(input)
        result.candidates.push({ kind: 'fact', confidence: 'explicit', scope: '通用',
          quote: '来源里没有这句话', text: '无效', sourceId: input.messages[0]!.id })
        return result
      })
      await synthetic.enqueue(owner, { text: '以后我希望先交代背景。' }, true)
      await synthetic.waitForIdle()
      const items = (await personal.list(owner)).items
      assert.deepEqual(items.map(item => [item.text, item.status]), [['先交代背景', 'pending'], ['先讲结论', 'active']])
      assert.equal(items[0]!.sources[0]!.kind, 'paste')
    })

    await t.test('manual retry is owner scoped and does not expose extractor errors', async () => {
      let attempts = 0
      const flaky = worker(async input => {
        if (!attempts++) throw new Error('内部故障样例')
        return extractPersonalMemory(input)
      })
      const job = await flaky.enqueue(other, { text: '以后我希望先讲结论。' })
      await flaky.waitForIdle()
      const failed = (await flaky.jobs(other))[0]!
      assert.equal(failed.status, 'failed')
      assert.doesNotMatch(JSON.stringify(failed), /内部故障样例/)
      await assert.rejects(flaky.retry(owner, job.id), { statusCode: 404 })
      assert.equal((await flaky.retry(other, job.id)).status, 'queued')
      await flaky.waitForIdle()
      assert.equal((await flaky.retry(other, job.id)).status, 'completed')
      assert.equal(attempts, 2)
      assert.equal((await personal.list(other)).items[0]!.status, 'pending')
    })

    await t.test('manual deletion supersedes an in-flight result and blocks future re-creation', async () => {
      const started = gate()
      const resume = gate()
      const slow = worker(async input => {
        started.open()
        await resume.promise
        return extractPersonalMemory(input)
      })
      await slow.enqueue(other, { text: '以后我偏好先讲结论。' })
      await started.promise
      const item = (await personal.list(other)).items[0]!
      await personal.remove(other, item.id)
      resume.open()
      await slow.waitForIdle()
      await localExtractor.enqueue(other, { text: '今后我希望先讲结论。' })
      await localExtractor.waitForIdle()
      assert.deepEqual(await personal.list(other), { version: 2, items: [] })
    })

    await t.test('source changes while extracting invalidate the job before writes', async () => {
      const changed = worker(async input => {
        await client.query('UPDATE messages SET question = $1 WHERE conversation_id = $2', ['已替换', running])
        return extractPersonalMemory(input)
      })
      const before = await personal.list(owner)
      const job = await changed.enqueue(owner, { conversationId: running })
      await changed.waitForIdle()
      const result = (await changed.jobs(owner)).find(row => row.id === job.id)
      assert.equal(result?.status, 'failed')
      assert.equal(result?.summary, undefined)
      assert.deepEqual(await personal.list(owner), before)
    })

    await t.test('stop releases an unfinished claim, recovery is explicit and idempotent', async () => {
      const started = gate()
      const blocked = worker(async () => {
        started.open()
        return new Promise<never>(() => {})
      })
      const job = await blocked.enqueue(owner, { conversationId: excluded })
      await started.promise
      await blocked.stop()
      await disabled.recover()
      await disabled.waitForIdle()
      const status = async () => (await disabled.jobs(owner)).find(row => row.id === job.id)?.status
      assert.equal(await status(), 'queued')
      await localExtractor.recover()
      await localExtractor.waitForIdle()
      assert.equal(await status(), 'completed')
      const merged = (await personal.list(owner)).items.find(item => item.text === '先讲结论')
      assert.equal(merged?.sources.length, 2)
      assert.equal(merged?.status, 'active')
    })
  } finally {
    try {
      await Promise.allSettled(workers.map(worker => worker.stop()))
      if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    } finally {
      await pool.end()
      await client.end()
      await app.close()
      db.close()
    }
  }
})
