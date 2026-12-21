import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { RequestError, type KnowledgeCategory } from './contracts.js'
import { writeTransaction } from './database.js'
import type { KnowledgeFileStore } from './knowledge-files.js'
import type { KnowledgeStore } from './knowledge.js'
import { notFound } from './workbench-store.js'

export const documentLimit = 256 * 1024
type Upload = { id: string; owner: string; name: string; bytes: Uint8Array; status: 'processing' | 'ready' | 'failed';
  updatedAt: string; error: string | null; passageCount: number }
type PublishedDocument = { id: string; title: string; name: string; version: string; source: string; passageCount: number;
  reviewStatus: 'sample' | 'reviewed'; category: KnowledgeCategory; visibility: 'personal' | 'team' }
const uploadSummaryFields = 'id, name, status, updated_at AS updatedAt, error, passage_count AS passageCount'
const uploadFields = `${uploadSummaryFields}, owner, bytes`
const publishedDocuments = `
  SELECT d.document_id AS id, d.title, d.title AS name, d.version, d.source, d.status AS reviewStatus, d.category,
    CASE WHEN d.owner_session IS NULL THEN 'team' ELSE 'personal' END AS visibility,
    COUNT(p.row_id) AS passageCount
  FROM knowledge_documents d LEFT JOIN knowledge_passages p ON p.document_id = d.document_id AND p.version = d.version
  WHERE d.active = 1 AND d.withdrawn = 0
    AND (d.owner_session IS NULL OR (d.category = 'leader_script' AND d.owner_session = ?))
`

function describePublished(doc: PublishedDocument) {
  return { ...doc, status: 'ready' as const, updatedAt: '' }
}

function describe(upload: Omit<Upload, 'bytes' | 'owner'>) {
  const { id, name, status, updatedAt, error, passageCount } = upload
  return { id, title: name, name, status, updatedAt, passageCount, visibility: 'personal' as const, category: 'policy' as const,
    version: '1', ...(error ? { error } : {}) }
}

export class PersonalKnowledge {
  constructor(private readonly db: DatabaseSync, private readonly knowledge: KnowledgeStore,
    private readonly files: KnowledgeFileStore) {
    db.exec(`CREATE TABLE IF NOT EXISTS personal_knowledge_uploads (
      id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL REFERENCES sessions(id),
      name TEXT NOT NULL, bytes BLOB NOT NULL, fingerprint TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('processing', 'ready', 'failed')),
      updated_at TEXT NOT NULL, error TEXT, passage_count INTEGER NOT NULL DEFAULT 0,
      UNIQUE(owner, name, fingerprint)
    )`)
  }

  list(owner: string) {
    const personal = this.db.prepare(`
      SELECT ${uploadSummaryFields}
      FROM personal_knowledge_uploads WHERE owner = ? ORDER BY updated_at DESC, id
    `).all(owner) as Omit<Upload, 'owner' | 'bytes'>[]
    const published = (this.db.prepare(`
      ${publishedDocuments} GROUP BY d.document_id, d.version ORDER BY d.category = 'leader_script', d.title
    `).all(owner) as PublishedDocument[]).filter(row => this.knowledge.isCurrent(row.id, row.version)).map(describePublished)
    return [...personal.map(describe), ...published]
  }

  detail(owner: string, id: string) {
    const upload = this.db.prepare(`SELECT ${uploadSummaryFields} FROM personal_knowledge_uploads WHERE id = ? AND owner = ?`)
      .get(id, owner) as Omit<Upload, 'owner' | 'bytes'> | undefined
    const published = upload ? undefined : this.db.prepare(`${publishedDocuments} AND d.document_id = ?
      GROUP BY d.document_id, d.version ORDER BY d.category = 'leader_script', d.title LIMIT 1`)
      .get(owner, id) as PublishedDocument | undefined
    const document = upload ? describe(upload) : published && describePublished(published)
    if (!document || (published && !this.knowledge.isCurrent(id, published.version))) throw notFound()
    if (document.status !== 'ready') return { ...document, passages: [] }
    const passages = this.db.prepare(`
      SELECT passage_id AS passageId FROM knowledge_passages WHERE document_id = ? AND version = ? ORDER BY row_id
    `).all(id, String(document.version))
    const original = document.category === 'leader_script' ? this.db.prepare(`
      SELECT markdown FROM knowledge_documents WHERE document_id = ? AND version = ? AND active = 1 AND withdrawn = 0
        AND (owner_session IS NULL OR owner_session = ?)
    `).get(id, document.version, owner) : undefined
    return { ...document, ...(original ? { markdown: original.markdown as string } : {}), passages: passages.flatMap(({ passageId }) => {
      const passage = this.knowledge.preview(id, String(document.version), String(passageId), owner)
      return passage ? [passage] : []
    }) }
  }

