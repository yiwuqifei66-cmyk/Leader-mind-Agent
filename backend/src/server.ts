import { createApp } from './app.js'
import { loadWorkbenchModels } from './model-config.js'
import { loadTeamKnowledge } from './team-knowledge.js'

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
  const port = Number(process.env.WORKBENCH_PORT || 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('WORKBENCH_PORT must be an integer from 1 to 65535')
  }
  teamKnowledge = await loadTeamKnowledge()
  app = createApp({ logger: true, models: loadWorkbenchModels(), teamKnowledge, accountLogin: true,
    trustProxy: process.env.WORKBENCH_TRUST_PROXY === 'true' })
  await app.listen({ host: '127.0.0.1', port })
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
} catch (error) {
  if (app) app.log.error(error, 'Cannot start workbench backend')
  else console.error('Cannot start workbench backend:', error)
  await shutdown()
  process.exitCode = 1
}
