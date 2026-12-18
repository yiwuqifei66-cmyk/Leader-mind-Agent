import { connectionUrl, profile } from './profile.js'
import { DatabaseSync } from 'node:sqlite'
import pg from 'pg'
import { backupChanges, backupWorkbench, restoreWorkbench } from './archive.js'
import { validatePgTestUrl } from './migration-cli.js'

async function run(args: string[]) {
  const [action, schema, base, extra, delta] = args
  const connectionString = validatePgTestUrl(connectionUrl(process.env))
  if (new URL(connectionString).host !== '127.0.0.1:' + profile.port) throw new Error('Invalid database')
  if (!schema || !base) throw new Error('Expected schema and archive path')
  const client = new pg.Client({ connectionString })
  try {
    await client.connect()
    if (action === 'backup' && args.length === 3) return await backupWorkbench(client, schema, base)
    if (action === 'delta' && extra && args.length === 4) return await backupChanges(client, schema, base, extra)
    if (action === 'restore' && extra && args.length <= 5) {
      const template = new DatabaseSync(extra, { readOnly: true })
      try { return await restoreWorkbench(client, template, schema, base, delta) }
      finally { template.close() }
    }
    throw new Error('Unknown archive action')
  } finally {
    await client.end()
  }
}

run(process.argv.slice(2)).then(report => console.log(JSON.stringify(report))).catch(error => {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(error.code) ? error.code : 'ARCHIVE_FAILED'
  console.error('备份或恢复未完成，请核对参数、文件摘要、目标架构和数据库状态。', code)
  process.exitCode = 1
})
