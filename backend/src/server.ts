import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'
import { storageTarget } from './database.js'
import { rehearsalAddress } from './postgres/address.js'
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
let rehearsal = false
let teamKnowledge: Awaited<ReturnType<typeof loadTeamKnowledge>>

async function shutdown() {
  try {
    if (app) await app.close()
    else teamKnowledge?.close()
  } catch {
    process.exitCode = 1
  }
}

async function startSqlite() {
  const host = (process.env.WORKBENCH_HOST || '127.0.0.1').trim()
  if (!host) throw new Error('WORKBENCH_HOST must not be empty')
  const port = Number(process.env.WORKBENCH_PORT || 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('WORKBENCH_PORT must be an integer from 1 to 65535')
  }
  teamKnowledge = await loadTeamKnowledge()
  const sqlite = createApp({
    logger: true,
    models: loadWorkbenchModels(),
    webSearch: loadWorkbenchWebSearch(),
    teamKnowledge,
    accountLogin: true,
    staticDir: resolveStaticDir(),
    trustProxy: process.env.WORKBENCH_TRUST_PROXY === 'true',
  })
  app = sqlite
  await sqlite.listen({ host, port })
}

try {
  const target = storageTarget()
  if (target.driver === 'postgres-rehearsal') {
    rehearsal = true
    const address = rehearsalAddress(process.env)
    const { createPostgresPilot } = await import('./postgres/pilot-app.js')
    const service = await createPostgresPilot(target.schema)
    app = service
    await service.listen(address)
    console.info('PostgreSQL 本机演练已启动，仅使用本地规则。')
  } else {
    await startSqlite()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
} catch (error) {
  if (rehearsal) console.error('演练启动失败。请检查专用端口、连接配置、架构和索引。')
  else console.error('Cannot start workbench backend:', error)
  await shutdown()
  process.exitCode = 1
}
