import { liveSources, verifiedWikiVersions } from './trace-check.js'
import type { WikiGuide } from '../wiki-query.js'
import { noticesForReferences } from '../agent/answer.js'
import { profile, targetSql } from './profile.js'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { fitsKnownScope, sameSource } from '../agent/evidence.js'
import type { SearchMatch } from '../agent/retrieval.js'
import { RequestError, type Answer, type SearchConditions, type PassageKey } from '../contracts.js'
import { decodeScope, isUsableKnowledgePassage, type KnowledgePassage } from '../knowledge.js'
import { isLinkedKnowledgeId, type TeamKnowledge } from '../team-knowledge.js'
import { validateSchemaName } from './migration.js'

const notFound = () => new RequestError(404, 'NOT_FOUND', '找不到这条记录。')
const stale = () => new RequestError(409, 'WIKI_CHANGED', '请核实当前适用的制度和引用版本。')

type RunRow = {
  message_row: string
  question: string
  conversation_id: string
  status: string
  sequence: string
  attachment_id: string | null
  answer: string | null
}

// The owner comes from the authenticated session. Neither the question nor the
// source text may be supplied by the caller when publishing an answer.
export class PostgresEvidenceStore {
  constructor(private readonly pool: Pool, private readonly schema: string, private readonly team?: TeamKnowledge) {
    validateSchemaName(schema)
  }

