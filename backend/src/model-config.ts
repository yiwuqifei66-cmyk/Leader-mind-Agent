import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createConfiguredModel } from './agent/model-client.js'
import type { ModelClient } from './agent/model-client.js'

const localConfigFile = new URL('../../.data/model.env', import.meta.url)
const requiredModelVariables = ['WORKBENCH_MODEL_URL', 'WORKBENCH_MODEL_ID'] as const
const modelVariables = [...requiredModelVariables, 'WORKBENCH_MODEL_API_KEY'] as const

type ModelConfigOptions = {
  env?: NodeJS.ProcessEnv
  configFile?: string | URL
  warn?: (message: string) => void
}

export function loadWorkbenchModel({
  env = process.env,
  configFile = localConfigFile,
  warn = console.warn,
}: ModelConfigOptions = {}): ModelClient | undefined {
  if (modelVariables.some((name) => env[name]?.trim())) {
    return createConfiguredModel(env)
  }

  const warnFallback = (reason: string) => {
    warn(`模型配置文件 .data/model.env ${reason}。本次使用本地规则答复。`)
  }

  let bytes: Buffer
  try {
    bytes = readFileSync(configFile)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnFallback('无法读取')
    return undefined
  }

  let config: NodeJS.ProcessEnv
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (text.split(/\r?\n/u).every((line) => !line.trim() || line.trimStart().startsWith('#'))) {
      return undefined
    }
    config = parseEnv(text)
  } catch {
    warnFallback('无法解析，请检查 UTF-8 编码与键值对格式')
    return undefined
  }

  const missing = requiredModelVariables.filter((name) => !config[name]?.trim())
  if (missing.length) {
    warnFallback(`缺少 ${missing.join('、')}`)
    return undefined
  }

  try {
    return createConfiguredModel(config)
  } catch {
    warnFallback('配置无效，请检查模型地址、模型 ID 和密钥要求')
    return undefined
  }
}
