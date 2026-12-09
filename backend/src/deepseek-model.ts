import { ModelOutputError, type ModelClient } from './agent/model-client.js'

export const deepSeekModelIds = ['deepseek-flash', 'deepseek-v4-pro'] as const
type DeepSeekModelId = typeof deepSeekModelIds[number]
const endpoint = 'https://api.deepseek.com/responses'

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

async function outputJson(response: Response, signal: AbortSignal): Promise<unknown> {
  try {
    const result = object(await response.json())
    if (result?.status !== 'completed' || !Array.isArray(result.output)) throw new Error()
    const parts: string[] = []
    for (const rawItem of result.output) {
      const item = object(rawItem)
      if (item?.type !== 'message' || item.role !== 'assistant') continue
      if (item.status !== 'completed' || !Array.isArray(item.content)) throw new Error()
      for (const rawPart of item.content) {
        const part = object(rawPart)
        if (part?.type !== 'output_text' || typeof part.text !== 'string') throw new Error()
        parts.push(part.text)
      }
    }
    const output: unknown = JSON.parse(parts.join(''))
    signal.throwIfAborted()
    return output
  } catch {
    signal.throwIfAborted()
    throw new ModelOutputError('DeepSeek 未返回完整有效的结构化内容。')
  }
}

export function createDeepSeekModel(model: DeepSeekModelId, apiKey: string, fetchImpl: typeof fetch = fetch): ModelClient {
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error('请填写有效的 WORKBENCH_MODEL_API_KEY。')
  return {
    ...(model === 'deepseek-flash' ? { supportsImage: true as const } : {}),
    async generate(request, signal) {
      signal.throwIfAborted()
      if (request.image && model !== 'deepseek-flash') throw new Error('当前模型无法识别图片。')
      const input = request.image ? [{ role: 'user', content: [
        { type: 'input_text', text: request.input },
        { type: 'input_image', image_url: `data:${request.image.mediaType};base64,${Buffer.from(request.image.bytes).toString('base64')}` },
      ] }] : request.input
      let response: Response
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            model,
            instructions: request.instructions,
            input,
            reasoning: { effort: request.reasoningEffort ?? 'medium' },
            stream: false,
            text: { format: { type: 'json_schema', name: request.image ? 'attachment_observations' : 'workbench_answer', schema: request.schema } },
          }),
          signal,
          redirect: 'error',
          credentials: 'omit',
        })
      } catch {
        signal.throwIfAborted()
        throw new Error('无法连接 DeepSeek。')
      }
      if (!response.ok || response.redirected) {
        await response.body?.cancel().catch(() => undefined)
        signal.throwIfAborted()
        throw new Error(`DeepSeek 请求失败（HTTP ${response.status}）。`)
      }
      return outputJson(response, signal)
    },
  }
}