  private async withRun<T>(
    ownerId: string, runId: string, mode: 'write' | 'preview',
    work: (client: PoolClient, run: RunRow) => Promise<T>,
  ): Promise<T> {
    if (process.env.NODE_ENV === 'production' && !profile.production) throw new Error('Rehearsal only')
    const client = await this.pool.connect()
    let discard = false
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL search_path TO "${this.schema}"`)
      const check = await client.query(
        `SELECT 1 WHERE current_schema() = $1 AND ${targetSql}`, [this.schema],
      )
      if (!check.rowCount) throw new Error('Invalid PostgreSQL rehearsal target')
      // A shared lock excludes a concurrent replaceRehearsalPolicy transaction.
      await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', [this.schema])
      const { rows } = await client.query<RunRow>(
        `SELECT m.rowid AS message_row, m.question, m.attachment_id, r.conversation_id, r.status, r.sequence, r.answer
         FROM runs r JOIN conversations c ON c.id = r.conversation_id
         JOIN messages m ON m.id = r.message_id AND m.conversation_id = c.id
         WHERE r.id = $1 AND c.session_id = $2
         ${mode === 'write' ? 'FOR UPDATE OF r' : 'FOR SHARE OF r'} FOR SHARE OF c, m`,
        [runId, ownerId],
      )
      const run = rows[0]
      if (!run) throw notFound()
      if (mode === 'preview' && run.status !== 'completed') throw notFound()
      if (mode === 'write' && run.status !== 'running') {
        throw new RequestError(409, 'RUN_CONFLICT', '这轮回答已结束。')
      }
      const result = await work(client, run)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally {
      client.release(discard)
    }
  }

  private async readPolicy(client: PoolClient, key: PassageKey): Promise<KnowledgePassage> {
    if (isLinkedKnowledgeId(key.documentId)) {
      const passage = this.team?.preview(key.documentId, key.version, key.passageId)
      if (!passage || !this.team?.isCurrentPassage(key.documentId, key.version, key.passageId) ||
        passage.status !== 'reviewed' || passage.category !== 'policy' || passage.visibility !== 'team' ||
        !isUsableKnowledgePassage(passage.text) || !passage.scope?.campus || passage.scope.campus.kind === 'unknown' ||
        !passage.scope.format || passage.scope.format === 'unknown') throw stale()
      return passage
    }
    const { rows } = await client.query<{
      title: string; section: string; source: string; text: string; scope_json: string | null
    }>(
      `SELECT d.title, p.section, d.source, p.text, d.scope_json
       FROM knowledge_documents d JOIN knowledge_passages p
         ON p.document_id = d.document_id AND p.version = d.version
       WHERE d.document_id = $1 AND d.version = $2 AND p.passage_id = $3
         AND d.active = 1 AND d.withdrawn = 0 AND d.owner_session IS NULL
         AND d.status = 'reviewed' AND d.category = 'policy'
       FOR SHARE OF d, p`,
      [key.documentId, key.version, key.passageId],
    )
    const row = rows[0]
    if (!row || !isUsableKnowledgePassage(row.text) ||
        !(await liveSources(client, [{ ...key, source: row.source }], item => item, true)).length) throw stale()
    const scope = row.scope_json ? decodeScope(row.scope_json) : undefined
    if (!scope?.campus || scope.campus.kind === 'unknown' || !scope.format || scope.format === 'unknown') throw stale()
    const passage: KnowledgePassage = {
      documentId: key.documentId, version: key.version, passageId: key.passageId,
      title: row.title, section: row.section, source: row.source, text: row.text,
      status: 'reviewed', category: 'policy', scope,
    }
    return passage
  }

  private async readReference(client: PoolClient, owner: string, key: PassageKey,
    expected?: { status: string; category?: string; visibility?: string }): Promise<KnowledgePassage> {
    if (!expected || (expected.status === 'reviewed' && expected.category !== 'leader_script' &&
        expected.visibility !== 'personal')) return this.readPolicy(client, key)
    if (isLinkedKnowledgeId(key.documentId)) {
      const passage = this.team?.preview(key.documentId, key.version, key.passageId)
      if (!passage || !this.team?.isCurrentPassage(key.documentId, key.version, key.passageId) ||
          passage.status !== expected.status || passage.visibility !== 'team' || !isUsableKnowledgePassage(passage.text)) throw stale()
      return passage
    }
    const { rows } = await client.query(`SELECT d.title,d.source,d.status,d.category,d.scope_json,
        d.owner_session,p.section,p.text FROM knowledge_documents d JOIN knowledge_passages p
        USING(document_id,version)
      WHERE d.document_id=$1 AND d.version=$2 AND p.passage_id=$3 AND d.active=1 AND d.withdrawn=0
        AND (d.owner_session IS NULL OR (d.owner_session=$4 AND (d.category='leader_script' OR
          EXISTS (SELECT 1 FROM personal_knowledge_uploads u WHERE u.id=d.document_id AND u.owner=$4 AND u.status='ready'))))
      FOR SHARE OF d,p`, [key.documentId, key.version, key.passageId, owner])
    const row = rows[0]
    if (!row || row.status !== expected.status || row.category !== (expected.category ?? 'policy') ||
        (row.owner_session !== null) !== (expected.visibility === 'personal') || !isUsableKnowledgePassage(row.text) ||
        !(await liveSources(client, [{ ...key, ...expected, source: row.source }], item => item, true)).length) throw stale()
    const passage: KnowledgePassage = { documentId: key.documentId, version: key.version, passageId: key.passageId,
      title: row.title, source: row.source, status: row.status, category: row.category, section: row.section, text: row.text,
      ...(row.owner_session ? { visibility: 'personal' } : row.category === 'leader_script' ? { visibility: 'team' } : {}),
      ...(row.scope_json ? { scope: decodeScope(row.scope_json) } : {}) }
    return passage
  }

  registerMatches(owner: string, runId: string, hits: KnowledgePassage[]) {
    return this.withRun(owner, runId, 'write', async (client, _run) => {
      const matches: SearchMatch[] = []
      for (const hit of hits) {
        try {
          const current = await this.readReference(client, owner, hit, hit)
          if (current.text === hit.text) matches.push(await this.record(client, runId, current))
        } catch (error) {
          if (!(error instanceof RequestError && error.code === 'WIKI_CHANGED')) throw error
        }
      }
      return matches
    })
  }

  private async record(client: PoolClient, runId: string, passage: KnowledgePassage): Promise<SearchMatch> {
    const result = await client.query<{ id: string }>(
      `INSERT INTO run_references (id, run_id, document_id, version, passage_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (run_id, document_id, version, passage_id)
       DO UPDATE SET id = run_references.id RETURNING id`,
      [randomUUID(), runId, passage.documentId, passage.version, passage.passageId],
    )
    return { ...passage, referenceId: result.rows[0]!.id }
  }

  register(ownerId: string, runId: string, key: PassageKey, scope: SearchConditions = {}): Promise<SearchMatch> {
    return this.withRun(ownerId, runId, 'write', async (client, _run) => {
      const passage = await this.readPolicy(client, key)
      if (!fitsKnownScope(scope, { ...passage, referenceId: '' })) throw stale()
      return this.record(client, runId, passage)
    })
  }

  async preview(ownerId: string, runId: string, key: PassageKey): Promise<KnowledgePassage> {
    return (await this.displayReference(ownerId, runId, key, false)).passage
  }

  // Only the history view may read an older non-withdrawn public sample.
  // Publishing, context loading, quotes and live runs always require the current version.
  displayReference(ownerId: string, runId: string, key: PassageKey, includeHistory: boolean) {
    return this.withRun(ownerId, runId, 'preview', async (client, run) => {
      const published = await client.query(
        `SELECT 1 FROM run_references WHERE run_id = $1 AND document_id = $2
         AND version = $3 AND passage_id = $4 AND published = 1 FOR SHARE`,
        [runId, key.documentId, key.version, key.passageId],
      )
      if (!published.rowCount) throw notFound()
      const answer: Answer | undefined = run.answer ? JSON.parse(run.answer) : undefined
      const expected = answer?.citations.find(c => c.documentId === key.documentId && c.version === key.version && c.passageId === key.passageId)
      if (includeHistory && expected?.status === 'sample' && expected.visibility !== 'personal' &&
          expected.category !== 'leader_script' && !isLinkedKnowledgeId(key.documentId)) {
        const retired = await client.query(`SELECT d.title,d.source,d.scope_json,p.section,p.text
          FROM knowledge_documents d JOIN knowledge_passages p USING(document_id,version)
          WHERE d.document_id=$1 AND d.version=$2 AND p.passage_id=$3
            AND d.owner_session IS NULL AND d.category='policy' AND d.status='sample'
            AND d.active=0 AND d.withdrawn=0 FOR SHARE OF d,p`,
        [key.documentId, key.version, key.passageId])
        const row = retired.rows[0]
        if (row && row.title === expected.title && row.section === expected.section && isUsableKnowledgePassage(row.text) &&
            (await liveSources(client, [{ ...key, source: row.source }], item => item, true)).length) {
          const passage: KnowledgePassage = {
            documentId: key.documentId, version: key.version, passageId: key.passageId, title: row.title,
            section: row.section, text: row.text, source: row.source, status: 'sample', category: 'policy',
            ...(row.scope_json ? { scope: decodeScope(row.scope_json) } : {}),
          }
          return { passage, isCurrent: false }
        }
      }
      return { passage: await this.readReference(client, ownerId, key, expected), isCurrent: true }
    })
  }

  verifyReferences(owner: string, runId: string, hits: SearchMatch[], guides: WikiGuide[]) {
    return this.withRun(owner, runId, 'write', async client => {
      if (guides.length) {
        const versions = await verifiedWikiVersions(client)
        if (guides.some(guide => versions.get(guide.id) !== guide.version)) return false
      }
      for (const hit of hits) {
        const binding = await client.query(
          `SELECT 1 FROM run_references
           WHERE run_id=$1 AND id=$2 AND document_id=$3 AND version=$4 AND passage_id=$5 FOR SHARE`,
          [runId, hit.referenceId, hit.documentId, hit.version, hit.passageId],
        )
        if (!binding.rowCount) return false
        const current = await this.readReference(client, owner, hit, hit)
        if (!sameSource(hit, current)) return false
      }
      return true
    })
  }

  // Resolve every reference against the current policy before exposing an answer.
  publish(owner: string, runId: string, sequence: number, answer: Answer, ids: string[], text: string,
    observed?: ReadonlyMap<string, SearchMatch>, guides: WikiGuide[] = [],
    excerpts: { referenceId: string; quote: string }[] = []) {
    return this.withRun(owner, runId, 'write', async (client, run) => {
      if (Number(run.sequence) !== sequence || !ids.length || answer.citations.length) throw stale()
      const verified = guides.length ? await verifiedWikiVersions(client) : undefined
      for (const guide of guides) {
        if (verified?.get(guide.id) !== guide.version) throw stale()
        const current = await client.query(`SELECT 1 FROM wiki_pages p
          WHERE p.page_id=$1 AND p.current_version=$2 AND NOT EXISTS (
            SELECT 1 FROM wiki_auto_reviews a WHERE a.page_id=p.page_id AND a.state<>'published'
          ) FOR SHARE`, [guide.id, guide.version])
        if (!current.rowCount) throw stale()
        for (const source of guide.sourceKeys) await this.readPolicy(client, source)
      }
      const citations: Answer['citations'] = []
      const checked: SearchMatch[] = []
      const refToKey = new Map<string, PassageKey>()
      for (const id of new Set(ids)) {
        const result = await client.query<PassageKey>(
          `UPDATE run_references SET published = 1 WHERE id = $1 AND run_id = $2
           RETURNING document_id AS "documentId", version, passage_id AS "passageId"`, [id, runId],
        )
        const key = result.rows[0]
        if (!key) throw stale()
        const expected = observed?.get(id)
        if (observed && !expected) throw stale()
        const passage = await this.readReference(client, owner, key, expected)
        if (expected && (!sameSource(expected, passage) || expected.documentId !== key.documentId ||
            expected.version !== key.version || expected.passageId !== key.passageId)) throw stale()
        checked.push({ ...passage, referenceId: id })
        refToKey.set(id, key)
        const { title, section, status, category, visibility } = passage
        const highlights = [...new Set(excerpts.filter(e => e.referenceId === id && e.quote.trim() &&
          passage.text.includes(e.quote)).map(e => e.quote))]
        citations.push({ ...key, title, section, status, category, ...(visibility ? { visibility } : {}),
          ...(highlights.length ? { highlights } : {}) })
      }
      const persistedSegments = answer.segments?.map((seg) => {
        const segCitations = [...new Set(seg.referenceIds ?? [])].flatMap((refId) => {
          const key = refToKey.get(refId)
          return key ? [key] : []
        })
        const validWebIds = (seg.webSourceIds ?? []).filter((wid) => answer.webSources?.some((ws) => ws.id === wid))
        const { referenceIds: _dropRefs, ...rest } = seg
        return {
          ...rest,
          ...(segCitations.length ? { citations: segCitations } : {}),
          ...(validWebIds.length ? { webSourceIds: validWebIds } : {}),
          verified: seg.verified ?? (seg.sourceKind === 'internal_policy' ? segCitations.length > 0 : true),
        }
      })
      const notices = [...new Set([...(answer.notices ?? []), ...noticesForReferences(checked, ids)])]
      const published: Answer = { ...answer, ...(persistedSegments?.length ? { segments: persistedSegments } : {}),
        citations, ...(notices.length ? { notices } : {}) }
      const completed = await client.query(
        `UPDATE runs SET status = 'completed', sequence = sequence + 1, answer_id = $1, answer = $2, text = $3
         WHERE id = $4 AND sequence = $5 AND status = 'running'`,
        [answer.id, JSON.stringify(published), text, runId, sequence],
      )
      if (completed.rowCount !== 1) throw stale()
      return published
    })
  }
}
