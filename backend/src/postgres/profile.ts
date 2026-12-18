import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const marker = resolve(root, '.data/pg-local/active.local')
const localSchema = /^leader_local_[a-z0-9_]{1,40}$/
const rehearsalSchema = /^leader_test_[a-z0-9_]{1,40}$/

// A local cutover applies only to the default workspace, never CI, an explicit
// rehearsal, a separate SQLite fixture, or a deployed production environment.
export function activeLocalSchema(env: NodeJS.ProcessEnv) {
  if (env !== process.env || env.NODE_ENV === 'production' || env.NODE_ENV === 'test' ||
      env.NODE_TEST_CONTEXT || env.WORKBENCH_STORAGE === 'postgres-rehearsal' ||
      (env.WORKBENCH_DB_PATH && resolve(root, env.WORKBENCH_DB_PATH) !== resolve(root, '.data/workbench.sqlite')) ||
      !existsSync(marker)) return
  const schema = readFileSync(marker, 'utf8').trim()
  if (!localSchema.test(schema)) throw new Error('本机 PostgreSQL 工作库标记异常，已停止启动。')
  return schema
}

export function pgProfile(env: NodeJS.ProcessEnv) {
  const local = env.WORKBENCH_STORAGE === 'postgres-local' ||
    (!env.WORKBENCH_STORAGE && !env.WORKBENCH_PG_TEST_URL && !!activeLocalSchema(env))
  if (local && (env.NODE_ENV === 'production' || env.NODE_ENV === 'test' || env.NODE_TEST_CONTEXT || env.WORKBENCH_PG_TEST_URL)) {
    throw new Error('工作库与测试库配置冲突，或环境不允许本机工作库。')
  }
  return local
    ? { local, database: 'leader_workbench', port: 56549, pattern: localSchema }
    : { local, database: 'leader_pg_test', port: 56547, pattern: rehearsalSchema }
}

// One target for the lifetime of a server or CLI process. Never switch on a
// connection error or re-read the active marker while transactions are running.
export const profile = pgProfile(process.env)
export const targetSql = `current_database()='${profile.database}' AND inet_server_port()=${profile.port}
  AND host(inet_server_addr())='127.0.0.1' AND current_setting('server_version_num')::int / 10000=17`

export function connectionUrl(env: NodeJS.ProcessEnv) {
  if (!profile.local) return env.WORKBENCH_PG_TEST_URL
  const password = readFileSync(resolve(root, '.data/pg-local/runner.local'), 'utf8').trim()
  if (!password) throw new Error('本机数据库缺少应用连接配置。')
  return `postgresql://workbench_app:${encodeURIComponent(password)}@127.0.0.1:${profile.port}/${profile.database}`
}

export function confirmedDigest() {
  const configured = process.env.WORKBENCH_WIKI_CONFIRMED_SHA256
  if (configured || !profile.local) return configured
  const path = resolve(root, '.data/pg-local/wiki.sha256')
  return existsSync(path) ? readFileSync(path, 'utf8').trim() : undefined
}
