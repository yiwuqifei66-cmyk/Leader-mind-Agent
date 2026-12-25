import { fixtureModel, pass } from './structured-fixture.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { ModelClient } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { loadWorkbenchModels } from '../src/model-config.js'

function modelConfigFixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'leader-model-config-'))
  const configFile = join(directory, 'model.env')
  const warnings: string[] = []
  const env: NodeJS.ProcessEnv = {}
  t.after(() => {
    rmSync(configFile, { force: true })
    rmdirSync(directory)
  })
  return {
    directory,
    configFile,
    warnings,
    env,
    loadCatalog: (override: NodeJS.ProcessEnv = env) => loadWorkbenchModels({
      configFile, env: override, warn: (message) => warnings.push(message),
    }),
    load: (override: NodeJS.ProcessEnv = env) => loadWorkbenchModels({
      configFile, env: override, warn: (message) => warnings.push(message),
    }).resolve().client,
  }
}

test('a missing or blank local model file keeps the default without a warning', (t) => {
  const fixture = modelConfigFixture(t)
  assert.equal(fixture.load(), undefined)
  writeFileSync(fixture.configFile, '')
  assert.equal(fixture.load(), undefined)
  writeFileSync(fixture.configFile, '# Optional model settings\r\n  \r\n', 'utf8')
  assert.equal(fixture.load(), undefined)
  assert.deepEqual(fixture.warnings, [])
})

async function runWorkbench(model: ModelClient | undefined) {
  const db = openDatabase(':memory:')
  const app = createApp({ db, model, chunkDelay: 0 })
  try {
    const sample = new URL('../fixtures/knowledge/consultation-review.v1.md', import.meta.url)
    new KnowledgeStore(db).importMarkdown(readFileSync(sample, 'utf8'))
    const session = await app.inject({ method: 'POST', url: '/api/workbench/session' })
    const cookie = String(session.headers['set-cookie']).split(';')[0]
    assert.ok(cookie)
    const id = randomUUID()
    const headers = { cookie }
    await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id } })
    const sent = await app.inject({
      method: 'POST', url: `/api/conversations/${id}/messages`, headers,
      payload: { requestId: randomUUID(), question: '试听交接时要记录什么？' },
    })
    assert.equal(sent.statusCode, 202)
    const { runId } = sent.json<Submission>()
    const events = await app.inject({ url: `/api/runs/${runId}/events`, headers })
    const result = await app.inject({ url: `/api/runs/${runId}`, headers })
    return { run: result.json<Run>(), events: events.body }
  } finally {
    await app.close()
    db.close()
  }
}

async function askWorkbench(model: ModelClient | undefined) {
  const { run, events } = await runWorkbench(model)
  assert.match(events, /event: (?:snapshot|final)/u)
  assert.equal(run.status, 'completed')
  if (!model) {
    assert.equal(run.answer?.kind, 'needs_verification')
    assert.deepEqual(run.answer.citations, [])
    return events
  }
  assert.equal(run.answer?.kind, 'answered')
  const citation = run.answer?.citations[0]
  assert.equal(citation?.documentId, 'consultation-review')
  assert.equal(citation?.version, '1')
  assert.equal(citation?.passageId, 'p2')
  return events
}

test('file errors warn without secrets and keep the workbench usable', async (t) => {
  const fixture = modelConfigFixture(t)
  const secret = 'synthetic-file-secret'
  writeFileSync(fixture.configFile, `WORKBENCH_MODEL_API_KEY=${secret}\n`, 'utf8')
  assert.equal(fixture.load(), undefined)
  assert.match(fixture.warnings.at(-1) ?? '', /缺少 WORKBENCH_MODEL_URL、WORKBENCH_MODEL_ID/u)

  writeFileSync(fixture.configFile, [
    `WORKBENCH_MODEL_URL=https://user:${secret}@example.test/v1/chat/completions`,
    'WORKBENCH_MODEL_ID=fixture',
    `WORKBENCH_MODEL_API_KEY=${secret}`,
  ].join('\n'), 'utf8')
  const model = fixture.load()
  assert.equal(model, undefined)
  assert.match(fixture.warnings.at(-1) ?? '', /配置无效.*本地规则/u)
  assert.ok(!(await askWorkbench(model)).includes(secret))

  writeFileSync(fixture.configFile, Buffer.from([0xff]))
  assert.equal(fixture.load(), undefined)
  assert.match(fixture.warnings.at(-1) ?? '', /UTF-8/u)

  const unreadable = loadWorkbenchModels({
    configFile: fixture.directory, env: {}, warn: (message) => fixture.warnings.push(message),
  }).resolve().client
  assert.equal(unreadable, undefined)
  assert.match(fixture.warnings.at(-1) ?? '', /无法读取/u)
  assert.ok(fixture.warnings.every((message) => !message.includes(secret)))
})

