export type ModelRequest = {
  instructions: string
  input: string
  schema: Record<string, unknown>
  reasoningEffort?: 'none' | 'low' | 'medium'
  onResponse?: (status: number) => void
  onProgress?: () => void
  onFirstPacket?: () => void
  onThinking?: (delta: string) => void
  image?: { mediaType: string; bytes: Uint8Array }
}

export interface ModelClient {
  readonly supportsImage?: true
  generate(request: ModelRequest, signal: AbortSignal): Promise<unknown>
}

export class ModelConnectionError extends Error {}
export class ModelOutputError extends Error {}
export class ModelHttpError extends Error {
  readonly status: number
  constructor(status: number, message = `模型服务请求失败（HTTP ${status}）。`) {
    super(message)
    this.name = 'ModelHttpError'
    this.status = status
  }
}

type ChatCompletionsConfig = {
  url: string
  modelId: string
  apiKey?: string
}

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

function endpointUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('WORKBENCH_MODEL_URL 必须填写完整的 Chat Completions 地址。')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackHosts.has(url.hostname))) {
    throw new Error('WORKBENCH_MODEL_URL 必须使用 HTTPS，或使用本机回环 HTTP 地址。')
  }
  if (url.username || url.password || url.hash || !url.pathname.endsWith('/chat/completions')) {
    throw new Error('WORKBENCH_MODEL_URL 必须指向 /chat/completions，凭据请通过 WORKBENCH_MODEL_API_KEY 提供。')
  }
  return url
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function trackFirstPacket(response: Response, request: ModelRequest) {
  if (!request.onFirstPacket || !response.body) return response
  let notify: (() => void) | undefined = request.onFirstPacket
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.length && notify) {
        notify()
        notify = undefined
      }
      controller.enqueue(chunk)
    },
  }))
  return new Response(body)
}

async function decodeAnswer(response: Response, signal: AbortSignal): Promise<unknown> {
  try {
    const payload = object(await response.json())
    const choice = Array.isArray(payload?.choices) ? object(payload.choices[0]) : undefined
    const message = object(choice?.message)
    const reason = choice?.finish_reason
    if (!message || message.refusal || (reason !== undefined && reason !== 'stop')
      || typeof message.content !== 'string' || !message.content.trim()) {
      throw new Error()
    }
    const output: unknown = JSON.parse(message.content)
    signal.throwIfAborted()
    return output
  } catch {
    signal.throwIfAborted()
    throw new ModelOutputError('模型未返回完整有效的结构化内容。')
  }
}

export function createChatCompletionsModel(
  { url, modelId, apiKey }: ChatCompletionsConfig,
  fetchImpl: typeof fetch = fetch,
): ModelClient {
  const endpoint = endpointUrl(url.trim())
  const model = modelId.trim()
  const key = apiKey?.trim()
  if (!model) throw new Error('启用模型时必须设置 WORKBENCH_MODEL_ID。')
  if (!key && !loopbackHosts.has(endpoint.hostname)) {
    throw new Error('访问远程模型时必须设置 WORKBENCH_MODEL_API_KEY。')
  }
  if (key && !/^[\x21-\x7e]+$/.test(key)) {
    throw new Error('WORKBENCH_MODEL_API_KEY 格式不正确。')
  }
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  }
  if (key) headers.authorization = `Bearer ${key}`

  return {
    async generate(request, signal) {
      signal.throwIfAborted()
      let response: Response
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          signal,
          redirect: 'error',
          credentials: 'omit',
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: request.instructions },
              { role: 'user', content: request.input },
            ],
            stream: false,
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'workbench_answer', strict: true, schema: request.schema },
            },
          }),
        })
      } catch {
        signal.throwIfAborted()
        throw new ModelConnectionError('无法连接模型服务。')
      }
      if (!response.ok || response.redirected) {
        await response.body?.cancel().catch(() => undefined)
        signal.throwIfAborted()
        if (!response.ok) throw new ModelHttpError(response.status)
        throw new Error(`模型服务请求失败（HTTP ${response.status}）。`)
      }
      return decodeAnswer(trackFirstPacket(response, request), signal)
    },
  }
}

export function createConfiguredModel(env: NodeJS.ProcessEnv = process.env): ModelClient | undefined {
  const url = env.WORKBENCH_MODEL_URL?.trim()
  const modelId = env.WORKBENCH_MODEL_ID?.trim()
  const apiKey = env.WORKBENCH_MODEL_API_KEY?.trim()
  if (!url && !modelId && !apiKey) return undefined
  if (!url || !modelId) {
    throw new Error('启用模型时需同时设置 WORKBENCH_MODEL_URL 和 WORKBENCH_MODEL_ID。')
  }
  return createChatCompletionsModel({ url, modelId, apiKey })
}
