import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { CanonicalKnowledgeStore } from './canonical-knowledge.js'
import { openDatabase, writeTransaction } from './database.js'
import { fileTooLarge, knowledgeFileLimit, KnowledgeFileStore } from './knowledge-files.js'
import { KnowledgeStore } from './knowledge.js'

const [documentId, path, ...extra] = process.argv.slice(2)
if (!documentId || !path || extra.length) {
  console.error('用法：npm run knowledge:attach-file -- <documentId> <本地文件路径>')
  process.exitCode = 1
} else {
  try {
    const db = openDatabase()
    try {
      const knowledge = new KnowledgeStore(db)
      const canonical = new CanonicalKnowledgeStore(db)
      const files = new KnowledgeFileStore(db)
      const localFile = statSync(path)
      if (!localFile.isFile()) throw new Error('请选择一个本地文件。')
      if (localFile.size > knowledgeFileLimit) throw fileTooLarge()
      const bytes = readFileSync(path)
      const file = writeTransaction(db, () => {
        if (!knowledge.fileDocuments(undefined, documentId).length && !canonical.fileDocuments(documentId).length) {
          throw new Error('找不到生效的本地共享文档或权威手册。')
        }
        return files.put(documentId, null, basename(path), bytes)
      })
      console.log(`已为 ${documentId} 关联原件「${file.fileName}」（${file.size} 字节）。`)
    } finally {
      db.close()
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
