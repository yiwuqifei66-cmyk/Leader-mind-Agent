import { currentFiles, saveBoundFile } from './file-bindings.js'
import { linkedBinding } from '../knowledge-files.js'
import { liveSources } from './trace-check.js'
import { profile, targetSql } from './profile.js'
import type { AccountSession } from './auth.js'
import { workspaceTransaction } from './workbench-routes.js'
import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { RequestError } from '../contracts.js'
import { decodeScope, isUsableKnowledgePassage, tokenize, type KnowledgePassage } from '../knowledge.js'
import { attachmentDisposition, knowledgeFileLimit, fileTooLarge, markdownFileName, validateKnowledgeFile } from '../knowledge-files.js'
import { isLinkedKnowledgeId } from '../team-knowledge.js'
import type { PostgresRehearsalHandle } from './connection.js'
import { validateSchemaName } from './migration.js'

const identifier = /^[a-z\d][a-z\d._-]{0,79}$/i
const missing = () => new RequestError(404, 'NOT_FOUND', '找不到资料。')
const invalid = () => new RequestError(400, 'INVALID_INPUT', '资料查询参数无效。')

// A private upload needs a matching ready document. Personal scripts have no upload row.
const visible = `d.active = 1 AND d.withdrawn = 0 AND d.document_id NOT LIKE 'linked-team.%'
  AND (d.owner_session IS NULL OR (d.owner_session = $1 AND (d.category = 'leader_script'
    OR EXISTS (SELECT 1 FROM personal_knowledge_uploads u WHERE u.id = d.document_id
      AND u.owner = d.owner_session AND u.status = 'ready' AND d.version = '1'))))`

type PassageRow = Omit<KnowledgePassage, 'scope'> & { scopeJson: string | null }
const fields = `d.document_id AS "documentId", d.version, p.passage_id AS "passageId",
  d.title, p.section, d.source, d.status, d.category, p.text, d.scope_json AS "scopeJson",
  CASE WHEN d.owner_session IS NOT NULL THEN 'personal' WHEN d.category = 'leader_script' THEN 'team' END AS visibility`

function passage({ scopeJson, visibility, ...row }: PassageRow): KnowledgePassage {
  return { ...row, ...(visibility ? { visibility } : {}), ...(scopeJson ? { scope: decodeScope(scopeJson) } : {}) }
}

async function scopedSearch(client: PoolClient, owner: string, query: string, scope: 'personal' | 'canonical') {
  // Match search.ts encoding. Restrict by owner before ranking, as shared hits can fill all six global slots.
  const terms = tokenize(query).slice(0, 32).map(term => {
    const bytes = Buffer.from(term)
    return bytes.length > 900 ? 'h' + createHash('sha256').update(bytes).digest('hex') : 'x' + bytes.toString('hex')
  })
  if (!terms.length) return []
  const { rows } = await client.query<PassageRow>(
    `SELECT ${fields} FROM knowledge_search s JOIN knowledge_passages p ON p.row_id = s.row_id
     JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
     WHERE ${visible} AND ${scope === 'personal' ? 'd.owner_session = $1' : "d.owner_session IS NULL AND d.category = 'leader_script'"} AND s.search_vector @@ to_tsquery('simple', $2)
     ORDER BY ts_rank(ARRAY[0.0,0.25,0.5,0.75]::float4[], s.search_vector, to_tsquery('simple', $2)) DESC,
       p.row_id LIMIT 12`, [owner, terms.join(' | ')],
  )
  return rows.map(passage).filter(hit => isUsableKnowledgePassage(hit.text))
}

