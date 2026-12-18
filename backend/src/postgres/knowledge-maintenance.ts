import { DatabaseSync } from 'node:sqlite'
import type { PoolClient } from 'pg'
import { CanonicalKnowledgeStore } from '../canonical-knowledge.js'
import type { KnowledgeTopic } from '../contracts.js'
import { KnowledgeStore } from '../knowledge.js'
import { validateKnowledgeFile } from '../knowledge-files.js'
import { isLinkedKnowledgeId } from '../team-knowledge.js'
import { openPostgresRehearsal, type PostgresRehearsalHandle } from './connection.js'
import { importPolicies, PolicyImportError } from './import.js'
import { workspaceTransaction } from './workbench-routes.js'

export async function withKnowledgeStore<T>(
  schema: string, action: (store: PostgresRehearsalHandle) => Promise<T>,
) {
  const store = await openPostgresRehearsal(schema)
  try { return await action(store) }
  finally { await store.close() }
}

export async function attachSharedFile(
  store: PostgresRehearsalHandle, schema: string, id: string, name: string, data: Buffer,
) {
  const { bytes, ...file } = validateKnowledgeFile(name, data)
  if (isLinkedKnowledgeId(id)) throw new Error('这里只允许关联本地共享资料。')
  return workspaceTransaction(store, schema)(async client => {
    const local = await client.query(`SELECT owner_session, active, withdrawn FROM knowledge_documents
      WHERE document_id=$1 FOR SHARE`, [id])
    const available = local.rowCount
      ? local.rows.every(row => row.owner_session === null) &&
        local.rows.some(row => Number(row.active) === 1 && Number(row.withdrawn) === 0)
      : (await client.query('SELECT 1 FROM canonical_documents WHERE id=$1 AND active=1 AND withdrawn=0 FOR SHARE', [id])).rowCount
    if (!available) throw new Error('找不到生效的本地共享文档或权威手册。')
    const result = await client.query(`INSERT INTO knowledge_files
      (document_id, owner_session, file_name, media_type, size, bytes, updated_at)
      VALUES ($1, NULL, $2, $3, $4, $5, $6)
      ON CONFLICT (document_id) DO UPDATE SET file_name=excluded.file_name, media_type=excluded.media_type,
        size=excluded.size, bytes=excluded.bytes, updated_at=excluded.updated_at
      WHERE knowledge_files.owner_session IS NULL`,
    [id, file.fileName, file.mediaType, file.size, bytes, new Date().toISOString()])
    if (result.rowCount !== 1) throw new Error('不能覆盖个人资料。')
    return file
  })
}

// The shared Markdown formatter only sees the current public policies in memory.
// Persist exactly the generated documents and links in the caller's PG transaction.
async function saveHandbooks(client: PoolClient, db: DatabaseSync) {
  await client.query('LOCK TABLE canonical_documents, knowledge_canonical_links IN SHARE ROW EXCLUSIVE MODE')
  for (const row of db.prepare('SELECT * FROM canonical_documents').all()) {
    const saved = await client.query(`INSERT INTO canonical_documents
      (id,title,topic,summary,version,status,markdown,sort_order,active,withdrawn,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,0,$9)
      ON CONFLICT (id) DO UPDATE SET title=excluded.title, topic=excluded.topic, summary=excluded.summary,
        version=excluded.version, status=excluded.status, markdown=excluded.markdown,
        sort_order=excluded.sort_order, updated_at=excluded.updated_at
      WHERE canonical_documents.active=1 AND canonical_documents.withdrawn=0`,
    [row.id,row.title,row.topic,row.summary,row.version,row.status,row.markdown,row.sort_order,row.updated_at])
    if (!saved.rowCount) throw new PolicyImportError('禁止自动恢复已撤回的权威手册。')
  }
  for (const row of db.prepare('SELECT * FROM knowledge_canonical_links').all()) {
    await client.query(`INSERT INTO knowledge_canonical_links
      (retrieval_document_id,canonical_document_id,anchor_section,updated_at) VALUES ($1,$2,$3,$4)
      ON CONFLICT (retrieval_document_id) DO UPDATE SET canonical_document_id=excluded.canonical_document_id,
        anchor_section=excluded.anchor_section, updated_at=excluded.updated_at`,
    [row.retrieval_document_id,row.canonical_document_id,row.anchor_section,row.updated_at])
  }
}

export async function buildHandbooks(store: PostgresRehearsalHandle, schema: string, version?: string) {
  return workspaceTransaction(store, schema)(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [schema])
    const { rows } = await client.query(`SELECT document_id AS "documentId",version,title,status,markdown
      FROM knowledge_documents WHERE active=1 AND withdrawn=0 AND owner_session IS NULL AND category='policy'
        AND source_conversation_id IS NULL AND source_message_id IS NULL ORDER BY document_id FOR SHARE`)
    const db = new DatabaseSync(':memory:')
    try {
      new KnowledgeStore(db)
      const result = new CanonicalKnowledgeStore(db).buildFromCorpus({ version, extraDocuments: rows })
      await saveHandbooks(client, db)
      return result
    } finally { db.close() }
  })
}

export async function importHandbooks(
  store: PostgresRehearsalHandle, schema: string, inputs: string[], options: { topic?: KnowledgeTopic; summary?: string },
) {
  const client = await store.pool.connect()
  try {
    return await importPolicies(client, schema, inputs, async () => {
      const db = new DatabaseSync(':memory:')
      try {
        const knowledge = new KnowledgeStore(db)
        const canonical = new CanonicalKnowledgeStore(db)
        for (const markdown of inputs) {
          const { documentId, version } = canonical.importCanonical(knowledge, markdown, options)
          const active = await client.query(`SELECT 1 FROM knowledge_documents
            WHERE document_id=$1 AND version=$2 AND active=1 AND withdrawn=0 AND owner_session IS NULL`,
          [documentId, version])
          if (!active.rowCount) throw new PolicyImportError('不能用非当前版本生成权威手册。')
        }
        await saveHandbooks(client, db)
      } finally { db.close() }
    })
  } finally { client.release(client.getTransactionStatus() !== 'I') }
}
