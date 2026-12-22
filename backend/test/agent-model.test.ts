import assert from 'node:assert/strict'
import test from 'node:test'
import { createChatCompletionsModel, createConfiguredModel, ModelOutputError } from '../src/agent/model-client.js'
import type { ModelRequest } from '../src/agent/model-client.js'
import { createDeepSeekModel } from '../src/deepseek-model.js'

const request: ModelRequest = {
  instructions: 'Return one structured answer.',
  input: 'A synthetic test input.',
  schema: {
    type: 'object',
    properties: { title: { type: 'string' } },
    required: ['title'],
    additionalProperties: false,
  },
}
const remoteUrl = 'https://model.example/v1/chat/completions'
const localUrl = 'http://127.0.0.1:11434/v1/chat/completions'
const modelId = 'example-model'
const apiKey = 'test-token-for-model'
const syntheticResult = { title: 'Example answer' }
const completion = () => Response.json({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(syntheticResult) } }],
})

test('DeepSeek forwards each requested reasoning effort and defaults to medium', async () => {
  const efforts: string[] = []
  const model = createDeepSeekModel('deepseek-flash', apiKey, async (_url, init) => {
    const payload = JSON.parse(String(init?.body))
    efforts.push(payload.reasoning.effort)
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify(syntheticResult) }] }] })
  })
  const signal = new AbortController().signal
  for (const reasoningEffort of [undefined, 'none', 'low', 'medium'] as const) {
    assert.deepEqual(await model.generate({ ...request, reasoningEffort }, signal), syntheticResult)
  }
  assert.deepEqual(efforts, ['medium', 'none', 'low', 'medium'])
})

test('model transport only activates with an explicit usable configuration', () => {
  assert.equal(createConfiguredModel({}), undefined)
  assert.equal(createConfiguredModel({ WORKBENCH_MODEL_URL: '   ' }), undefined)
  assert.ok(createConfiguredModel({ WORKBENCH_MODEL_URL: localUrl, WORKBENCH_MODEL_ID: modelId }))
  assert.ok(createConfiguredModel({
    WORKBENCH_MODEL_URL: 'http://[::1]:11434/v1/chat/completions',
    WORKBENCH_MODEL_ID: modelId,
  }))
  assert.ok(createConfiguredModel({
    WORKBENCH_MODEL_URL: remoteUrl,
    WORKBENCH_MODEL_ID: modelId,
    WORKBENCH_MODEL_API_KEY: apiKey,
  }))
  assert.throws(() => createConfiguredModel({ WORKBENCH_MODEL_API_KEY: apiKey }), /WORKBENCH_MODEL_URL/)
  assert.throws(() => createConfiguredModel({
    WORKBENCH_MODEL_URL: remoteUrl,
    WORKBENCH_MODEL_ID: modelId,
  }), /WORKBENCH_MODEL_API_KEY/)
})

test('model configuration rejects unsafe endpoints and credentials without echoing values', () => {
  assert.throws(() => createChatCompletionsModel({
    url: 'http://localhost.example/v1/chat/completions', modelId, apiKey,
  }), /HTTPS/)
  assert.throws(() => createChatCompletionsModel({
    url: 'https://local-user:secret-pass@model.example/v1/chat/completions', modelId, apiKey,
  }), (error: unknown) => error instanceof Error
    && /WORKBENCH_MODEL_URL/.test(error.message) && !/secret-pass/.test(error.message))
  assert.throws(() => createChatCompletionsModel({
    url: 'https://model.example/v1', modelId, apiKey,
  }), /\/chat\/completions/)
  assert.throws(() => createChatCompletionsModel({
    url: remoteUrl, modelId, apiKey: 'token\r\nHeader: value',
  }), /WORKBENCH_MODEL_API_KEY/)
})

