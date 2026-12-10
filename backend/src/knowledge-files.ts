import { extname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { knowledgeDownloadUrl, knowledgeFileMediaTypes as mediaTypes, RequestError, type DownloadableFile } from './contracts.js'
import type { KnowledgeFileDocument } from './knowledge.js'

export const knowledgeFileLimit = 20 * 1024 * 1024
const markdownType = mediaTypes['.md']

export type AttachedFileMeta = { fileName: string; mediaType: string; size: number; updatedAt: string }
const metaFields = 'file_name AS fileName, media_type AS mediaType, size, updated_at AS updatedAt'
const visible = '(owner_session IS NULL OR owner_session = ?)'

export function fileTooLarge() {
  return new RequestError(413, 'FILE_TOO_LARGE', '原件不能超过 20 MiB。')
}

function invalidFile(message: string) {
  return new RequestError(400, 'INVALID_FILE', message)
}

export function validateKnowledgeFile(name: unknown, bytes: unknown) {
  if (typeof name !== 'string' || /[\\/:*?"<>|\p{Cc}]/u.test(name) || name.includes('..')) {
    throw invalidFile('原件文件名无效。')
  }
  const fileName = name.trim()
  if (!fileName || fileName.length > 180 || /[\uD800-\uDFFF]/u.test(fileName)) throw invalidFile('原件文件名无效。')
  const extension = extname(fileName).toLowerCase()
  if (!Object.hasOwn(mediaTypes, extension)) throw invalidFile('请选择 PDF、DOCX、XLSX、MD 或 TXT 原件。')
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw invalidFile('请选择非空的原件。')
  if (bytes.length > knowledgeFileLimit) throw fileTooLarge()

  const header = extension === '.pdf' ? Buffer.from('%PDF-') :
    extension === '.docx' || extension === '.xlsx' ? Buffer.of(0x50, 0x4b, 0x03, 0x04) : undefined
  if (header) {
    if (!header.every((byte, index) => bytes[index] === byte)) throw invalidFile('原件内容与文件类型不符。')
  } else {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw invalidFile('文本原件必须使用 UTF-8 编码。')
    }
  }
  return { fileName, mediaType: mediaTypes[extension as keyof typeof mediaTypes], size: bytes.length, bytes }
}

export function markdownFileName(title: string): string {
  const cleaned = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, ' ').replace(/\.{2,}/gu, ' ')
    .trim().replace(/\.md$/iu, '').replace(/^[.\s]+|[.\s]+$/gu, '').slice(0, 177).replace(/[\uD800-\uDFFF]/gu, '')
  return `${cleaned || 'document'}.md`
}

export function describeDownload(document: KnowledgeFileDocument, attachedFile?: AttachedFileMeta): DownloadableFile {
  const { documentId, title, status, ownerSession, markdownSize } = document
  return {
    documentId, title, status, visibility: ownerSession === null ? 'team' : 'personal',
    fileName: attachedFile?.fileName ?? markdownFileName(title),
    mediaType: attachedFile?.mediaType ?? markdownType, size: attachedFile?.size ?? markdownSize,
    source: attachedFile ? 'attachment' : 'markdown', downloadUrl: knowledgeDownloadUrl(documentId),
  }
}

export function attachmentDisposition(fileName: string) {
  const fallback = fileName.replace(/[^a-z\d._ -]/giu, '_')
  const encoded = encodeURIComponent(fileName).replace(/['()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

export class KnowledgeFileStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_files (
        document_id TEXT PRIMARY KEY NOT NULL, owner_session TEXT, file_name TEXT NOT NULL,
        media_type TEXT NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS knowledge_files_owner ON knowledge_files(owner_session);
    `)
  }

  put(documentId: string, ownerSession: string | null, name: unknown, input: unknown): AttachedFileMeta {
    const { bytes, ...file } = validateKnowledgeFile(name, input)
    const updatedAt = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO knowledge_files (document_id, owner_session, file_name, media_type, size, bytes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (document_id) DO UPDATE SET owner_session = excluded.owner_session, file_name = excluded.file_name,
        media_type = excluded.media_type, size = excluded.size, bytes = excluded.bytes, updated_at = excluded.updated_at
    `).run(documentId, ownerSession, file.fileName, file.mediaType, file.size, bytes, updatedAt)
    return { ...file, updatedAt }
  }

  get(documentId: string, viewerSession?: string) {
    return this.db.prepare(`SELECT ${metaFields}, bytes FROM knowledge_files WHERE document_id = ? AND ${visible}`)
      .get(documentId, viewerSession ?? null) as (AttachedFileMeta & { bytes: Uint8Array }) | undefined
  }

  meta(documentId: string, viewerSession?: string) {
    return this.db.prepare(`SELECT ${metaFields} FROM knowledge_files WHERE document_id = ? AND ${visible}`)
      .get(documentId, viewerSession ?? null) as AttachedFileMeta | undefined
  }

  metaMap(documentIds: string[], viewerSession?: string) {
    const result = new Map<string, AttachedFileMeta>()
    const ids = [...new Set(documentIds)]
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500)
      const rows = this.db.prepare(`
        SELECT document_id AS documentId, ${metaFields} FROM knowledge_files
        WHERE document_id IN (${batch.map(() => '?').join(', ')}) AND ${visible}
      `).all(...batch, viewerSession ?? null) as (AttachedFileMeta & { documentId: string })[]
      for (const { documentId, ...meta } of rows) result.set(documentId, meta)
    }
    return result
  }

  remove(documentId: string) {
    this.db.prepare('DELETE FROM knowledge_files WHERE document_id = ?').run(documentId)
  }
}
