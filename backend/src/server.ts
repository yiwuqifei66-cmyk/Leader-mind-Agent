import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConfiguredApp } from './app.js'
import { storageTarget } from './database.js'
import { localAddress, productionAddress, rehearsalAddress } from './postgres/address.js'
import { activeLocalSchema, assertLocalServingTarget, localWikiSettings } from './postgres/profile.js'
import { loadWorkbenchModels } from './model-config.js'
import { loadTeamKnowledge } from './team-knowledge.js'
import { loadWorkbenchWebSearch } from './web-search.js'

const workspaceRoot = fileURLToPath(new URL('../../', import.meta.url))

function resolveStaticDir(): string | undefined {
  const configured = process.env.WORKBENCH_STATIC_DIR?.trim()
  if (configured) return resolve(workspaceRoot, configured)
  if (process.env.NODE_ENV === 'production') {
    const builtFrontend = resolve(workspaceRoot, 'frontend/dist')
    if (existsSync(resolve(builtFrontend, 'index.html'))) return builtFrontend
  }
  return undefined
}

let app: { close(): PromiseLike<void> } | undefined
let postgres = false
let teamKnowledge: Awaited<ReturnType<typeof loadTeamKnowledge>>

async function shutdown() {
  try {
    if (app) await app.close()
    else teamKnowledge?.close()
  } catch {
    process.exitCode = 1
  }
}

function sqliteAddress() {
  const host = (process.env.WORKBENCH_HOST || '127.0.0.1').trim()
  if (!host) throw new Error('WORKBENCH_HOST must not be empty')
  const port = Number(process.env.WORKBENCH_PORT || 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('WORKBENCH_PORT must be an integer from 1 to 65535')
  }
  return { host, port }
}

try {
  const target = storageTarget()
  postgres = target.driver !== 'sqlite'
  const local = target.driver === 'postgres-local'
  const production = target.driver === 'postgres-production'
  const address = production ? productionAddress(process.env)
    : local ? localAddress(process.env) : postgres ? rehearsalAddress(process.env) : sqliteAddress()
  if (local) assertLocalServingTarget(target.schema, address.port, activeLocalSchema(process.env))
  const wiki = local ? localWikiSettings(process.env) : {}
  const built = resolve(workspaceRoot, 'frontend/dist')
  const staticDir = resolveStaticDir() ?? (postgres && existsSync(resolve(built, 'index.html')) ? built : undefined)
  const models = production || (local && process.env.WORKBENCH_LOCAL_OFFLINE !== 'true') ? loadWorkbenchModels() : undefined
  if (local || production) teamKnowledge = await loadTeamKnowledge()
  const review = postgres ? {
    models,
    webSearch: models ? loadWorkbenchWebSearch() : undefined,
    autoReview: local && process.env.WORKBENCH_WIKI_AUTO_REVIEW === 'true',
    reviewModel: models?.choices.find(choice => choice.id === 'deepseek-flash')?.client,
    teamKnowledge,
  } : undefined
  const service = await createConfiguredApp(target, { staticDir, ...wiki }, async () => {
    teamKnowledge = await loadTeamKnowledge()
    return {
      logger: true,
      models: loadWorkbenchModels(),
      webSearch: loadWorkbenchWebSearch(),
      teamKnowledge,
      accountLogin: true,
      trustProxy: process.env.WORKBENCH_TRUST_PROXY === 'true',
    }
  }, review)
  app = service
  await service.listen(address)
  if (production) console.info('PostgreSQL production workbench ready')
  else if (local) console.info('PostgreSQL 本机工作台已启动，端口', address.port)
  else if (postgres) console.info('PostgreSQL 本机演练已启动，仅使用本地规则。')
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
} catch (error) {
  if (postgres) console.error('PostgreSQL 启动失败。请检查专用端口、连接配置、架构和索引。')
  else console.error('Cannot start workbench backend:', error)
  await shutdown()
  process.exitCode = 1
}
