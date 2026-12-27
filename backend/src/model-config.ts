import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createChatCompletionsModel } from './agent/model-client.js'
import { createDeepSeekModel, createResponsesModel, deepSeekModelIds } from './deepseek-model.js'
import { ModelCatalog, type ModelChoice } from './model-catalog.js'

const localConfigFile = new URL('../../.data/model.env', import.meta.url)
const requiredModelVariables = ['WORKBENCH_MODEL_URL', 'WORKBENCH_MODEL_ID'] as const
const primaryModelVariables = [
  ...requiredModelVariables,
  'WORKBENCH_MODEL_API_KEY',
  'WORKBENCH_MODEL_PROVIDER',
  'WORKBENCH_MODEL_LABEL',
  'WORKBENCH_MODEL_IMAGE',
] as const
const maxNumberedSlots = 10
const numberedModelVarRe = /^WORKBENCH_MODEL_([1-9]|10)_(URL|ID|API_KEY|PROVIDER|LABEL|IMAGE)$/u

type ModelConfigOptions = {
  env?: NodeJS.ProcessEnv
  configFile?: string | URL
  warn?: (message: string) => void
}

type SlotFields = {
  slotLabel: string
  slotNumber?: number
  provider?: string
  url?: string
  modelId?: string
  apiKey?: string
  label?: string
  image?: string
}

function hasAnyModelVariable(source: NodeJS.ProcessEnv): boolean {
  if (primaryModelVariables.some((name) => source[name]?.trim())) return true
  return Object.entries(source).some(([key, value]) => numberedModelVarRe.test(key) && Boolean(value?.trim()))
}

function readSlot(config: NodeJS.ProcessEnv, slotNumber?: number): SlotFields | undefined {
  const prefix = slotNumber ? `WORKBENCH_MODEL_${slotNumber}_` : 'WORKBENCH_MODEL_'
  const provider = config[`${prefix}PROVIDER`]?.trim() || undefined
  const url = config[`${prefix}URL`]?.trim() || undefined
  const modelId = config[`${prefix}ID`]?.trim() || undefined
  const apiKey = config[`${prefix}API_KEY`]?.trim() || undefined
  const label = config[`${prefix}LABEL`]?.trim() || undefined
  const image = config[`${prefix}IMAGE`]?.trim() || undefined
  if (!provider && !url && !modelId && !apiKey && !label && !image) return undefined
  return {
    slotLabel: slotNumber ? `${prefix}*` : '主模型',
    slotNumber,
    provider,
    url,
    modelId,
    apiKey,
    label,
    image,
  }
}

function collectSlots(config: NodeJS.ProcessEnv): SlotFields[] {
  const slots: SlotFields[] = []
  const primary = readSlot(config)
  if (primary) slots.push(primary)
  for (let n = 1; n <= maxNumberedSlots; n += 1) {
    const numbered = readSlot(config, n)
    if (numbered) slots.push(numbered)
  }
  return slots
}

function parseImageFlag(raw?: string): boolean | undefined {
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  if (lower === 'true' || lower === '1') return true
  if (lower === 'false' || lower === '0') return false
  throw new Error('WORKBENCH_MODEL_IMAGE 仅支持 true 或 false。')
}

