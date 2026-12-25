import { currentFiles } from './file-bindings.js'
import { linkedBinding } from '../knowledge-files.js'
import { liveSources } from './trace-check.js'
import type { Pool, PoolClient } from 'pg'
import type { Citation, DownloadableFile, KnowledgeTopic, Run } from '../contracts.js'
import {
  capKnowledgeCatalog, decodeScope, documentPassageLimit, isUsableKnowledgePassage,
  type KnowledgeCatalogEntry, type KnowledgeFileDocument, type KnowledgePassage,
} from '../knowledge.js'
import { describeDownload, type AttachedFileMeta } from '../knowledge-files.js'
import { isLinkedKnowledgeId, type TeamKnowledge } from '../team-knowledge.js'
import { validateSchemaName } from './migration.js'

type Link = {
  documentId: string
  canonicalDocumentId: string
  canonicalTitle: string
  canonicalSection?: string
  canonicalTopic: KnowledgeTopic
}
type FileRow = KnowledgeFileDocument & { source: string | null; category: string; version: string; attached: AttachedFileMeta | null }
const visible = `d.active=1 AND d.withdrawn=0 AND (d.owner_session IS NULL OR
  (d.owner_session=$1 AND (d.category='leader_script' OR EXISTS (
    SELECT 1 FROM personal_knowledge_uploads u WHERE u.owner=$1 AND u.id=d.document_id AND u.status='ready'))))`

export class AgentKnowledge {
  constructor(private readonly pool: Pool, private readonly schema: string, private readonly team?: TeamKnowledge) {
    validateSchemaName(schema)
  }