test('adapter posts a strict schema, propagates cancellation, and decodes model JSON', async () => {
  const controller = new AbortController()
  let sent: { url: string; init?: RequestInit } | undefined
  const model = createChatCompletionsModel({ url: remoteUrl, modelId, apiKey }, async (input, init) => {
    sent = { url: String(input), init }
    return completion()
  })

  assert.deepEqual(await model.generate(request, controller.signal), syntheticResult)
  assert.equal(sent?.url, remoteUrl)
  assert.equal(sent?.init?.method, 'POST')
  assert.equal(sent?.init?.signal, controller.signal)
  assert.equal(sent?.init?.redirect, 'error')
  assert.equal(sent?.init?.credentials, 'omit')
  const headers = new Headers(sent?.init?.headers)
  assert.equal(headers.get('authorization'), `Bearer ${apiKey}`)
  assert.equal(headers.get('content-type'), 'application/json')
  assert.deepEqual(JSON.parse(String(sent?.init?.body)), {
    model: modelId,
    messages: [
      { role: 'system', content: request.instructions },
      { role: 'user', content: request.input },
    ],
    stream: false,
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'workbench_answer', strict: true, schema: request.schema },
    },
  })
})

test('loopback adapter can send a request without model authorization', async () => {
  let headers: Headers | undefined
  const model = createChatCompletionsModel({ url: localUrl, modelId }, async (_input, init) => {
    headers = new Headers(init?.headers)
    return completion()
  })
  assert.deepEqual(await model.generate(request, new AbortController().signal), syntheticResult)
  assert.equal(headers?.has('authorization'), false)
})

test('transport and redirect failures do not disclose provider details', async () => {
  let attempts = 0
  const redirectingModel = createChatCompletionsModel({ url: remoteUrl, modelId, apiKey }, async () => {
    attempts += 1
    return new Response('redirect body with a secret', {
      status: 302,
      headers: { location: 'https://other.example/v1/chat/completions' },
    })
  })
  await assert.rejects(redirectingModel.generate(request, new AbortController().signal), {
    message: '模型服务请求失败（HTTP 302）。',
  })
  assert.equal(attempts, 1)

  const failedModel = createChatCompletionsModel({ url: remoteUrl, modelId, apiKey }, async () => {
    throw new Error(`transport details including ${apiKey} and ${request.input}`)
  })
  await assert.rejects(failedModel.generate(request, new AbortController().signal), {
    message: '无法连接模型服务。',
  })
})

test('adapter rejects incomplete, missing, and malformed model output', async () => {
  const responses = [
    new Response('provider response with a secret'),
    Response.json({ choices: [] }),
    Response.json({ choices: [{ message: { content: '' } }] }),
    Response.json({ choices: [{ message: { content: 'private provider warning' } }] }),
    Response.json({ choices: [{ message: { refusal: 'private refusal', content: '{}' } }] }),
    Response.json({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] }),
  ]

  for (const response of responses) {
    const model = createChatCompletionsModel({ url: localUrl, modelId }, async () => response)
    await assert.rejects(model.generate(request, new AbortController().signal), {
      message: '模型未返回完整有效的结构化内容。',
    })
  }
})

test('already cancelled calls skip fetch and cancellation during fetch preserves its reason', async () => {
  const reason = new Error('Cancelled by the caller')
  const controller = new AbortController()
  let attempts = 0
  const model = createChatCompletionsModel({ url: localUrl, modelId }, () => {
    attempts += 1
    return new Promise<Response>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('fetch aborted')), { once: true })
    })
  })
  const pending = model.generate(request, controller.signal)
  controller.abort(reason)
  await assert.rejects(pending, (error: unknown) => error === reason)
  await assert.rejects(model.generate(request, controller.signal), (error: unknown) => error === reason)
  assert.equal(attempts, 1)
})

function responseEvent(type: string, payload: object = {}) {
  return `event: ${type}\r\ndata: ${JSON.stringify({ type, ...payload })}\r\n\r\n`
}

