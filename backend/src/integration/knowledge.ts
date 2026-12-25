import type { PoolClient } from 'pg'
import { isUsableKnowledgePassage } from '../knowledge.js'
import { buildTsQuery } from '../postgres/search.js'

export type DocumentGrant = { documentId: string; version: string }
export type DocumentInfo = DocumentGrant & { title: string }
export type Passage = { passageId: string; section: string; text: string }
export type Match = DocumentInfo & Passage

export interface KnowledgeReader {
  list(): Promise<DocumentInfo[]>
  read(id: string, passageId?: string): Promise<Match[]>
  search(query: string, limit: number): Promise<Match[]>
}

export type ReaderFactory = (documents: DocumentGrant[]) => KnowledgeReader
type Transaction = <T>(action: (client: PoolClient) => Promise<T>) => Promise<T>

// Only the exact released revision is shared. A new revision requires an explicit grant.
const allowed = `
  FROM knowledge_documents d
  JOIN unnest($1::text[], $2::text[]) AS permit(id, revision)
    ON d.document_id = permit.id AND d.version = permit.revision
  JOIN knowledge_passages p ON p.document_id = d.document_id AND p.version = d.version`
const visible = `
  d.active = 1 AND d.withdrawn = 0 AND d.status = 'reviewed'
  AND d.owner_session IS NULL AND d.category IN ('policy', 'leader_script')
  AND d.document_id NOT LIKE 'linked-team.%'`
const columns = `d.document_id AS "documentId", d.version, d.title,
  p.passage_id AS "passageId", p.section, p.text`

export function postgresReader(transaction: Transaction): ReaderFactory {
  return documents => {
    const grants = [documents.map(d => d.documentId), documents.map(d => d.version)]
    return {
      list: () => transaction(async client => {
        const { rows } = await client.query<DocumentInfo & { text: string }>(
          `SELECT d.document_id AS "documentId", d.version, d.title, p.text
           ${allowed} WHERE ${visible} ORDER BY d.document_id, p.row_id`, grants)
        const docs = new Map<string, DocumentInfo>()
        for (const { documentId, version, title, text } of rows) {
          if (isUsableKnowledgePassage(text)) docs.set(documentId, { documentId, version, title })
        }
        return [...docs.values()]
      }),
      read: (id, passageId) => transaction(async client => {
        const { rows } = await client.query<Match>(
          `SELECT ${columns} ${allowed} WHERE ${visible} AND d.document_id = $3
           AND ($4::text IS NULL OR p.passage_id = $4) ORDER BY p.row_id`,
          [...grants, id, passageId ?? null])
        return rows.filter(row => isUsableKnowledgePassage(row.text))
      }),
      search: (query, limit) => transaction(async client => {
        const terms = buildTsQuery(query, 500)
        if (!terms) return []
        const matches: Match[] = []
        const batch = 24
        for (let offset = 0; matches.length < limit; offset += batch) {
          const { rows } = await client.query<Match>(
            `SELECT ${columns} ${allowed}
             JOIN knowledge_search s ON p.row_id = s.row_id
             WHERE ${visible} AND s.search_vector @@ to_tsquery('simple', $3)
             ORDER BY ts_rank(ARRAY[0.0,0.25,0.5,0.75]::float4[], s.search_vector,
               to_tsquery('simple', $3)) DESC, p.row_id LIMIT $4 OFFSET $5`,
            [...grants, terms, batch, offset])
          matches.push(...rows.filter(row => isUsableKnowledgePassage(row.text)))
          if (rows.length < batch) break
        }
        return matches.slice(0, limit)
      }),
    }
  }
}
