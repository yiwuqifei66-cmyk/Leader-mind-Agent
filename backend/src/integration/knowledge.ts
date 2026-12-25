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

// Reserved synthetic document for partner onboarding. This reader never opens a database connection.
export const demoDocument = { documentId: 'integration-demo', version: '1', title: '联调样例 · 续班沟通' }
const example = {
  ...demoDocument, passageId: 'p1', section: '需求确认',
  text: '【虚构联调样例】续班沟通时，先确认家长最关心的学习目标，再结合课堂反馈讨论下一阶段计划。',
}
const demoReader: KnowledgeReader = {
  list: async () => [demoDocument],
  read: async (id, passageId) => id === demoDocument.documentId && (!passageId || passageId === example.passageId)
    ? [example] : [],
  search: async query => query.split(/\s+/u).some(word =>
    [example.title, example.section, example.text].some(value => value.includes(word))) ? [example] : [],
}

export function postgresReader(transaction: Transaction): ReaderFactory {
  return documents => {
    if (documents.some(doc => doc.documentId === demoDocument.documentId)) {
      if (documents.length !== 1 || documents[0]?.version !== demoDocument.version) {
        throw new Error('Demo document must be granted alone at its pinned version.')
      }
      return demoReader
    }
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