async function documents(client: PoolClient, owner: string, id?: string) {
  const { rows } = await client.query<{
    id: string; title: string; name: string; version: string; category: string
    visibility: 'team' | 'personal'; status: string; updatedAt: string; passageCount: number
    source: string | null; reviewStatus: string | null; error: string | null
    attachedFile: { fileName: string; mediaType: string; size: number; updatedAt: string } | null
  }>(
    `WITH docs AS (
       SELECT d.document_id AS id, COALESCE(u.name,d.title) AS title, d.version, d.category,
         CASE WHEN d.owner_session IS NULL THEN 'team' ELSE 'personal' END AS visibility,
         d.owner_session, d.source, d.status AS review_status, 'ready' AS status,
         COALESCE(u.updated_at,'') AS updated_at, NULL::text AS error,
         (SELECT count(*) FROM knowledge_passages p WHERE p.document_id=d.document_id AND p.version=d.version) AS amount
       FROM knowledge_documents d LEFT JOIN personal_knowledge_uploads u ON u.id=d.document_id
         AND u.owner=d.owner_session AND u.status='ready'
       WHERE ${visible} AND ($2::text IS NULL OR d.document_id=$2)
       UNION ALL
       SELECT id, name, '1', 'policy', 'personal', owner, NULL, NULL, status, updated_at, error, passage_count
       FROM personal_knowledge_uploads WHERE owner=$1 AND status IN ('processing','failed') AND ($2::text IS NULL OR id=$2)
     )
     SELECT d.id, d.title, d.title AS name, d.version, d.category, d.visibility, d.status,
       d.updated_at AS "updatedAt", d.amount::int AS "passageCount", d.source, d.review_status AS "reviewStatus", d.error,
       CASE WHEN f.document_id IS NOT NULL THEN json_build_object('fileName', f.file_name, 'mediaType', f.media_type,
         'size', f.size, 'updatedAt', f.updated_at) END AS "attachedFile"
     FROM docs d LEFT JOIN ${currentFiles} f ON f.document_id=d.id AND d.status='ready'
       AND f.owner_session IS NOT DISTINCT FROM d.owner_session
     ORDER BY d.category='leader_script', d.updated_at DESC, d.title, d.id`, [owner, id ?? null],
  )
  const active = await liveSources(client, rows, row => ({ ...row, documentId: row.id }))
  return active.map(({ source, reviewStatus, error, attachedFile, ...doc }) => ({
    ...doc, ...(error ? { error } : {}), ...(doc.status === 'ready' ? { downloadable: true } : {}),
    ...(attachedFile ? { attachedFile } : {}),
    ...(doc.visibility === 'team' || doc.category === 'leader_script' ? { source, reviewStatus } : {}),
  }))
}

