import type { ModelClient } from './agent/model-client.js'
import { RequestError } from './contracts.js'

export type ModelChoice = { id: string; label: string; client?: ModelClient }
export type WorkbenchModelCatalog = ReturnType<ModelCatalog['describe']> & { webSearchAvailable: boolean }

const localRules: ModelChoice = { id: 'local-rules', label: '本地规则' }

export class ModelCatalog {
  readonly choices: readonly ModelChoice[]
  readonly defaultModelId: string

  constructor(remoteChoices: readonly ModelChoice[] = []) {
    this.choices = [...remoteChoices, localRules]
    this.defaultModelId = remoteChoices[0]?.id ?? localRules.id
  }

  resolve(id = this.defaultModelId): ModelChoice {
    const choice = this.choices.find((item) => item.id === id)
    if (!choice) throw new RequestError(409, 'MODEL_UNAVAILABLE', '这个模型当前不可用。请选择可用模型并重新发送。')
    return choice
  }

  describe() {
    return {
      models: this.choices.map(({ id, label, client }) => ({ id, label, ...(client?.supportsImage ? { supportsImage: true } : {}) })),
      defaultModelId: this.defaultModelId,
    }
  }
}
