import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createConfiguredModel } from './agent/model-client.js'
import { createDeepSeekModel, createResponsesModel, deepSeekModelIds } from './deepseek-model.js'
import { ModelCatalog } from './model-catalog.js'

const localConfigFile = new URL('../../.data/model.env', import.meta.url)
const requiredModelVariables = ['WORKBENCH_MODEL_URL', 'WORKBENCH_MODEL_ID'] as const
const modelVariables = [...requiredModelVariables, 'WORKBENCH_MODEL_API_KEY', 'WORKBENCH_MODEL_PROVIDER'] as const

type ModelConfigOptions = {
  env?: NodeJS.ProcessEnv
  configFile?: string | URL
  warn?: (message: string) => void
}

function configuredCatalog(config: NodeJS.ProcessEnv): ModelCatalog {
  const provider = config.WORKBENCH_MODEL_PROVIDER?.trim()
  if (provider === 'deepseek') {
    if (requiredModelVariables.some((name) => config[name]?.trim())) {
      throw new Error('DeepSeek 使用官方地址和模型选项，请清除 WORKBENCH_MODEL_URL 与 WORKBENCH_MODEL_ID。')
    }
    const key = config.WORKBENCH_MODEL_API_KEY?.trim() ?? ''
    return new ModelCatalog(deepSeekModelIds.map((id) => ({
      id,
      label: id === 'deepseek-flash' ? 'DeepSeek Flash' : 'DeepSeek V4 Pro',
      client: createDeepSeekModel(id, key),
    })))
  }
  if (provider) throw new Error('WORKBENCH_MODEL_PROVIDER 的值无效。')
  const url = config.WORKBENCH_MODEL_URL?.trim()
  const modelId = config.WORKBENCH_MODEL_ID?.trim()
  const apiKey = config.WORKBENCH_MODEL_API_KEY?.trim()
  const isResponses = Boolean(url && /\/responses$/u.test(url.split('?')[0] ?? ''))
  const client = isResponses
    ? createResponsesModel({ url: url!, modelId: modelId ?? '', apiKey })
    : createConfiguredModel(config)
  if (!client) return new ModelCatalog()

  // Retrying a stored message must not silently use a different configured endpoint or model.
  const identity = requiredModelVariables.map((name) => config[name]?.trim())
  const id = `configured-${createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24)}`
  return new ModelCatalog([{ id, label: modelId || '已配置模型', client }])
}

export function loadWorkbenchModels({
  env = process.env,
  configFile = localConfigFile,
  warn = console.warn,
}: ModelConfigOptions = {}): ModelCatalog {
  if (modelVariables.some((name) => env[name]?.trim())) {
    return configuredCatalog(env)
  }

  const warnFallback = (reason: string) => {
    warn(`模型配置文件 .data/model.env ${reason}。本次使用本地规则答复。`)
  }

  let bytes: Buffer
  try {
    bytes = readFileSync(configFile)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnFallback('无法读取')
    return new ModelCatalog()
  }

  let config: NodeJS.ProcessEnv
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (text.split(/\r?\n/u).every((line) => !line.trim() || line.trimStart().startsWith('#'))) {
      return new ModelCatalog()
    }
    config = parseEnv(text)
  } catch {
    warnFallback('无法解析，请检查 UTF-8 编码与键值对格式')
    return new ModelCatalog()
  }

  const needed = config.WORKBENCH_MODEL_PROVIDER?.trim()
    ? ['WORKBENCH_MODEL_API_KEY']
    : requiredModelVariables
  const missing = needed.filter((name) => !config[name]?.trim())
  if (missing.length) {
    warnFallback(`缺少 ${missing.join('、')}`)
    return new ModelCatalog()
  }

  try {
    return configuredCatalog(config)
  } catch {
    warnFallback('配置无效，请检查模型地址、模型 ID 和密钥要求')
    return new ModelCatalog()
  }
}
