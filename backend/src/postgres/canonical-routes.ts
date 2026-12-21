import { currentFiles } from './file-bindings.js'
import { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { CanonicalKnowledgeStore, canonicalTopicLabels, isKnowledgeTopic } from '../canonical-knowledge.js'
import { RequestError } from '../contracts.js'
import { validateSchemaName } from './migration.js'

type Account = { user: { role: string }; ownerId: string }

async function fileMetadata(client: PoolClient, ids: string[]) {
  const { rows } = await client.query(`SELECT document_id, file_name AS "fileName", media_type AS "mediaType",
    size::int AS size, updated_at AS "updatedAt" FROM ${currentFiles} bound_files
    WHERE owner_session IS NULL AND document_id = ANY($1::text[])`, [ids])
  return new Map(rows.map(({ document_id, ...file }) => [document_id, file]))
}

export function registerCanonicalRoutes(app: FastifyInstance, pool: Pool, schema: string,
  requireAccount: (request: FastifyRequest) => Promise<Account>) {
  validateSchemaName(schema)
  async function leader(request: FastifyRequest) {
    const account = await requireAccount(request)
    if (account.user.role !== 'leader') throw new RequestError(403, 'FORBIDDEN', '仅负责人可以操作。')
    return account
  }
  async function withCanonical<T>(write: boolean, action: (canonical: CanonicalKnowledgeStore, client: PoolClient) => Promise<T>) {
    const client = await pool.connect()
    const db = new DatabaseSync(':memory:')
    let discard = false
    try {
      await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query(`SET LOCAL search_path TO "${schema}"`)
      if (write) await client.query('LOCK TABLE canonical_documents IN SHARE ROW EXCLUSIVE MODE')
      const canonical = new CanonicalKnowledgeStore(db)
      const documents = await client.query('SELECT * FROM canonical_documents')
      const fields = ['id','title','topic','summary','version','status','markdown','sort_order','active','withdrawn','updated_at']
      const insert = db.prepare('INSERT INTO canonical_documents (' + fields.join(',') + ') VALUES (' + fields.map(() => '?').join(',') + ')')
      for (const row of documents.rows) insert.run(...fields.map(key => ['sort_order','active','withdrawn'].includes(key) ? Number(row[key]) : row[key]))
      const links = await client.query('SELECT retrieval_document_id, canonical_document_id, anchor_section, updated_at FROM knowledge_canonical_links')
      const insertLink = db.prepare('INSERT INTO knowledge_canonical_links VALUES (?,?,?,?)')
      for (const row of links.rows) insertLink.run(row.retrieval_document_id, row.canonical_document_id, row.anchor_section, row.updated_at)
      const result = await action(canonical, client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally {
      db.close()
      client.release(discard)
    }
  }
  app.get<{Querystring:{topic?:string}}>('/api/knowledge/canonical', async request => {
    await leader(request)
    const {topic} = request.query
    if (topic && topic !== 'all' && !isKnowledgeTopic(topic)) throw new RequestError(400,'INVALID_INPUT','业务板块分类无效。')
    return withCanonical(false, async (canonical, client) => {
      const { rows } = await client.query(`SELECT document_id AS id,title,version,source,status as "reviewStatus",
          'ready' AS status, 'team' AS visibility, category FROM knowledge_documents
          WHERE owner_session IS NULL AND active=1 AND withdrawn=0 AND category='leader_script' ORDER BY title`)
      const documents = canonical.list(isKnowledgeTopic(topic) ? topic : undefined)
      const meta = await fileMetadata(client, [...documents, ...rows].map(doc => doc.id))
      const withFile = <T extends { id: string }>(doc: T) => ({
        ...doc, downloadable: true, attachedFile: meta.get(doc.id),
      })
      return { topics: canonicalTopicLabels, documents: documents.map(withFile), teamScripts: rows.map(withFile) }
    })
  })
  app.get<{Params:{id:string}}>('/api/knowledge/canonical/:id', async request => {
    await leader(request)
    return withCanonical(false, async (canonical, client) => {
      const detail = canonical.detail(request.params.id)
      if (!detail) throw new RequestError(404,'NOT_FOUND','找不到资料。')
      return { ...detail, downloadable: true, attachedFile: (await fileMetadata(client, [detail.id])).get(detail.id) }
    })
  })
  app.patch<{Params:{id:string}}>('/api/knowledge/canonical/:id', async request => {
    await leader(request)
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) throw new RequestError(400,'INVALID_INPUT','权威文档信息无效。')
    return withCanonical(true, async (canonical,client) => {
      const updated = canonical.updateMetadata(request.params.id, request.body as Record<string, unknown>)
      await client.query('UPDATE canonical_documents SET title=$2, topic=$3, summary=$4, sort_order=$5, updated_at=$6 WHERE id=$1',
        [updated.id,updated.title,updated.topic,updated.summary,updated.sortOrder,updated.updatedAt])
      return { ...updated, downloadable: true, attachedFile: (await fileMetadata(client, [updated.id])).get(updated.id) }
    })
  })
  return {
    async search(request: FastifyRequest, query: string) {
      await leader(request)
      return withCanonical(false, async canonical => canonical.search(query).map(hit => ({ ...hit, passageId: 'canonical' })))
    },
    preview(documentId: string, section: string) {
      return withCanonical(false, async (canonical, client) => {
        const binding = canonical.resolveCitation(documentId)
        if (!binding) return
        const id = binding.canonicalDocumentId
        const attached = (await fileMetadata(client, [id])).get(id)
        return canonical.resolvePreview(documentId, section, attached)
      })
    },
  }
}
