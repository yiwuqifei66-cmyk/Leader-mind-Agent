import { createApp } from './app.js'
import { loadWorkbenchModels } from './model-config.js'

const app = createApp({ logger: true, models: loadWorkbenchModels() })

async function shutdown() {
  try {
    await app.close()
  } catch {
    process.exitCode = 1
  }
}

try {
  await app.listen({ host: '127.0.0.1', port: 3001 })
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
} catch (error) {
  app.log.error(error, 'Cannot start workbench backend')
  await shutdown()
  process.exitCode = 1
}