test('DeepSeek streams reasoning before completion and decodes split UTF-8 and SSE frames', async (t) => {
  const encoder = new TextEncoder()
  const reasoningReceived = Promise.withResolvers<void>()
  const streamReady = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  const response = new Response(new ReadableStream<Uint8Array>({ start: streamReady.resolve }), {
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
  const model = createDeepSeekModel('deepseek-flash', apiKey, async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('accept'), 'text/event-stream, application/json')
    assert.equal(JSON.parse(String(init?.body)).stream, true)
    return response
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const thoughts: string[] = []
  let packets = 0
  const result = model.generate({ ...request, onFirstPacket() { packets++ }, onThinking(delta) {
    thoughts.push(delta)
    reasoningReceived.resolve()
  } }, controller.signal)
  const stream = await streamReady.promise
  function send(frame: string) {
    for (const byte of encoder.encode(frame)) stream.enqueue(Uint8Array.of(byte))
  }
  send(': heartbeat\r\n\r\n' + responseEvent('response.reasoning_text.delta', { delta: '先核对🙂' }))
  await Promise.race([reasoningReceived.promise, result.then(() => assert.fail('Reasoning arrived after completion'))])
  assert.equal(packets, 1)
  assert.deepEqual(thoughts, ['先核对🙂'])
  send(responseEvent('response.reasoning_summary_text.delta', { delta: '再确认' }))
  send(responseEvent('response.output_text.delta', { delta: '{"title":"证据' }))
  send(responseEvent('response.output_text.delta', { delta: '齐全🙂"}' }))
  send(responseEvent('response.completed', { response: { status: 'completed', output: [] } }))
  assert.deepEqual(await result, { title: '证据齐全🙂' })
  assert.equal(packets, 1)
  assert.deepEqual(thoughts, ['先核对🙂', '再确认'])
})

test('DeepSeek rejects incomplete, failed and malformed SSE responses', async () => {
  const output = responseEvent('response.output_text.delta', { delta: JSON.stringify(syntheticResult) })
  for (const body of [output, output + 'data: [DONE]\n\n',
    output + responseEvent('response.failed'), output + responseEvent('response.incomplete'),
    output + responseEvent('error'), output + 'data: {invalid}\n\n',
    output + responseEvent('response.completed', { response: { status: 'incomplete', output: [] } }),
    responseEvent('response.output_text.delta', { delta: '{' })
      + responseEvent('response.completed', { response: { status: 'completed', output: [] } }),
  ]) {
    const model = createDeepSeekModel('deepseek-flash', apiKey, async () => new Response(body))
    await assert.rejects(model.generate(request, new AbortController().signal), ModelOutputError)
  }
})

test('DeepSeek cancels a waiting SSE reader and preserves the abort reason', async () => {
  const reading = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  const body = new ReadableStream<Uint8Array>({ pull: () => reading.resolve(), cancel: () => cancelled.resolve() },
    { highWaterMark: 0 })
  const model = createDeepSeekModel('deepseek-flash', apiKey, async () => new Response(body))
  const controller = new AbortController()
  const result = model.generate(request, controller.signal)
  await reading.promise
  const reason = new Error('stop the model')
  controller.abort(reason)
  await assert.rejects(result, (error) => error === reason)
  await cancelled.promise
  assert.equal(body.locked, false)
})

test('heartbeat and partial streams abort without accepting output or retaining the reader', async () => {
  for (const partial of [false, true]) {
    const controller = new AbortController()
    const events: (number | string)[] = []
    const body = new ReadableStream({
      start(stream) {
        const delta = partial ? responseEvent('response.output_text.delta', { delta: '{}' }) : ''
        stream.enqueue(new TextEncoder().encode(': heartbeat\n\n' + delta))
      },
      cancel() { events.push('cancel') },
    })
    const model = createDeepSeekModel('deepseek-flash', apiKey, async () => new Response(body))
    const result = model.generate({
      ...request,
      onResponse(status) { events.push(status) },
      onFirstPacket() {
        events.push('packet')
        setImmediate(() => controller.abort())
      },
      onProgress() { events.push('content') },
    }, controller.signal)
    await assert.rejects(result, error => error === controller.signal.reason)
    assert.deepEqual(events, [200, 'packet', ...(partial ? ['content'] : []), 'cancel'])
    assert.equal(body.locked, false)
  }
})