test('file settings take effect at startup and PowerShell settings override them as a group', async (t) => {
  const fixture = modelConfigFixture(t)
  const calls: Array<{ path?: string; model: string; authorization?: string; fields: string[] }> = []
  const expectedCalls = (path: string, model: string, authorization?: string) =>
    [['tasks'], ['clarification', 'claims'], ['pass', 'issues']].map((fields) => ({ path, model, authorization, fields }))
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const { strict, schema } = body.response_format.json_schema
    const fields = Object.keys(schema.properties)
    calls.push({ path: request.url, model: body.model, authorization: request.headers.authorization, fields })
    const input = JSON.parse(body.messages[1].content)
    let output: unknown
    if (strict && schema.additionalProperties === false && fields.every((field) => schema.required.includes(field))) {
      output = await fixtureModel('reference', undefined, facts => facts.find(hit => hit.passageId === 'p2'))
        .generate({ input: JSON.stringify(input), instructions: '', schema }, new AbortController().signal)
    }
    const isEmptyFinal = request.url === '/empty/chat/completions' && 'claims' in schema.properties
    const content = isEmptyFinal ? '' : JSON.stringify(output)
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: {
        content,
      } }],
    }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const endpoint = `http://127.0.0.1:${address.port}`
  const fileKey = 'synthetic-file-key'
  writeFileSync(fixture.configFile, '\uFEFF' + [
    `WORKBENCH_MODEL_URL=${endpoint}/file/chat/completions`,
    'WORKBENCH_MODEL_ID=file-model',
    `WORKBENCH_MODEL_API_KEY=${fileKey}`,
    'WORKBENCH_EXTRA_SETTING=synthetic',
  ].join('\r\n'), 'utf8')

  const fileModel = fixture.load()
  assert.ok(fileModel)
  assert.deepEqual(fixture.env, {})
  assert.ok(!(await askWorkbench(fileModel)).includes(fileKey))
  const fileCalls = expectedCalls('/file/chat/completions', 'file-model', `Bearer ${fileKey}`)
  assert.deepEqual(calls, fileCalls)
  assert.throws(() => fixture.load({ WORKBENCH_MODEL_ID: 'partial-shell-model' }), /WORKBENCH_MODEL_URL/u)
  const shellModel = fixture.load({
    WORKBENCH_MODEL_URL: `${endpoint}/shell/chat/completions`,
    WORKBENCH_MODEL_ID: 'shell-model',
  })
  assert.ok(shellModel)
  await askWorkbench(shellModel)
  const shellCalls = expectedCalls('/shell/chat/completions', 'shell-model')
  assert.deepEqual(calls, [...fileCalls, ...shellCalls])

  writeFileSync(fixture.configFile, [
    `WORKBENCH_MODEL_URL=${endpoint}/updated/chat/completions`,
    'WORKBENCH_MODEL_ID=updated-model',
  ].join('\n'), 'utf8')
  const restartedModel = fixture.load()
  assert.ok(restartedModel)
  await askWorkbench(fileModel)
  await askWorkbench(restartedModel)
  assert.deepEqual(calls, [...fileCalls, ...shellCalls, ...fileCalls, ...expectedCalls('/updated/chat/completions', 'updated-model')])
  assert.deepEqual(fixture.warnings, [])

  await t.test('an empty HTTP compose response fails before streaming text', async () => {
    const model = fixture.load({
      WORKBENCH_MODEL_URL: `${endpoint}/empty/chat/completions`,
      WORKBENCH_MODEL_ID: 'empty-model',
    })
    assert.ok(model)
    const { run, events } = await runWorkbench(model)
    assert.equal(run.status, 'failed')
    assert.deepEqual(run.error, { code: 'INVALID_AGENT_RESULT', message: '回复格式暂时无法校验，请重试。' })
    assert.doesNotMatch(events, /event: (?:delta|final)/u)
    assert.deepEqual(calls.slice(-2), expectedCalls('/empty/chat/completions', 'empty-model').slice(0, 2))
  })
})

test('one DeepSeek key enables both models and a blank key keeps local rules', (t) => {
  const fixture = modelConfigFixture(t)
  writeFileSync(fixture.configFile, 'WORKBENCH_MODEL_PROVIDER=deepseek\nWORKBENCH_MODEL_API_KEY=\n', 'utf8')
  assert.equal(fixture.loadCatalog().defaultModelId, 'local-rules')
  assert.match(fixture.warnings.at(-1) ?? '', /WORKBENCH_MODEL_API_KEY/u)

  writeFileSync(fixture.configFile, 'WORKBENCH_MODEL_PROVIDER=deepseek\nWORKBENCH_MODEL_API_KEY=synthetic-key\n', 'utf8')
  const catalog = fixture.loadCatalog()
  assert.equal(catalog.defaultModelId, 'deepseek-flash')
  assert.deepEqual(catalog.describe().models.map(({ id }) => id), ['deepseek-flash', 'deepseek-v4-pro', 'local-rules'])
  assert.ok(catalog.resolve('deepseek-v4-pro').client)
  assert.throws(() => fixture.loadCatalog({ WORKBENCH_MODEL_PROVIDER: 'deepseek' }), /WORKBENCH_MODEL_API_KEY/u)
})

test('custom /responses relay endpoint embeds schema in instructions and shows modelId as label', async (t) => {
  const fixture = modelConfigFixture(t)
  let capturedInstructions = ''
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    capturedInstructions = body.instructions
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '```json\n{"ok":true}\n```' }] }],
    }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const catalog = fixture.loadCatalog({
    WORKBENCH_MODEL_URL: `http://127.0.0.1:${address.port}/v1/responses`,
    WORKBENCH_MODEL_ID: 'deepseek-v4.1-flash-1214',
  })
  assert.equal(catalog.describe().models[0]?.label, 'deepseek-v4.1-flash-1214')
  assert.equal(catalog.describe().models[0]?.supportsImage, true)
  const client = catalog.resolve().client
  assert.ok(client)
  const res = await client.generate({
    instructions: 'Return JSON',
    input: 'ping',
    schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
  }, new AbortController().signal)
  assert.deepEqual(res, { ok: true })
  assert.match(capturedInstructions, /JSON Schema/u)
})