  upload(owner: string, name: unknown, bytes: unknown) {
    if (typeof name !== 'string' || name.length > 160 || /[\\/\x00-\x1f\x7f]/u.test(name)
      || !/\.(md|markdown|txt)$/iu.test(name.trim()) || !Buffer.isBuffer(bytes)
      || !bytes.length || bytes.length > documentLimit) {
      throw new RequestError(400, 'INVALID_INPUT', '请选择 256 KiB 以内的 Markdown 或 TXT 文件。')
    }
    const fingerprint = createHash('sha256').update(bytes).digest('hex')
    const existing = this.db.prepare(`SELECT ${uploadFields} FROM personal_knowledge_uploads
      WHERE owner = ? AND name = ? AND fingerprint = ?`).get(owner, name.trim(), fingerprint) as Upload | undefined
    if (existing) return describe(existing)
    const id = `personal-${randomUUID()}`
    this.db.prepare(`INSERT INTO personal_knowledge_uploads(id, owner, name, bytes, fingerprint, status, updated_at)
      VALUES (?, ?, ?, ?, ?, 'processing', ?)`).run(id, owner, name.trim(), bytes, fingerprint, new Date().toISOString())
    return this.process(this.owned(owner, id))
  }

  retry(owner: string, id: string) {
    const upload = this.owned(owner, id)
    return upload.status === 'ready' ? describe(upload) : this.process(upload)
  }

  recover() {
    for (const upload of this.db.prepare(`SELECT ${uploadFields} FROM personal_knowledge_uploads
      WHERE status = 'processing'`).all() as Upload[]) this.process(upload)
  }

  remove(owner: string, id: string) {
    return writeTransaction(this.db, () => {
      const script = this.db.prepare(`SELECT version FROM knowledge_documents WHERE document_id = ?
        AND owner_session = ? AND category = 'leader_script' AND active = 1`).get(id, owner)
      if (typeof script?.version === 'string') {
        this.knowledge.withdraw(id, script.version)
        this.files.remove(id)
        return { ok: true }
      }
      this.owned(owner, id)
      this.files.remove(id)
      this.db.prepare('DELETE FROM knowledge_search WHERE rowid IN (SELECT row_id FROM knowledge_passages WHERE document_id = ?)')
        .run(id)
      this.db.prepare('DELETE FROM knowledge_passages WHERE document_id = ?').run(id)
      this.db.prepare('DELETE FROM knowledge_documents WHERE document_id = ? AND owner_session = ?').run(id, owner)
      this.db.prepare('DELETE FROM personal_knowledge_uploads WHERE id = ? AND owner = ?').run(id, owner)
      return { ok: true }
    })
  }

  private owned(owner: string, id: string): Upload {
    const doc = this.db.prepare(`SELECT ${uploadFields} FROM personal_knowledge_uploads WHERE id = ? AND owner = ?`)
      .get(id, owner) as Upload | undefined
    if (!doc) throw notFound()
    return doc
  }

  private process(upload: Upload) {
    let count = 0
    let error: string | null = null
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(upload.bytes)
      count = this.knowledge.importPersonal(upload.owner, upload.id, upload.name, text).passageCount
    } catch {
      error = '无法导入此文件。请确认它是 UTF-8 编码且含可读取的正文。'
    }
    this.db.prepare(`UPDATE personal_knowledge_uploads SET status = ?, updated_at = ?, error = ?, passage_count = ?
      WHERE id = ? AND owner = ?`).run(error ? 'failed' : 'ready', new Date().toISOString(), error, count, upload.id, upload.owner)
    return describe(this.owned(upload.owner, upload.id))
  }
}
