import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'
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

let app: ReturnType<typeof createApp> | undefined
let teamKnowledge: Awaited<ReturnType<typeof loadTeamKnowledge>>

async function shutdown() {
  try {
    if (app) await app.close()
    else teamKnowledge?.close()
  } catch {
    process.exitCode = 1
  }
}

try {
  const host = (process.env.WORKBENCH_HOST || '127.0.0.1').trim()
  if (!host) throw new Error('WORKBENCH_HOST must not be empty')
  const port = Number(process.env.WORKBENCH_PORT || 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('WORKBENCH_PORT must be an integer from 1 to 65535')
  }
  teamKnowledge = await loadTeamKnowledge()
  app = createApp({
    logger: true,
    models: loadWorkbenchModels(),
    webSearch: loadWorkbenchWebSearch(),
    teamKnowledge,
    accountLogin: true,
    staticDir: resolveStaticDir(),
    trustProxy: process.env.WORKBENCH_TRUST_PROXY === 'true',
  })
  await app.listen({ host, port })
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
} catch (error) {
  if (app) app.log.error(error, 'Cannot start workbench backend')
  else console.error('Cannot start workbench backend:', error)
  await shutdown()
  process.exitCode = 1
}
