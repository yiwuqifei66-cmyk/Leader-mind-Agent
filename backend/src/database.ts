import { mkdirSync } from 'node:fs'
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

export function openDatabase(path = process.env.WORKBENCH_DB_PATH || '.data/workbench.sqlite'): DatabaseSync {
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