  private async read<T>(action: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect()
    let discard = false
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query(`SET LOCAL search_path TO "${this.schema}", pg_temp`)
      const result = await action(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally { client.release(discard) }
  }

  catalog(owner: string) {
    return this.read(async client => {
      const { rows } = await client.query<KnowledgeCatalogEntry & { source: string; scopeJson: string | null }>(`
        SELECT d.document_id AS "documentId", d.title, d.version, d.category, d.source, d.status, d.scope_json AS "scopeJson",
          CASE WHEN d.owner_session IS NULL THEN 'team' ELSE 'personal' END AS visibility,
          ARRAY(SELECT left(p.section,100) FROM knowledge_passages p
            WHERE p.document_id=d.document_id AND p.version=d.version
            GROUP BY left(p.section,100) ORDER BY min(p.row_id) LIMIT 8) AS sections
        FROM knowledge_documents d WHERE ${visible}
        ORDER BY d.category='leader_script', d.owner_session IS NULL, d.title, d.document_id LIMIT 64`, [owner])
      const active = await liveSources(client, rows, row => row)
      const local = active.filter(row => !isLinkedKnowledgeId(row.documentId)).map(({ scopeJson, source, ...doc }) =>
        ({ ...doc, ...(scopeJson ? { scope: decodeScope(scopeJson) } : {}) }))
      return capKnowledgeCatalog([...local.filter(doc => doc.category !== 'leader_script'),
        ...(this.team?.catalog() ?? []), ...local.filter(doc => doc.category === 'leader_script')])
    })
  }

  readDocument(owner: string, documentId: string, section?: string) {
    return this.read(async client => {
      const linked = await client.query<{ id: string }>(`SELECT l.retrieval_document_id AS id
        FROM knowledge_canonical_links l JOIN canonical_documents c ON c.id=l.canonical_document_id
        WHERE c.id=$1 AND c.active=1 AND c.withdrawn=0
        ORDER BY l.retrieval_document_id LIKE '%workbook-k%', l.retrieval_document_id`, [documentId])
      for (const id of [documentId, ...linked.rows.map(row => row.id)]) {
        if (isLinkedKnowledgeId(id)) {
          const passages = this.team?.readDocument(id, section)
          if (passages?.length) return passages
          continue
        }
        const { rows } = await client.query<KnowledgePassage & { scopeJson: string | null }>(`
          SELECT d.document_id AS "documentId", d.version, p.passage_id AS "passageId", d.title, p.section,
            d.source, d.status, d.category, p.text, d.scope_json AS "scopeJson",
            CASE WHEN d.owner_session IS NOT NULL THEN 'personal' WHEN d.category='leader_script' THEN 'team' END AS visibility
          FROM knowledge_documents d JOIN knowledge_passages p USING (document_id,version)
          WHERE ${visible} AND d.document_id=$2 AND strpos(lower(p.section),lower($3))>0 ORDER BY p.row_id`,
        [owner, id, section?.trim() ?? ''])
        const hits = (await liveSources(client, rows.filter(hit => isUsableKnowledgePassage(hit.text)), row => row)).slice(0, documentPassageLimit)
        if (hits.length) return hits.map(({ scopeJson, visibility, ...hit }) =>
          ({ ...hit, ...(visibility ? { visibility } : {}), ...(scopeJson ? { scope: decodeScope(scopeJson) } : {}) }))
      }
      return []
    })
  }

  private resources(owner: string, requested?: string[]) {
    return this.read(async client => {
      const { rows: links } = await client.query<Link>(`SELECT l.retrieval_document_id AS "documentId",
        c.id AS "canonicalDocumentId", c.title AS "canonicalTitle", l.anchor_section AS "canonicalSection",
        c.topic AS "canonicalTopic" FROM knowledge_canonical_links l JOIN canonical_documents c ON c.id=l.canonical_document_id
        WHERE c.active=1 AND c.withdrawn=0 AND ($1::text[] IS NULL OR l.retrieval_document_id=ANY($1))`, [requested])
      const ids = requested && [...requested, ...links.map(link => link.canonicalDocumentId)]
      const { rows } = await client.query<FileRow>(`WITH docs AS (
        SELECT d.document_id, d.title, d.status, d.owner_session, d.source, d.category, d.version, octet_length(d.markdown) AS size
        FROM knowledge_documents d WHERE ${visible} AND d.document_id NOT LIKE 'linked-team.%'
        UNION ALL SELECT id,title,status,NULL,NULL,'canonical','',octet_length(markdown) FROM canonical_documents
        WHERE active=1 AND withdrawn=0
      ) SELECT d.document_id AS "documentId",d.title,d.status,d.source,d.category,d.version,d.owner_session AS "ownerSession", d.size AS "markdownSize",
        CASE WHEN f.document_id IS NOT NULL THEN json_build_object('fileName',f.file_name,'mediaType',f.media_type,
          'size',f.size,'updatedAt',f.updated_at) END AS attached
        FROM docs d LEFT JOIN ${currentFiles} f ON f.document_id=d.document_id AND
          f.owner_session IS NOT DISTINCT FROM d.owner_session
        WHERE ($2::text[] IS NULL OR d.document_id=ANY($2)) ORDER BY d.document_id`, [owner, ids])
      const files = new Map<string, DownloadableFile>()
      const active = await liveSources(client, rows.filter(row => row.category !== 'canonical'), row =>
        ({ ...row, visibility: row.ownerSession ? 'personal' : 'team' }))
      for (const doc of [...active, ...rows.filter(row => row.category === 'canonical')]) {
        files.set(doc.documentId, describeDownload(doc, doc.attached ?? undefined))
      }
      if (this.team) {
        const teamDocs = ids ? ids.filter(isLinkedKnowledgeId).flatMap(id => this.team!.fileDocuments(id)) : this.team.fileDocuments()
        const meta = await client.query<AttachedFileMeta & { id: string; version: string; digest: string }>(`SELECT document_id AS id, body_version AS version, body_digest AS digest,
          file_name AS "fileName",media_type AS "mediaType",size::int AS size,updated_at AS "updatedAt"
          FROM knowledge_files WHERE owner_session IS NULL AND document_id=ANY($1::text[])`,
        [teamDocs.map(doc => doc.documentId)])
        for (const doc of teamDocs) {
          const row = meta.rows.find(row => row.id === doc.documentId)
          const bound = row && linkedBinding(this.team, doc.documentId)
          files.set(doc.documentId, describeDownload(doc,
            row && bound && row.version === bound.version && row.digest === bound.digest ? row : undefined))
        }
      }
      return { files, links: new Map(links.map(link => [link.documentId, link])) }
    })
  }

  async fileCatalog(owner: string) {
    const { files, links } = await this.resources(owner)
    return [...files.values()].filter(file => file.visibility === 'personal' || file.source === 'attachment' || !links.has(file.documentId))
  }

  async visibleRun(owner: string, run: Run, retired = new Set<string>()): Promise<Run> {
    if (!run.answer?.citations.length) return run
    const { files: wanted, citations, ...body } = run.answer
    const { files, links } = await this.resources(owner, citations.map(c => c.documentId))
    const allowed = new Set<string>()
    const current = citations.map((original): Citation => {
      const { documentId, version, passageId, title, section, status, category, visibility, highlights } = original
      const citation: Citation = { documentId, version, passageId, title, section, status, category, visibility, highlights }
      if (retired.has(documentId)) return citation
      const file = files.get(documentId)
      if (file) {
        allowed.add(documentId)
        citation.downloadable = true
        if (file.source === 'attachment') citation.fileName = file.fileName
      }
      const link = visibility !== 'personal' && category !== 'leader_script' ? links.get(documentId) : undefined
      if (link) {
        const canonical = files.get(link.canonicalDocumentId)
        citation.canonicalDocumentId = link.canonicalDocumentId
        citation.canonicalTitle = link.canonicalTitle
        citation.canonicalTopic = link.canonicalTopic
        if (link.canonicalSection) citation.canonicalSection = link.canonicalSection
        if (canonical) {
          allowed.add(canonical.documentId)
          citation.canonicalDownloadable = true
          if (canonical.source === 'attachment') citation.canonicalFileName = canonical.fileName
        }
      }
      return citation
    })
    const downloads = [...new Set(wanted?.map(file => file.documentId))].filter(id => allowed.has(id))
      .slice(0, 5).map(id => files.get(id)!)
    const validKey = new Set(current.filter(c => !retired.has(c.documentId)).map(c => `${c.documentId}|${c.version}|${c.passageId}`))
    const segments = body.segments?.map(seg => {
      if (seg.sourceKind !== 'internal_policy') return seg
      if (seg.citations?.length) {
        const stillValid = seg.citations.every(c => validKey.has(`${c.documentId}|${c.version}|${c.passageId}`))
        return stillValid ? seg : { ...seg, verified: false }
      }
      return retired.size ? { ...seg, verified: false } : seg
    })
    return { ...run, answer: { ...body, ...(segments?.length ? { segments } : {}), citations: current, ...(downloads.length ? { files: downloads } : {}) } }
  }
}
