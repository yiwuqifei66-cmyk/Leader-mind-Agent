import { openDatabase } from './database.js'
import { KnowledgeStore } from './knowledge.js'
import { scanWiki } from './wiki-ingest.js'
import { WikiStore } from './wiki-store.js'

const db = openDatabase()
try {
  new KnowledgeStore(db)
  const result = scanWiki(db, new WikiStore(db), 'cli')
  console.log(JSON.stringify(result, null, 2))
} finally {
  db.close()
}
