import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { isValidWebSource, validateResult } from '../src/contracts.js'
import { createDeepSeekWebSearchProvider, loadWorkbenchWebSearch, normalizeWebSearchHits,
  sanitizeWebUrl, withWebSearchCache } from '../src/web-search.js'

const hit = { title: '公开资料', url: 'https://www.example.com/news', snippet: '公开摘要' }
const results = JSON.stringify({ results: [hit] })
const signal = new AbortController().signal
const query = '市场 常见做法'
const key = randomUUID()
const expected = [{ ...hit, siteName: 'example.com' }]

test('only public HTTP(S) domain links survive URL parsing, deduplication and clipping', () => {
  for (const host of ['localhost', 'a.localhost.', 'intranet', 'test.local', 'a.internal', '127.0.0.1',
    '127.1', '0x7f000001', '2130706433', '10.1.2.3', '192.168.1.1', '169.254.10.1', '172.16.1.1', '172.31.0.1',
    '0.0.0.0', '[::]', '[::1]', '[fe80::1]', '[fc00::1]', '[fd12::1]', '[::ffff:127.0.0.1]',
    'a..com', '-bad.com', 'bad_.com', 'user:pass@example.com']) {
    assert.equal(sanitizeWebUrl('http://' + host), undefined, host)
  }
  for (const raw of ['file:///test', 'javascript:alert(1)', 'data:text/html,hi', '//example.com',
    'ftp://example.com', hit.url + 'a'.repeat(2048)]) assert.equal(sanitizeWebUrl(raw), undefined)
  assert.equal(sanitizeWebUrl('http://Example.com:80'), 'http://example.com/')
  const long = '文'.repeat(500)
  const normalized = normalizeWebSearchHits([null, { ...hit, title: ' ' }, { ...hit, url: 'file:///a' }, hit,
    { ...hit, url: 'https://WWW.EXAMPLE.com:443/news#top' },
    ...Array.from({ length: 7 }, (_, i) => ({ url: hit.url + i, title: long, siteName: long, snippet: long }))])
  assert.equal(normalized.length, 5)
  assert.deepEqual(normalized[0], expected[0])
  assert.equal(normalized[1]?.title.length, 160)
  assert.equal(normalized[1]?.siteName?.length, 40)
  assert.equal(normalized[1]?.snippet?.length, 300)
  assert.deepEqual(normalizeWebSearchHits(normalized, 1), expected)
})

test('conversation accepts only bounded valid web sources and still rejects internal references', () => {
  const source = { id: 'web-1', ...hit }
  const answer = { kind: 'conversation' as const, title: '一般问答', referenceIds: [], steps: ['正文'], webSources: [source] }
  validateResult(answer)
  for (const change of [{ title: '' }, { id: 'web-6' }, { url: 'http://localhost/' }, { snippet: 'x'.repeat(301) }]) {
    assert.equal(isValidWebSource({ ...source, ...change }), false)
    assert.throws(() => validateResult({ ...answer, webSources: [{ ...source, ...change }] }))
  }
  assert.throws(() => validateResult({ ...answer, webSources: Array(6).fill(source) }))
  assert.throws(() => validateResult({ ...answer, referenceIds: ['internal'] }))
  assert.throws(() => validateResult({ ...answer, followUp: '补问' }))
  assert.throws(() => validateResult({ ...answer, clarifications: [{ id: 'x', label: 'x', fill: 'x' }] }))
})

test('DeepSeek SSE requires an actual search and cancels the open stream at response.completed', async () => {
  let cancelled = false
  const provider = createDeepSeekWebSearchProvider(key, async (url, init) => {
    assert.equal(url, 'https://api.deepseek.com/responses')
    const { instructions, ...body } = JSON.parse(String(init?.body))
    assert.match(instructions, /web_search.*JSON/u)
    assert.deepEqual(body, {
      model: 'deepseek-v4-pro', input: query, reasoning: { effort: 'none' }, tools: [{ type: 'web_search' }],
      max_tool_calls: 1, stream: true, max_output_tokens: 900,
    })
    const frames = [
      'event: response.web_search_call.completed\r\ndata: {}',
      'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: results }),
      'data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed' } }),
      'data: invalid',
    ].join('\r\n\r\n')
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of new TextEncoder().encode(frames)) controller.enqueue(Uint8Array.of(byte))
      },
      cancel() { cancelled = true },
    })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  })
  assert.deepEqual(await provider.search(query, signal), expected)
  assert.ok(cancelled)
})

