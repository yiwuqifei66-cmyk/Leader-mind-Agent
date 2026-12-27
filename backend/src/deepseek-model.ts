import { ModelConnectionError, ModelHttpError, trackFirstPacket, ModelOutputError, type ModelClient, type ModelRequest } from './agent/model-client.js'

export const deepSeekModelIds = ['deepseek-flash', 'deepseek-v4-pro'] as const
type DeepSeekModelId = typeof deepSeekModelIds[number]
const endpoint = 'https://api.deepseek.com/responses'

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseJsonPayload(raw: string): unknown {
  const trimmed = raw.trim()
  const unwrapped = trimmed.startsWith('```')
    ? trimmed.replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim()
    : trimmed
  return JSON.parse(unwrapped) as unknown
}

function decodeCompletedOutput(output: unknown[]): unknown {
  const parts: string[] = []
  for (const rawItem of output) {
    const item = object(rawItem)
    if (item?.type !== 'message' || item.role !== 'assistant') continue
    if (item.status !== 'completed' || !Array.isArray(item.content)) throw new Error()
    for (const rawPart of item.content) {
      const part = object(rawPart)
      if (part?.type !== 'output_text' || typeof part.text !== 'string') throw new Error()
      parts.push(part.text)
    }
  }
  return parseJsonPayload(parts.join(''))
}

async function outputJson(response: Response, signal: AbortSignal): Promise<unknown> {
  try {
    const result = object(await response.json())
    if (result?.status !== 'completed' || !Array.isArray(result.output)) throw new Error()
    const output = decodeCompletedOutput(result.output)
    signal.throwIfAborted()
    return output
  } catch {
    signal.throwIfAborted()
    throw new ModelOutputError('DeepSeek 未返回完整有效的结构化内容。')
  }
}

async function outputEvents(response: Response, request: ModelRequest, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const output: string[] = []
  let pending = ''
  let eventType = ''
  let data: string[] = []
  let completedOutput: unknown[] | undefined

  function readLine(line: string): void {
    if (line.startsWith('event:')) eventType = line.slice(6).replace(/^ /, '')
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    if (line) return

    const name = eventType
    const payload = data.join('\n')
    eventType = ''
    data = []
    if (!payload) return
    if (payload === '[DONE]') throw new Error()
    signal.throwIfAborted()
    const event = object(JSON.parse(payload))
    if (!event) throw new Error()
    switch (event.type ?? name) {
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta':
        if (typeof event.delta === 'string' && event.delta) {
          request.onProgress?.()
          request.onThinking?.(event.delta)
        }
        break
      case 'response.output_text.delta':
        if (typeof event.delta !== 'string') throw new Error()
        if (event.delta) request.onProgress?.()
        output.push(event.delta)
        break
      case 'response.completed': {
        const result = object(event.response)
        if (result?.status !== 'completed' || !Array.isArray(result.output)) throw new Error()
        request.onProgress?.()
        completedOutput = result.output
        break
      }
      case 'response.failed':
      case 'response.incomplete':
      case 'error':
        throw new Error()
    }
  }

  const cancel = () => { void reader?.cancel().catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    if (!reader) throw new Error()
    let firstPacket = request.onFirstPacket
    while (!completedOutput) {
      const { value, done } = await reader.read().catch(() => {
        signal.throwIfAborted()
        throw new ModelConnectionError('DeepSeek 响应流中断。')
      })
      signal.throwIfAborted()
      if (value?.length && firstPacket) {
        firstPacket()
        firstPacket = undefined
      }
      pending += decoder.decode(value, { stream: !done })
      const endings = /\r\n|[\r\n]/g
      let start = 0
      for (const ending of pending.matchAll(endings)) {
        if (!done && ending[0] === '\r' && ending.index === pending.length - 1) break
        readLine(pending.slice(start, ending.index))
        start = ending.index + ending[0].length
        if (completedOutput) break
      }
      pending = pending.slice(start)
      if (done) {
        if (!completedOutput && pending) readLine(pending)
        if (!completedOutput) readLine('')
        break
      }
    }
    signal.throwIfAborted()
    if (!completedOutput) throw new Error()
    return output.length ? parseJsonPayload(output.join('')) : decodeCompletedOutput(completedOutput)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ModelConnectionError) throw error
    throw new ModelOutputError('DeepSeek 未返回完整有效的结构化内容。')
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader?.releaseLock()
  }
}

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

function responsesEndpointUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('WORKBENCH_MODEL_URL 必须填写完整的模型接口地址。')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackHosts.has(url.hostname))) {
    throw new Error('WORKBENCH_MODEL_URL 必须使用 HTTPS，或使用本机回环 HTTP 地址。')
  }
  if (url.username || url.password || url.hash || !url.pathname.endsWith('/responses')) {
    throw new Error('WORKBENCH_MODEL_URL 必须指向 /chat/completions 或 /responses，凭据请通过 WORKBENCH_MODEL_API_KEY 提供。')
  }
  return url.toString()
}

export function createResponsesModel(
  { url, modelId, apiKey, supportsImage = true, embedSchemaInInstructions = true }: {
    url: string; modelId: string; apiKey?: string; supportsImage?: boolean; embedSchemaInInstructions?: boolean
  },
  fetchImpl: typeof fetch = fetch,
): ModelClient {
  const targetUrl = responsesEndpointUrl(url.trim())
  const model = modelId.trim()
  const key = apiKey?.trim()
  const host = new URL(targetUrl).hostname
  if (!model) throw new Error('启用模型时必须设置 WORKBENCH_MODEL_ID。')
  if (!key && !loopbackHosts.has(host)) throw new Error('访问远程模型时必须设置 WORKBENCH_MODEL_API_KEY。')
  if (key && !/^[\x21-\x7e]+$/.test(key)) throw new Error('请填写有效的 WORKBENCH_MODEL_API_KEY。')

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
  }
  if (key) headers.authorization = `Bearer ${key}`

  return {
    ...(supportsImage ? { supportsImage: true as const } : {}),
    async generate(request, signal) {
      signal.throwIfAborted()
      if (request.image && !supportsImage) throw new Error('当前模型无法识别图片。')
      const input = request.image ? [{ role: 'user', content: [
        { type: 'input_text', text: request.input },
        { type: 'input_image', image_url: `data:${request.image.mediaType};base64,${Buffer.from(request.image.bytes).toString('base64')}` },
      ] }] : request.input
      const instructions = embedSchemaInInstructions
        ? `${request.instructions}\n\n严格按以下 JSON Schema 返回唯一纯 JSON 对象（不要输出额外解释或 Markdown 代码块）：${JSON.stringify(request.schema)}`
        : request.instructions
      let response: Response
      try {
        response = await fetchImpl(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            instructions,
            input,
            reasoning: { effort: request.reasoningEffort ?? 'medium' },
            stream: true,
            text: { format: { type: 'json_schema', name: request.image ? 'attachment_observations' : 'workbench_answer', schema: request.schema } },
          }),
          signal,
          redirect: 'error',
          credentials: 'omit',
        })
      } catch {
        signal.throwIfAborted()
        throw new ModelConnectionError('无法连接模型服务。')
      }
      request.onResponse?.(response.status)
      if (!response.ok || response.redirected) {
        await response.body?.cancel().catch(() => undefined)
        signal.throwIfAborted()
        if (!response.ok) throw new ModelHttpError(response.status)
        throw new Error(`模型服务请求失败（HTTP ${response.status}）。`)
      }
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
      return contentType.includes('application/json') && !contentType.includes('text/event-stream')
        ? outputJson(trackFirstPacket(response, request), signal).then(value => {
          request.onProgress?.()
          return value
        }) : outputEvents(response, request, signal)
    },
  }
}

export function createDeepSeekModel(model: DeepSeekModelId, apiKey: string, fetchImpl: typeof fetch = fetch): ModelClient {
  return createResponsesModel({
    url: endpoint,
    modelId: model,
    apiKey,
    supportsImage: model === 'deepseek-flash',
    embedSchemaInInstructions: false,
  }, fetchImpl)
}
