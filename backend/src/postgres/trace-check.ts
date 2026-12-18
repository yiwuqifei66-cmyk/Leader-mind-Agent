import { DatabaseSync } from 'node:sqlite'
import type { Client, PoolClient } from 'pg'
import { KnowledgeStore } from '../knowledge.js'
import { WikiStore, type WikiSource } from '../wiki-store.js'
import { isWikiTraceVerified } from '../wiki-trace.js'
import { loadOriginLinks } from './wiki-review.js'

// Reuse the approval rules in the caller's transaction. Never project conversations,
// accounts, private documents or draft content into the search evaluator.
export async function verifiedWikiVersions(client: Client | PoolClient) {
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
  const db = new DatabaseSync(':memory:')
  try {
    new KnowledgeStore(db)
    new WikiStore(db)
    const shared = "d.owner_session IS NULL AND d.category='policy' AND d.source_conversation_id IS NULL AND d.source_message_id IS NULL"
    const docs = await client.query(`SELECT document_id, version, title, source, status, markdown, active, withdrawn
      FROM knowledge_documents d WHERE ${shared}`)
    const insert = db.prepare(`INSERT INTO knowledge_documents
      (document_id,version,title,source,status,markdown,active,withdrawn) VALUES (?,?,?,?,?,?,?,?)`)
    for (const d of docs.rows) insert.run(d.document_id, d.version, d.title, d.source, d.status, d.markdown, d.active, d.withdrawn)
    const passages = await client.query(`SELECT p.document_id,p.version,p.passage_id,p.section,p.text
      FROM knowledge_passages p JOIN knowledge_documents d USING (document_id,version) WHERE ${shared}`)
    const add = db.prepare('INSERT INTO knowledge_passages (document_id,version,passage_id,section,text) VALUES (?,?,?,?,?)')
    for (const p of passages.rows) add.run(p.document_id, p.version, p.passage_id, p.section, p.text)
    const assessments = await client.query('SELECT document_id,version,content_sha256,disposition,note,assessed_at FROM wiki_source_assessments')
    const assess = db.prepare('INSERT INTO wiki_source_assessments VALUES (?,?,?,?,?,?)')
    for (const a of assessments.rows) assess.run(a.document_id, a.version, a.content_sha256, a.disposition, a.note, a.assessed_at)
    await loadOriginLinks(client, db)
    for (const [id, page] of pages) {
      if (isWikiTraceVerified(db, page)) result.set(id, page.version)
    }
    return result
  } finally {
    db.close()
  }
}