test('DeepSeek verifies usage for JSON and SSE, handles fenced output and drops malformed or unverified results', async () => {
  for (const stream of [true, false]) {
    for (const count of [0, 1, undefined]) {
      const response = {
        status: 'completed', usage: { server_tool_use: { tool_search: count } },
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '\x60\x60\x60json\n' + results + '\n\x60\x60\x60' }] }],
      }
      const provider = createDeepSeekWebSearchProvider(key, async () => stream
        ? new Response('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n',
          { headers: { 'content-type': 'text/event-stream' } })
        : Response.json(response))
      assert.deepEqual(await provider.search(query, signal), count ? expected : [])
    }
  }
  const invalid = createDeepSeekWebSearchProvider(key, async () =>
    Response.json({ usage: { server_tool_use: { tool_search: 1 } }, output_text: 'invalid' }))
  assert.deepEqual(await invalid.search(query, signal), [])
  const failed = createDeepSeekWebSearchProvider(key, async () => new Response(null, { status: 503 }))
  await assert.rejects(failed.search(query, signal))
})

test('DeepSeek ignores pre-search preamble messages in both SSE and JSON responses', async () => {
  const response = {
    status: 'completed',
    usage: { server_tool_use: { tool_search: 1 } },
    output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '我来为你联网检索一下。' }] },
      { type: 'web_search_call', status: 'completed' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '结果如下：\n' + results }] },
    ],
  }
  const jsonProvider = createDeepSeekWebSearchProvider(key, async () => Response.json(response))
  assert.deepEqual(await jsonProvider.search(query, signal), expected)
  const sseBody = [
    'data: ' + JSON.stringify({ type: 'response.output_item.added', item: { type: 'message' } }),
    'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: '我来搜索一下' }),
    'data: ' + JSON.stringify({ type: 'response.web_search_call.completed' }),
    'data: ' + JSON.stringify({ type: 'response.output_item.added', item: { type: 'message' } }),
    'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: results }),
    'data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed' } }),
  ].join('\n\n')
  const sseProvider = createDeepSeekWebSearchProvider(key, async () =>
    new Response(sseBody, { headers: { 'content-type': 'text/event-stream' } }))
  assert.deepEqual(await sseProvider.search(query, signal), expected)
})

test('single-flight shares one provider deadline while each caller can independently abort', async () => {
  const deferred = Promise.withResolvers<typeof expected>()
  let calls = 0
  let shared: AbortSignal | undefined
  const cached = withWebSearchCache({ name: 'mock', async search(_query, signal) {
    calls++
    shared = signal
    return deferred.promise
  } })
  const caller = new AbortController()
  const first = cached.search('  TEST   query ', caller.signal)
  const second = cached.search('test query', signal)
  caller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal(shared?.aborted, false)
  deferred.resolve(expected)
  assert.deepEqual(await second, expected)
  assert.equal(calls, 1)
})

test('cache expires at 15 minutes, refreshes LRU position and stores neither empty results nor errors', async (t) => {
  let now = 100
  t.mock.method(Date, 'now', () => now)
  let calls = 0
  const cached = withWebSearchCache({ name: 'mock', async search() {
    calls++
    if (calls === 1) throw new Error()
    return calls === 2 ? [] : expected
  } }, { maxEntries: 2 })
  await assert.rejects(cached.search(query, signal))
  assert.deepEqual(await cached.search(query, signal), [])
  assert.deepEqual(await cached.search(query, signal), expected)
  now += 899_999
  await cached.search(query, signal)
  assert.equal(calls, 3)
  now++
  await cached.search(query, signal)
  assert.equal(calls, 4)
  for (const words of ['second', query, 'third', query, 'second']) await cached.search(words, signal)
  assert.equal(calls, 7)
})

