import { activeLocalSchema, marker, pgProfile } from './postgres/profile.js'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const workspaceRoot = fileURLToPath(new URL('../../', import.meta.url))

export function writeTransaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK')
    } catch {
      // Preserve the original write or commit failure.
    }
    throw error
  }
}

export function storageTarget(env: NodeJS.ProcessEnv = process.env) {
  const active = activeLocalSchema(env)
  if (env === process.env && env.NODE_ENV === 'production' && existsSync(marker) &&
      resolve(workspaceRoot, env.WORKBENCH_DB_PATH || '.data/workbench.sqlite') === resolve(workspaceRoot, '.data/workbench.sqlite')) {
    throw new Error('本机工作库已切换，禁止以生产环境配置打开原文件。')
  }
  const driver = env.WORKBENCH_STORAGE ?? (active ? 'postgres-local' : 'sqlite')
  const schema = env.WORKBENCH_PG_SCHEMA ?? active
  if (driver === 'postgres-production' && schema && pgProfile(env).production) {
    return { driver, schema } as const
  }
  if (driver === 'postgres-local' && schema && pgProfile(env).local && pgProfile(env).pattern.test(schema)) {
    if (active && active !== schema) throw new Error('工作库架构与本机切换记录不一致。')
    return { driver, schema } as const
  }
  if (driver === 'sqlite' && schema === undefined) return { driver } as const
  if (driver === 'postgres-rehearsal' && env.NODE_ENV !== 'production'
    && schema && /^leader_test_[a-z0-9_]{1,40}$/.test(schema)) {
    return { driver, schema } as const
  }
  throw new Error('工作台数据库配置不完整或当前环境不允许使用该数据库。')
}

export function openDatabase(path?: string): DatabaseSync {
  // An explicit file is used for isolated fixtures and snapshots only. Never fall back
  // to the default workbench file when a command does not yet support PostgreSQL.
  if ((path === undefined && storageTarget().driver !== 'sqlite') ||
      (path && resolve(workspaceRoot, path) === resolve(workspaceRoot, '.data/workbench.sqlite') && existsSync(marker))) {
    throw new Error('此入口不能向原 SQLite 工作库写入。请使用已配置的工作台数据库。')
  }
  path ??= process.env.WORKBENCH_DB_PATH || '.data/workbench.sqlite'
  const filename = path === ':memory:' ? path : resolve(workspaceRoot, path)
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true })
  const database = new DatabaseSync(filename)
  try {
    database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    if (filename !== ':memory:') database.exec('PRAGMA journal_mode = WAL;')
    return database
  } catch (error) {
    database.close()
    throw error
  }
}
