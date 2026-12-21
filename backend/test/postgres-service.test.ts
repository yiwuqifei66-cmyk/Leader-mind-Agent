import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { rehearsalAddress } from '../src/postgres/address.js'
import { runProgress } from '../src/postgres/run-progress.js'
import { openPostgresRehearsal } from '../src/postgres/connection.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'

test('rehearsal listener cannot use a public address, production, proxy or everyday port', () => {
  assert.deepEqual(rehearsalAddress({}), { host: '127.0.0.1', port: 56548 })
  for (const config of [{ WORKBENCH_HOST: '0.0.0.0' }, { WORKBENCH_PORT: '3001' },
    { NODE_ENV: 'production' }, { WORKBENCH_TRUST_PROXY: 'true' }]) {
    assert.throws(() => rehearsalAddress(config))
  }
})

const url = process.env.WORKBENCH_PG_TEST_URL
test('server.ts serves PG snapshots, deltas, resume, retries and session revocation over loopback',
  { skip: !url, timeout: 45000 }, async () => {
    const connectionString = validatePgTestUrl(url)
    assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
    const schema = 'leader_test_http_' + randomUUID().replaceAll('-', '')
    const db = openDatabase(':memory:')
    const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
    const client = new pg.Client({ connectionString })
    let owned = false
    let service: ReturnType<typeof spawn> | undefined
    let store: Awaited<ReturnType<typeof openPostgresRehearsal>> | undefined
    try {
      const accounts = new AccountAuth(db, '', 'member')
      const teacher = await accounts.register('teacher_sse', 'Training ExamplePw456', false, undefined, undefined)
      const other = await accounts.register('observer_sse', 'Training ExamplePw789', false, undefined, undefined)
      const owner = accounts.current(teacher.token)!.ownerId
      await client.connect()
      await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
      owned = true
      store = await openPostgresRehearsal(schema)
      const wb = store.workbench
      const conversation = await wb.createConversation(owner, '合成流式会话')
      const first = await wb.submit(owner, conversation.id, randomUUID(), '测试流式输出')
      const server = fileURLToPath(new URL('../src/server.ts', import.meta.url))
      service = spawn(process.execPath, ['--import', 'tsx', server], {
        windowsHide: true,
        env: { ...process.env, NODE_ENV: 'test', WORKBENCH_STORAGE: 'postgres-rehearsal',
          WORKBENCH_PG_SCHEMA: schema, WORKBENCH_HOST: '127.0.0.1', WORKBENCH_PORT: '56548',
          WORKBENCH_TRUST_PROXY: 'false', WORKBENCH_TEAM_KNOWLEDGE_PATH: 'must-not-open-this' },
      })
      let ready = false
      service.stdout!.setEncoding('utf8').on('data', chunk => {
        if (String(chunk).includes('PostgreSQL 本机演练已启动')) ready = true
      })
      for (let i = 0; !ready && i < 150 && service.exitCode === null; ++i) await delay(100)
      assert.ok(ready, 'isolated server must start before sending synthetic cookies')
      const request = (path: string, token = teacher.token, method = 'GET') =>
        fetch('http://127.0.0.1:56548/api/' + path, {
          method, redirect: 'error', signal: AbortSignal.timeout(7500),
          headers: { cookie: accountCookie + '=' + token },
        })
      assert.equal((await request('health')).status, 200)
      const models = await (await request('workbench/models')).json()
      assert.equal(models.defaultModelId, 'local-rules')
      assert.equal(models.webSearchAvailable, false)
      const events = 'runs/' + first.runId + '/events'
      assert.equal((await request(events, other.token)).status, 404)
      const stream = async (path: string) => {
        const response = await request(path)
        assert.equal(response.status, 200)
        assert.match(response.headers.get('content-type')!, /event-stream/)
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
        let buffer = ''
        return {
          cancel: () => reader.cancel(),
          async next() {
            while (!buffer.includes('\n\n')) {
              const { done, value } = await reader.read()
              if (done) return ''
              buffer += value
            }
            const at = buffer.indexOf('\n\n')
            const frame = buffer.slice(0, at)
            buffer = buffer.slice(at + 2)
            return frame
          },
        }
      }
      const live = await stream(events)
      assert.match(await live.next(), /id: 0\nevent: snapshot/)
      const progress = runProgress(wb, owner, first)
      progress.phase('retrieving')
      progress.phase('retrieving')
      progress.append('合成进度')
      const inProgress = await live.next()
      assert.match(inProgress, /id: 0\nevent: snapshot/)
      assert.match(inProgress, /retrieving/)
      assert.match(inProgress, /合成进度/)
      progress.phase('composing')
      progress.append('新'.repeat(7995) + '🙂')
      progress.append('超过限制')
      await progress.finish()
      const snapshot = await live.next()
      assert.match(snapshot, /composing/)
      assert.doesNotMatch(snapshot, /超过限制|\ufffd/u)
      const saved = await wb.ownedRun(owner, first.runId)
      assert.equal(saved.thinking?.length, 7999)
      assert.equal(saved.thinkingSequence, 7999)
      assert.equal(saved.trace?.length, 2)
      assert.equal((await wb.history(owner, conversation.id)).items[0]?.latestRun?.thinking, saved.thinking)
      await assert.rejects(wb.saveProgress(randomUUID(), first.runId, 0, [], 'unauthorized'))
      await wb.append(owner, first.runId, 0, '第一段')
      assert.match(await live.next(), /id: 1\nevent: delta[\s\S]+第一段/)
      await live.cancel()
      await wb.append(owner, first.runId, 1, '第二段')
      const resumed = await stream(events)
      assert.match(await resumed.next(), /id: 2\nevent: snapshot[\s\S]+第一段第二段/)
      await assert.rejects(wb.saveProgress(owner, first.runId, 0, [], 'wrong sequence'))
      await wb.failPendingRun(owner, first.runId, 2)
      await assert.rejects(wb.saveProgress(owner, first.runId, 2, [], 'finished'))
      assert.match(await resumed.next(), /id: 3\nevent: failed/)
      assert.equal(await resumed.next(), '')
      const retry = 'runs/' + first.runId + '/retry'
      assert.equal((await request(retry, other.token, 'POST')).status, 404)
      const repeated = await request(retry, teacher.token, 'POST')
      assert.equal(repeated.status, 202)
      const submission = await repeated.json()
      assert.equal(submission.messageId, first.messageId)
      assert.deepEqual(await (await request(retry, teacher.token, 'POST')).json(), submission)
      const retryStream = await stream('runs/' + submission.runId + '/events')
      let terminal = await retryStream.next()
      while (!terminal.includes('"status":"completed"') && !terminal.includes('"status":"failed"') && terminal) {
        terminal = await retryStream.next()
      }
      assert.match(terminal, /"status":"completed"/)
      const second = await wb.submit(owner, conversation.id, randomUUID(), '退出测试')
      const active = await stream('runs/' + second.runId + '/events')
      assert.match(await active.next(), /event: snapshot/)
      assert.equal((await request('auth/logout', teacher.token, 'POST')).status, 200)
      assert.equal(await active.next(), '')
      assert.equal((await request(events)).status, 401)
    } finally {
      if (service && service.exitCode === null && service.signalCode === null) {
        const stopped = once(service, 'exit')
        service.kill()
        await stopped
      }
      await store?.close()
      if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
      await client.end()
      await fixture.close()
      db.close()
    }
  })