export function registerDocumentRoutes(
  app: FastifyInstance, pool: Pool, schema: string, requireOwner: (req: FastifyRequest) => Promise<string>,
  store: PostgresRehearsalHandle,
  requireAccount: (request: FastifyRequest) => Promise<AccountSession>,
  canonicalSearch: (request: FastifyRequest, query: string) => Promise<unknown[]>,
) {
  validateSchemaName(schema)
  if (process.env.NODE_ENV === 'production' && !profile.production) throw new Error('Document rehearsal disabled in production')
  async function read<T>(work: (client: PoolClient) => Promise<T>) {
    const client = await pool.connect()
    let discard = false
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query(`SET LOCAL search_path TO "${schema}", pg_temp`)
      const target = await client.query(
        `SELECT 1 WHERE current_schema() = $1 AND ${targetSql}`, [schema],
      )
      if (!target.rowCount) throw new Error('Invalid document rehearsal target')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally {
      client.release(discard)
    }
  }

  const transaction = workspaceTransaction(store, schema)
  async function fileOwner(client: PoolClient, actor: AccountSession, id: string) {
    if (!identifier.test(id)) throw missing()
    let owner: string | null = null
    if (isLinkedKnowledgeId(id)) {
      if (!store.team?.fileDocuments(id).length) throw missing()
    } else {
      const doc = await client.query<{ owner_session: string | null }>(
        `SELECT d.owner_session FROM knowledge_documents d WHERE ${visible} AND d.document_id=$2 FOR SHARE`,
        [actor.ownerId, id])
      if (doc.rows[0]) owner = doc.rows[0].owner_session
      else {
        const canonical = await client.query(`SELECT id FROM canonical_documents
          WHERE id=$1 AND active=1 AND withdrawn=0
          AND NOT EXISTS (SELECT 1 FROM knowledge_documents WHERE document_id=$1) FOR SHARE`, [id])
        if (!canonical.rowCount) throw missing()
      }
    }
    if (owner === null && actor.user.role !== 'leader') {
      throw new RequestError(403, 'FORBIDDEN', '仅 Leader 可管理团队资料原件。')
    }
    return owner
  }
  app.post<{ Params: { id: string } }>('/api/knowledge/documents/:id/retry', async request =>
    store.personal.retryUpload(await requireOwner(request), request.params.id))

  type FileRequest = { Params: { documentId: string }; Querystring: { fileName?: string; expectedVersion?: string } }
  app.post<FileRequest>('/api/knowledge/documents/:documentId/file', {
    bodyLimit: knowledgeFileLimit,
    async onRequest(request) {
      const actor = await requireAccount(request)
      await transaction(client => fileOwner(client, actor, request.params.documentId))
      if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') {
        throw new RequestError(400, 'INVALID_FILE', '请使用 application/octet-stream 上传原件。')
      }
    },
    errorHandler(error) {
      if (error instanceof Error && 'statusCode' in error && error.statusCode === 413) throw fileTooLarge()
      throw error
    },
  }, async request => {
    const actor = await requireAccount(request)
    const { documentId } = request.params
    const { bytes, ...meta } = validateKnowledgeFile(request.query.fileName, request.body)
    return transaction(async client => {
      const owner = await fileOwner(client, actor, documentId)
      const updatedAt = new Date().toISOString()
      await saveBoundFile(client, documentId, owner, { ...meta, updatedAt }, bytes, request.query.expectedVersion, store.team)
      return { documentId, attachedFile: { ...meta, updatedAt } }
    })
  })
  app.delete<FileRequest>('/api/knowledge/documents/:documentId/file', async request => {
    const actor = await requireAccount(request)
    const { documentId } = request.params
    return transaction(async client => {
      const owner = await fileOwner(client, actor, documentId)
      await client.query('DELETE FROM knowledge_files WHERE document_id=$1 AND owner_session IS NOT DISTINCT FROM $2',
        [documentId, owner])
      return { removed: true, documentId }
    })
  })

  app.get<{ Querystring: { view?: string } }>('/api/knowledge/documents', async request => {
    const owner = await requireOwner(request)
    const { view } = request.query
    if (view !== undefined && view !== 'all' && view !== 'personal') throw invalid()
    const docs = [...await read(client => documents(client, owner)), ...(store.team?.list().map(doc => ({ ...doc, downloadable: true })) ?? [])]
    return { documents: view === 'personal' ? docs.filter(doc => doc.visibility === 'personal') : docs }
  })

  app.get<{ Params: { id: string }; Querystring: { version?: string } }>('/api/knowledge/documents/:id', async request => {
    const owner = await requireOwner(request)
    const { id } = request.params
    if (!identifier.test(id)) throw invalid()
    if (isLinkedKnowledgeId(id)) {
      const detail = store.team?.detail(id, request.query.version)
      if (!detail) throw missing()
      return { ...detail, downloadable: true }
    }
    return read(async client => {
      const [doc] = await documents(client, owner, id)
      if (!doc || (request.query.version !== undefined && request.query.version !== doc.version)) throw missing()
      if (doc.status !== 'ready') return { ...doc, passages: [] }
      const { rows } = await client.query<PassageRow>(
        `SELECT ${fields} FROM knowledge_documents d JOIN knowledge_passages p
         ON p.document_id=d.document_id AND p.version=d.version
         WHERE ${visible} AND d.document_id=$2 AND d.version=$3 ORDER BY p.row_id`, [owner, id, doc.version],
      )
      if (doc.category === 'leader_script') {
        const script = await client.query(`SELECT d.markdown FROM knowledge_documents d
          WHERE ${visible} AND d.document_id=$2 AND d.version=$3`, [owner, id, doc.version])
        return { ...doc, markdown: script.rows[0]?.markdown, passages: rows.map(passage) }
      }
      return { ...doc, passages: rows.map(passage) }
    })
  })

  app.get<{ Params: { documentId: string }; Querystring: { format?: string } }>(
    '/api/knowledge/:documentId/download', async (request, reply) => {
      const owner = await requireOwner(request)
      const id = request.params.documentId
      if (!identifier.test(id)) throw missing()
      const format = request.query.format
      if (format !== undefined && format !== 'markdown') throw invalid()
      if (isLinkedKnowledgeId(id)) {
        const markdown = store.team?.downloadMarkdown(id)
        const title = store.team?.detail(id)?.title
        if (markdown === undefined || !title) throw missing()
        if (!format) {
          const binding = linkedBinding(store.team, id)
          const original = await read(client => client.query(
            'SELECT file_name,bytes FROM knowledge_files WHERE document_id=$1 AND owner_session IS NULL AND body_version=$2 AND body_digest=$3',
            [id, binding?.version, binding?.digest]))
          if (original.rows[0]) {
            const file = validateKnowledgeFile(original.rows[0].file_name, original.rows[0].bytes)
            return reply.type(file.mediaType).header('X-Content-Type-Options', 'nosniff')
              .header('Content-Disposition', attachmentDisposition(file.fileName)).send(file.bytes)
          }
        }
        return reply.type("text/markdown; charset=utf-8").header("X-Content-Type-Options", "nosniff")
          .header("Content-Disposition", attachmentDisposition(markdownFileName(title))).send(Buffer.from(markdown))
      }
      const file = await read(async client => {
        const { rows } = await client.query(
          `WITH target AS (
             SELECT d.title,d.markdown,d.owner_session,d.version,d.category,d.source,false AS canonical FROM knowledge_documents d
             WHERE ${visible} AND d.document_id=$2
             UNION ALL SELECT title,markdown,NULL,'','canonical',NULL,true FROM canonical_documents
             WHERE id=$2 AND active=1 AND withdrawn=0
               AND NOT EXISTS (SELECT 1 FROM knowledge_documents WHERE document_id=$2)
           )
           SELECT t.*,f.file_name,f.bytes FROM target t LEFT JOIN ${currentFiles} f
             ON f.document_id=$2 AND f.owner_session IS NOT DISTINCT FROM t.owner_session AND $3::boolean`,
          [owner, id, format === undefined],
        )
        const row = rows[0]
        if (!row || rows.length !== 1) throw missing()
        if (!row.canonical && !row.owner_session && !(await liveSources(client, [row], item => ({
          documentId: id, version: item.version, category: item.category, source: item.source,
        }))).length) throw missing()
        if (row.bytes) return validateKnowledgeFile(row.file_name, row.bytes)
        let markdown = row.markdown as string
        if (row.canonical) {
          const body = markdown.trim()
          markdown = body.startsWith('# ') ? body + '\n' : '# ' + row.title + '\n\n' + body + '\n'
        }
        return { fileName: markdownFileName(row.title), mediaType: 'text/markdown; charset=utf-8', bytes: Buffer.from(markdown) }
      })
      return reply.type(file.mediaType).header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', attachmentDisposition(file.fileName)).send(Buffer.from(file.bytes))
    },
  )

  app.get<{ Querystring: { q?: string; scope?: string } }>('/api/knowledge/search', async request => {
    const owner = await requireOwner(request)
    const { q, scope } = request.query
    if (typeof q !== 'string' || !q.trim() || q.length > 500) throw invalid()
    if (scope === 'personal') return { matches: await read(client => scopedSearch(client, owner, q.trim(), scope)) }
    if (scope === 'canonical') {
      const canonical = await canonicalSearch(request, q.trim())
      const scripts = await read(client => scopedSearch(client, owner, q.trim(), scope))
      return { matches: [...canonical, ...scripts] }
    }
    if (scope !== undefined && scope !== 'all') throw invalid()
    const { passages } = await store.search(owner, q.trim())
    return { matches: passages }
  })
}
