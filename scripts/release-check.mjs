import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const root = fileURLToPath(new URL('../', import.meta.url))
const env = { ...process.env, NODE_ENV: 'test', WORKBENCH_DB_PATH: ':memory:', NO_COLOR: '1' }
const connectionString = env.WORKBENCH_PG_TEST_URL

async function verifyDatabase() {
  if (process.env.NODE_ENV === 'production' || env.WORKBENCH_STORAGE || !connectionString) return false
  const url = new URL(connectionString)
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.host !== '127.0.0.1:56547' ||
      url.pathname !== '/leader_pg_test' || /[?#]/u.test(connectionString)) return false
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 4000 })
  try {
    await client.connect()
    const result = await client.query(`SELECT current_database()='leader_pg_test' AND
      inet_server_addr()='127.0.0.1' AND inet_server_port()=56547 AND
      current_setting('server_version_num')::int / 10000=17 AS ready`)
    return result.rows[0]?.ready === true
  } finally { await client.end() }
}

function execute(step, args, minimum) {
  const run = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8',
    windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  const report = { step, exit: run.status }
  let ok = run.status === 0
  if (minimum) {
    const lines = run.stdout ?? ''
    for (const name of ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
      const count = lines.match(new RegExp('^# ' + name + ' (\\d+)\\s*$', 'm'))
      report[name] = count ? Number(count[1]) : null
      if (!count) ok = false
    }
    ok = ok && report.pass >= minimum && report.pass === report.tests
      && !report.fail && !report.skipped && !report.todo && !report.cancelled
    for (const line of lines.split('\n')) {
      if (line.startsWith('not ok ') || line.includes(' # SKIP')) console.error(line.split(' # ')[0])
    }
  }
  console.log(JSON.stringify(report))
  return ok
}

if (!await verifyDatabase().catch(() => false)) {
  console.error('未完成。需要可用的隔离 PostgreSQL 17 测试库 127.0.0.1:56547/leader_pg_test，且不能携带工作库配置。')
  process.exitCode = 2
} else {
  const npm = process.env.npm_execpath
  if (!npm) throw new Error('请通过 npm run release:check 执行')
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
  console.log(JSON.stringify({ node: process.version, revision: revision.stdout?.trim(), time: new Date().toISOString() }))
  const results = [execute('check', [npm, 'run', 'check']), execute('build', [npm, 'run', 'build'])]
  for (const [suite, minimum] of [['frontend', 24], ['backend', 435]]) {
    results.push(execute(suite, ['--import', 'tsx', '--test', '--test-reporter=tap', '--test-concurrency=4',
      suite + '/test/*.test.ts'], minimum))
  }
  if (!results.every(Boolean)) {
    console.error('未完成。请核对各步骤退出码、失败和跳过数量。')
    process.exitCode = 1
  } else console.log('完整自动化检查通过，人工复核及发布授权另行记录。')
}
