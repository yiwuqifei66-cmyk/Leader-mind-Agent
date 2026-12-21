import type { DatabaseSync } from 'node:sqlite'
import { RequestError } from './contracts.js'
import { isUsableKnowledgePassage, parseMarkdownWithOffsets } from './knowledge.js'
import { digest } from './wiki-auto-sources.js'
import type { WikiPage, WikiSource } from './wiki-store.js'

type Page = Pick<WikiPage, 'sources'>
type Problem = 'missing' | 'changed' | 'ambiguous'
interface TraceSource {
  id: string
  title: string
  version: string
  text: string
  ranges: { start: number; end: number; quote: string; sourceIndex: number; passageId: string }[]
}
export interface WikiTrace {
  status: 'verified' | Problem
  sources: TraceSource[]
}

export const originColumns = [
  'document_id', 'version', 'passage_id', 'source_sha256',
  'origin_id', 'origin_version', 'origin_passage_id', 'origin_sha256',
] as const
export const originKeys = originColumns.filter(name => !name.endsWith('_sha256'))
export const originSchema = 'CREATE TABLE IF NOT EXISTS wiki_origin_links (' +
  originColumns.map(name => name + ' TEXT NOT NULL').join(', ') +
  ', PRIMARY KEY (' + originKeys.join(', ') + '))'

export function ensureWikiTraceSchema(db: DatabaseSync) {
  db.exec(originSchema)
}

function resolve(db: DatabaseSync, key: WikiSource) {
  const row = db.prepare(
    "SELECT d.title, d.source, d.status, d.markdown, d.active, d.withdrawn, p.text, p.section " +
    "FROM knowledge_documents d JOIN knowledge_passages p USING(document_id, version) " +
    "WHERE d.owner_session IS NULL AND d.category='policy' AND d.source_conversation_id IS NULL " +
    "AND d.source_message_id IS NULL AND d.document_id=? AND d.version=? AND p.passage_id=?",
  ).get(key.documentId, key.version, key.passageId)
  if (!row || typeof row.markdown !== 'string') return 'missing'
  if (!row.active || row.withdrawn) return 'changed'
  let parsed
  try { parsed = parseMarkdownWithOffsets(row.markdown) } catch { return 'missing' }
  const { metadata, text, passages, offsets } = parsed
  const index = passages.findIndex(p => p.passageId === key.passageId)
  const passage = passages[index]
  const start = offsets[index]
  if (!passage || start === undefined || metadata.documentId !== key.documentId || metadata.version !== key.version ||
      metadata.title !== row.title || metadata.source !== row.source || metadata.status !== row.status ||
      passage.text !== row.text || passage.section !== row.section ||
      !text.startsWith(passage.text, start)) return 'changed'
  if (!isUsableKnowledgePassage(passage.text)) return 'missing'
  return { metadata, text, start, quote: passage.text, hash: digest(row.markdown) }
}

export function isExcerpt(documentId: string, source: string) {
  return /摘录/u.test(source) || documentId.startsWith('edu-verified-')
}

function origins(key: WikiSource, source: string): WikiSource[] | Problem {
  if (!isExcerpt(key.documentId, source)) return [key]
  const list = /^教务共享资料逐条核对摘录\s*·\s*(.+)$/u.exec(source)?.[1]
  if (!list) return 'missing'
  const items = list.split('、')
  if (new Set(items).size !== items.length) return 'ambiguous'
  const keys: WikiSource[] = []
  for (const item of items) {
    const [, documentId, version, passageId] = /^([^@#\s]+)@([^@#\s]+)#(p[1-9]\d*)$/u.exec(item) ?? []
    if (!documentId || !version || !passageId) return 'missing'
    keys.push({ documentId, version, passageId })
  }
  return keys
}

function inspect(db: DatabaseSync, page: Page, links: string[][], published = false): WikiTrace {
  const fail = (status: Problem): WikiTrace => ({ status, sources: [] })
  if (!page.sources.length) return fail('missing')
  const docs = new Map<string, TraceSource>()
  const pinned = db.prepare('SELECT * FROM wiki_origin_links WHERE document_id=? AND version=? AND passage_id=?')
  for (const [sourceIndex, key] of page.sources.entries()) {
    const source = resolve(db, key)
    if (typeof source === 'string') return fail(source)
    const targets = origins(key, source.metadata.source)
    if (typeof targets === 'string') return fail(targets)
    const from = [key.documentId, key.version, key.passageId]
    const previous = pinned.all(...from)
    if (published && isExcerpt(key.documentId, source.metadata.source) && !previous.length) return fail('missing')
    if (previous.length && previous.length !== targets.length) return fail('changed')
    for (const target of targets) {
      const doc = target === key ? source : resolve(db, target)
      if (typeof doc === 'string') return fail(doc)
      if (target !== key) {
        if (isExcerpt(target.documentId, doc.metadata.source)) return fail('missing')
        if (!db.prepare("SELECT 1 FROM wiki_source_assessments WHERE document_id=? AND version=? AND content_sha256=? AND disposition='reference'")
          .get(target.documentId, target.version, doc.hash)) return fail('changed')
      }
      const link = [...from, source.hash, target.documentId, target.version, target.passageId, doc.hash]
      if (previous.length && !previous.some(row => originColumns.every((name, i) => row[name] === link[i]))) return fail('changed')
      links.push(link)
      const id = JSON.stringify([target.documentId, target.version])
      const item: TraceSource = docs.get(id) ?? {
        id: target.documentId, title: doc.metadata.title, version: target.version, text: doc.text, ranges: [],
      }
      item.ranges.push({ start: doc.start, end: doc.start + doc.quote.length, quote: doc.quote, sourceIndex, passageId: target.passageId })
      docs.set(id, item)
    }
  }
  return { status: 'verified', sources: [...docs.values()] }
}

export function getWikiTrace(db: DatabaseSync, page: Page) {
  return inspect(db, page, [])
}

export function isWikiTraceVerified(db: DatabaseSync, page: Page) {
  return inspect(db, page, [], true).status === 'verified'
}

// Publication can establish a pin. Readers can only validate an existing one.
// Old read-only snapshots without the review tables cannot verify extracts.
export function liveExcerpt(db: DatabaseSync, documentId: string, version: string, passageId?: string) {
  if (db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('wiki_origin_links','wiki_source_assessments')")
    .get()?.n !== 2) return false
  const sources = passageId ? [{ documentId, version, passageId }] :
    db.prepare("SELECT passage_id AS passageId FROM knowledge_passages WHERE document_id=? AND version=?")
      .all(documentId, version).map(row => ({ documentId, version, passageId: String(row.passageId) }))
  return isWikiTraceVerified(db, { sources })
}

// Caller owns the publication transaction. Pins may be added but never overwritten.
export function pinWikiTrace(db: DatabaseSync, page: Page) {
  const links: string[][] = []
  if (inspect(db, page, links).status !== 'verified') {
    throw new RequestError(409, 'WIKI_TRACE_INVALID', '完整原文缺失或已变化，请重新核查。')
  }
  const insert = db.prepare('INSERT INTO wiki_origin_links (' + originColumns.join(',') + ') VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
  for (const link of links) insert.run(...link)
}