test('12 second provider deadline clears pending requests even for an unresponsive provider', async (t) => {
  const timeout = new AbortController()
  const deadline = t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  let calls = 0
  const cached = withWebSearchCache({ name: 'mock', async search() {
    if (++calls === 1) return new Promise<never>(() => {})
    return expected
  } })
  const pending = cached.search(query, signal)
  assert.deepEqual(deadline.mock.calls[0]?.arguments, [12_000])
  timeout.abort(new DOMException('timeout', 'TimeoutError'))
  await assert.rejects(pending, { name: 'TimeoutError' })
  deadline.mock.restore()
  assert.deepEqual(await cached.search(query, signal), expected)
})

test('config detects DeepSeek, supports opt-out and never logs credentials or mixes model settings', () => {
  const warnings: string[] = []
  const configFile = new URL('./nonexistent-web-search.env', import.meta.url)
  const load = (env: NodeJS.ProcessEnv) => loadWorkbenchWebSearch({ env, configFile, warn: (warning) => warnings.push(warning) })
  const env = { WORKBENCH_MODEL_PROVIDER: 'deepseek', WORKBENCH_MODEL_API_KEY: key }
  assert.equal(load(env)?.name, 'deepseek')
  assert.equal(load({ ...env, WORKBENCH_WEB_SEARCH_PROVIDER: 'deepseek' })?.name, 'deepseek')
  for (const value of ['false', '0']) assert.equal(load({ ...env, WORKBENCH_WEB_SEARCH_ENABLED: value }), undefined)
  assert.equal(load({}), undefined)
  assert.equal(load({ ...env, WORKBENCH_MODEL_PROVIDER: 'custom' }), undefined)
  assert.equal(load({
    WORKBENCH_MODEL_URL: 'https://api.openai.com/v1/chat/completions',
    WORKBENCH_MODEL_ID: 'gpt-4.1',
    WORKBENCH_MODEL_API_KEY: 'sk-openai-dummy',
    WORKBENCH_WEB_SEARCH_PROVIDER: 'deepseek',
    WORKBENCH_WEB_SEARCH_API_KEY: key,
  })?.name, 'deepseek')
  assert.equal(load({ ...env, WORKBENCH_MODEL_API_KEY: 'bad input' }), undefined)
  assert.equal(load({ ...env, WORKBENCH_WEB_SEARCH_PROVIDER: key }), undefined)
  assert.equal(warnings.length, 1)
  assert.ok(!warnings[0]?.includes(key))
})

test('configuration falls back to an isolated file but never merges partial environment credentials', (t) => {
  const configFile = join(tmpdir(), randomUUID() + '.env')
  writeFileSync(configFile, 'WORKBENCH_MODEL_PROVIDER=deepseek\nWORKBENCH_MODEL_API_KEY=' + key, { flag: 'wx' })
  t.after(() => unlinkSync(configFile))
  const load = (env: NodeJS.ProcessEnv) => loadWorkbenchWebSearch({ configFile, env })
  assert.equal(load({})?.name, 'deepseek')
  assert.equal(load({ WORKBENCH_MODEL_PROVIDER: 'deepseek' }), undefined)
  assert.equal(load({ WORKBENCH_MODEL_API_KEY: key }), undefined)
  assert.equal(load({ WORKBENCH_WEB_SEARCH_ENABLED: '0' }), undefined)
  writeFileSync(configFile, '\nWORKBENCH_WEB_SEARCH_ENABLED=false', { flag: 'a' })
  assert.equal(load({}), undefined)
  assert.equal(load({ WORKBENCH_MODEL_PROVIDER: 'deepseek', WORKBENCH_MODEL_API_KEY: key })?.name, 'deepseek')
})