function buildSlotChoices(slot: SlotFields, seenIds: Set<string>): ModelChoice[] {
  if (slot.provider === 'deepseek') {
    if (slot.url || slot.modelId) {
      throw new Error('DeepSeek 使用官方地址和模型选项，请清除 WORKBENCH_MODEL_URL 与 WORKBENCH_MODEL_ID。')
    }
    const key = slot.apiKey ?? ''
    return deepSeekModelIds
      .filter((id) => !seenIds.has(id))
      .map((id) => {
        seenIds.add(id)
        const baseLabel = id === 'deepseek-flash' ? 'DeepSeek Flash' : 'DeepSeek V4 Pro'
        return {
          id,
          label: slot.label ? `${slot.label} · ${baseLabel}` : baseLabel,
          client: createDeepSeekModel(id, key),
        }
      })
  }
  if (slot.provider) throw new Error('WORKBENCH_MODEL_PROVIDER 的值无效。')
  if (!slot.url || !slot.modelId) {
    throw new Error('启用模型时需同时设置 WORKBENCH_MODEL_URL 和 WORKBENCH_MODEL_ID。')
  }
  const isResponses = /\/responses$/u.test(slot.url.split('?')[0] ?? '')
  const imageOverride = parseImageFlag(slot.image)
  const client = isResponses
    ? createResponsesModel({
        url: slot.url,
        modelId: slot.modelId,
        apiKey: slot.apiKey,
        supportsImage: imageOverride ?? true,
      })
    : createChatCompletionsModel({
        url: slot.url,
        modelId: slot.modelId,
        apiKey: slot.apiKey,
      })

  const baseId = `configured-${createHash('sha256').update(JSON.stringify([slot.url, slot.modelId])).digest('hex').slice(0, 24)}`
  const id = seenIds.has(baseId) && slot.slotNumber !== undefined
    ? `configured-${createHash('sha256').update(JSON.stringify(['slot', slot.slotNumber, slot.url, slot.modelId])).digest('hex').slice(0, 24)}`
    : baseId
  if (seenIds.has(id)) return []
  seenIds.add(id)
  const defaultLabel = slot.slotNumber !== undefined && id !== baseId
    ? `${slot.modelId}（配置 ${slot.slotNumber}）`
    : slot.modelId
  return [{ id, label: slot.label || defaultLabel || '已配置模型', client }]
}

function configuredCatalog(config: NodeJS.ProcessEnv, { strict, warn }: { strict: boolean; warn?: (message: string) => void }): ModelCatalog {
  const slots = collectSlots(config)
  if (!slots.length) return new ModelCatalog()

  const choices: ModelChoice[] = []
  const seenIds = new Set<string>()
  const singlePrimaryOnly = slots.length === 1 && slots[0]!.slotNumber === undefined

  for (const slot of slots) {
    if (!strict) {
      const prefix = slot.slotNumber ? `WORKBENCH_MODEL_${slot.slotNumber}_` : 'WORKBENCH_MODEL_'
      const needed = slot.provider ? [`${prefix}API_KEY`] : [`${prefix}URL`, `${prefix}ID`]
      const missing = needed.filter((name) => !config[name]?.trim())
      if (missing.length) {
        if (singlePrimaryOnly) {
          warn?.(`模型配置文件 .data/model.env 缺少 ${missing.join('、')}。本次使用本地规则答复。`)
        } else {
          warn?.(`模型配置文件 .data/model.env 中 ${slot.slotLabel} 缺少 ${missing.join('、')}，已跳过该模型。`)
        }
        continue
      }
    }
    try {
      choices.push(...buildSlotChoices(slot, seenIds))
    } catch (error) {
      if (strict) throw error
      if (singlePrimaryOnly) {
        warn?.('模型配置文件 .data/model.env 配置无效，请检查模型地址、模型 ID 和密钥要求。本次使用本地规则答复。')
      } else {
        warn?.(`模型配置文件 .data/model.env 中 ${slot.slotLabel} 配置无效，已跳过该模型。`)
      }
    }
  }
  return new ModelCatalog(choices)
}

export function loadWorkbenchModels({
  env = process.env,
  configFile = localConfigFile,
  warn = console.warn,
}: ModelConfigOptions = {}): ModelCatalog {
  if (hasAnyModelVariable(env)) {
    return configuredCatalog(env, { strict: true, warn })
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

  if (!hasAnyModelVariable(config)) {
    warnFallback(`缺少 ${requiredModelVariables.join('、')}`)
    return new ModelCatalog()
  }

  return configuredCatalog(config, { strict: false, warn })
}
