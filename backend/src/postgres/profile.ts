import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
export const marker = resolve(root, '.data/pg-local/active.local')
export const liveSchema = /^leader_local_live_[a-f0-9]{32}$/
const preflightSchema = /^leader_local_pre_[a-f0-9]{32}$/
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
  if (!liveSchema.test(schema)) throw new Error('本机 PostgreSQL 工作库标记异常，已停止启动。')
  return schema
}

export function assertLocalServingTarget(schema: string, port: number, active: string | undefined) {
  if (port === 3001 && schema === active && liveSchema.test(schema)) return
  if (port === 56550 && preflightSchema.test(schema) && schema !== active) return
  throw new Error('工作台端口与已核验的架构不匹配。')
}

export function localWikiSettings(env: NodeJS.ProcessEnv) {
  const path = resolve(root, '.data/wiki-reviewer.local')
  const configured = env.WORKBENCH_WIKI_REVIEWER_IDS
  const reviewer = configured === undefined && existsSync(path) ? readFileSync(path, 'utf8').trim() : undefined
  if (reviewer !== undefined && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(reviewer)) {
    throw new Error('原工作台的审核账号配置无效。')
  }
  const wikiEnabled = env.WORKBENCH_WIKI_ENABLED === undefined
    ? Boolean(reviewer || configured?.trim()) : env.WORKBENCH_WIKI_ENABLED === 'true'
  return { wikiEnabled, ...(reviewer ? { wikiReviewerIds: [reviewer] } : {}) }
}

export function pgProfile(env: NodeJS.ProcessEnv) {
  const production = env.WORKBENCH_STORAGE === 'postgres-production'
  const offline = env.WORKBENCH_STORAGE === 'postgres-offline-copy'
  if (production || offline) {
    if (env.NODE_ENV !== (production ? 'production' : 'migration') || env.WORKBENCH_PG_TEST_URL ||
        env.NODE_TEST_CONTEXT || env.WORKBENCH_PG_SCHEMA !== 'leader_live') {
      throw new Error('Invalid isolated PostgreSQL deployment profile')
    }
    return { production, offline, local: false, database: 'leader_production', port: 5432, pattern: /^leader_live$/ }
  }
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
  if (profile.production || profile.offline) {
    const password = readFileSync('/run/secrets/workbench_pg', 'utf8').trim()
    if (!password) throw new Error('Missing database configuration')
    return `postgresql://workbench_app:${encodeURIComponent(password)}@127.0.0.1:${profile.port}/${profile.database}`
  }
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
