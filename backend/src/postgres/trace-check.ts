import { DatabaseSync } from 'node:sqlite'
import type { Client, PoolClient } from 'pg'
import { KnowledgeStore } from '../knowledge.js'
import { WikiStore, type WikiSource } from '../wiki-store.js'
import { isExcerpt, isWikiTraceVerified, liveExcerpt, originColumns } from '../wiki-trace.js'

type Reader = Client | PoolClient
type Key = { documentId: string; version: string; passageId?: string }
type Source = Key & { source?: string | null; category?: string; visibility?: string }

// Copy only the selected shared policies and their pinned originals. Each check
// uses the caller's transaction. Final publication also locks every input row.
async function withTrace<T>(client: Reader, keys: Key[], lock: boolean, check: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(':memory:')
  try {
    new KnowledgeStore(db)
    new WikiStore(db)
    const refs = new Map<string, { id: string; v: string }>()
    const add = (id: string, v: string) => refs.set(JSON.stringify([id, v]), { id, v })
    for (const key of keys) add(key.documentId, key.version)
    const selected = 'jsonb_to_recordset($1::jsonb) AS requested(id text,v text)'
    const found = await client.query("SELECT to_regclass('wiki_origin_links') AS links")
    if (found.rows[0]?.links) {
      const pins = await client.query(`SELECT ${originColumns.map(c => 'l.' + c).join(',')}
        FROM wiki_origin_links l JOIN ${selected} ON l.document_id=requested.id AND l.version=requested.v
        ${lock ? 'FOR SHARE OF l' : ''}`, [JSON.stringify([...refs.values()])])
      const pin = db.prepare('INSERT INTO wiki_origin_links (' + originColumns.join(',') + ') VALUES (?,?,?,?,?,?,?,?)')
      for (const row of pins.rows) {
        pin.run(...originColumns.map(name => row[name]))
        add(row.origin_id, row.origin_version)
      }
    }
    const ids = [JSON.stringify([...refs.values()])]
    const shared = `JOIN ${selected} ON d.document_id=requested.id AND d.version=requested.v
      WHERE d.owner_session IS NULL AND d.category='policy' AND d.source_conversation_id IS NULL AND d.source_message_id IS NULL`
    const docs = await client.query(`SELECT d.document_id, d.version, title, source, status, markdown, active, withdrawn
      FROM knowledge_documents d ${shared} ${lock ? 'FOR SHARE OF d' : ''}`, ids)
    const insert = db.prepare(`INSERT INTO knowledge_documents
      (document_id,version,title,source,status,markdown,active,withdrawn) VALUES (?,?,?,?,?,?,?,?)`)
    for (const d of docs.rows) insert.run(d.document_id, d.version, d.title, d.source, d.status, d.markdown, Number(d.active), Number(d.withdrawn))
    const passages = await client.query(`SELECT p.document_id,p.version,p.passage_id,p.section,p.text
      FROM knowledge_passages p JOIN knowledge_documents d USING (document_id,version) ${shared}
      ${lock ? 'FOR SHARE OF p' : ''}`, ids)
    const index = db.prepare('INSERT INTO knowledge_passages (document_id,version,passage_id,section,text) VALUES (?,?,?,?,?)')
    for (const p of passages.rows) index.run(p.document_id, p.version, p.passage_id, p.section, p.text)
    const assessments = await client.query(`SELECT a.document_id,a.version,content_sha256,disposition,note,assessed_at
      FROM wiki_source_assessments a JOIN ${selected} ON a.document_id=requested.id AND a.version=requested.v
      ${lock ? 'FOR SHARE OF a' : ''}`, ids)
    const assess = db.prepare('INSERT INTO wiki_source_assessments VALUES (?,?,?,?,?,?)')
    for (const a of assessments.rows) assess.run(a.document_id, a.version, a.content_sha256, a.disposition, a.note, a.assessed_at)
    return check(db)
  } finally {
    db.close()
  }
}

export async function liveSources<T>(client: Reader, rows: T[], describe: (row: T) => Source, lock = false) {
  const selected = new Map<T, Source>()
  for (const row of rows) {
    const source = describe(row)
    if (source.visibility !== 'personal' && source.category !== 'leader_script' &&
        isExcerpt(source.documentId, source.source ?? '')) selected.set(row, source)
  }
  if (!selected.size) return rows
  return withTrace(client, [...selected.values()], lock, db => rows.filter(row => {
    const key = selected.get(row)
    return !key || liveExcerpt(db, key.documentId, key.version, key.passageId)
  }))
}

export async function verifiedWikiVersions(client: Reader) {
  const result = new Map<string, number>()
  const refs = await client.query<WikiSource & { id: string; published: string }>(`
    SELECT p.page_id AS id, p.current_version AS published, s.document_id AS "documentId",
           s.source_version AS version, s.passage_id AS "passageId"
    FROM wiki_pages p JOIN wiki_sources s ON s.page_id=p.page_id AND s.version=p.current_version
    ORDER BY p.page_id, s.position`)
  if (!refs.rows.length) return result
  const pages = new Map<string, { version: number; sources: WikiSource[] }>()
  for (const { id, published, ...source } of refs.rows) {
    const page = pages.get(id) ?? { version: Number(published), sources: [] }
    page.sources.push(source)
    pages.set(id, page)
  }
  return withTrace(client, refs.rows, false, db => {
    for (const [id, page] of pages) {
      if (isWikiTraceVerified(db, page)) result.set(id, page.version)
    }
    return result
  })
}
