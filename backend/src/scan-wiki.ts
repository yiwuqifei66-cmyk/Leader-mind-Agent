import { openDatabase, storageTarget } from './database.js'
import { KnowledgeStore } from './knowledge.js'
import { scanWiki } from './wiki-ingest.js'
import { WikiStore } from './wiki-store.js'

async function scan() {
  const target = storageTarget()
  if (target.driver !== 'sqlite') {
    const { withKnowledgeStore } = await import('./postgres/knowledge-maintenance.js')
    return withKnowledgeStore(target.schema, store =>
      store.wiki.drafts(true, (wiki, _knowledge, db) => scanWiki(db, wiki, 'cli')))
  }
  const db = openDatabase()
  try {
    new KnowledgeStore(db)
    return scanWiki(db, new WikiStore(db), 'cli')
  } finally { db.close() }
}

try {
  console.log(JSON.stringify(await scan(), null, 2))
} catch {
  console.error('Wiki 扫描未完成，请核对工作库、版本和待审草稿。')
  process.exitCode = 1
}
