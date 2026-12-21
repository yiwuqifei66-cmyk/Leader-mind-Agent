import { liveSources, verifiedWikiVersions } from './trace-check.js'
import type { WikiGuide } from '../wiki-query.js'
import { digest } from '../wiki-auto-sources.js'
import { noticesForReferences } from '../agent/answer.js'
import { profile, confirmedDigest, targetSql } from './profile.js'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { prepareContext, type AgentContext } from '../agent/context.js'
import { isDraftRequest } from '../agent/dialogue.js'
import { fitsKnownScope } from '../agent/evidence.js'
import { guardPolicyClaims } from '../agent/policy-guard.js'
import type { SearchMatch } from '../agent/retrieval.js'
import { courseQuote, quoteRequest } from '../agent/wiki-quote.js'
import { RequestError, validateResult, type Answer, type PassageKey } from '../contracts.js'
import { decodeScope, isUsableKnowledgePassage, parseMarkdown, type KnowledgePassage } from '../knowledge.js'
import { isLinkedKnowledgeId, type TeamKnowledge } from '../team-knowledge.js'
import { validateSchemaName } from './migration.js'

const quotePage = 'edu-review-pricing'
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
    work: (client: PoolClient, run: RunRow, context: AgentContext) => Promise<T>,
    strictQuote = false,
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
      const context = await this.quoteContext(client, runId, run, strictQuote)
      const result = await work(client, run, context)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally {
      client.release(discard)
    }
  }

  // A short follow-up may inherit only the subject, campus and format. The old
  // amount is never copied into the new answer. Unrelated turns stop inheritance.
  private async quoteContext(client: PoolClient, runId: string, run: RunRow, strict: boolean): Promise<AgentContext> {
    const question = run.question.trim()
    const direct = prepareContext({ runId, question, history: [] })
    const request = quoteRequest(question, '线上课程报价')
    if (!request || request.exception) return direct
    if (!request.followUp && request.channel) {
      const explicit = prepareContext({ runId, question: request.channel + '课程价格是多少？', history: [] })
      if (direct.campus) explicit.campus = direct.campus
      return explicit
    }
    if (!strict) return direct

    const prior = await client.query<{ question: string; title: string; run_id: string }>(
      `SELECT m.question, r.answer::jsonb ->> 'title' AS title, r.id AS run_id
       FROM (SELECT id, question FROM messages WHERE conversation_id = $1 AND rowid < $2
             ORDER BY rowid DESC LIMIT 1) m
       JOIN LATERAL (SELECT id, answer, status FROM runs WHERE message_id = m.id AND conversation_id = $1
                     ORDER BY rowid DESC LIMIT 1) r ON true
       WHERE r.status = 'completed' AND r.answer::jsonb ->> 'kind' = 'answered'`,
      [run.conversation_id, run.message_row],
    )
    const previous = prior.rows[0]
    if (!previous || !/^(线上|线下)课程报价$/u.test(previous.title)) {
      if (strict) throw stale()
      return direct
    }
    const scope = prepareContext({ runId: previous.run_id, question: previous.question, history: [] })
    const format = quoteRequest(question, previous.title)?.channel
    if (!format) throw stale()
    const resolved = prepareContext({ runId, question: format + '课程价格是多少？', history: [] })
    if (scope.campus) resolved.campus = scope.campus

    const references = await client.query<PassageKey>(
      `SELECT ref.document_id AS "documentId", ref.version, ref.passage_id AS "passageId"
       FROM run_references ref JOIN wiki_pages wp ON wp.page_id = $2
       JOIN wiki_sources ws ON ws.page_id = wp.page_id AND ws.version = wp.current_version
         AND ws.document_id = ref.document_id AND ws.source_version = ref.version AND ws.passage_id = ref.passage_id
       WHERE ref.run_id = $1 AND ref.published = 1 AND ref.document_id = 'team-edu-v1-course-pricing'
         AND NOT EXISTS (SELECT 1 FROM wiki_auto_reviews WHERE page_id = $2 AND state <> 'published')
       FOR SHARE OF ref, wp, ws`, [previous.run_id, quotePage],
    )
    const reference = references.rows[0]
    if (references.rows.length !== 1 || !reference || !(await verifiedWikiVersions(client)).has(quotePage)) throw stale()
    await this.readPolicy(client, resolved, reference)
    return resolved
  }

  private async readPolicy(client: PoolClient, context: AgentContext, key: PassageKey): Promise<KnowledgePassage> {
    if (isLinkedKnowledgeId(key.documentId)) {
      const passage = this.team?.preview(key.documentId, key.version, key.passageId)
      if (!passage || !this.team?.isCurrentPassage(key.documentId, key.version, key.passageId) ||
        passage.status !== 'reviewed' || passage.category !== 'policy' || passage.visibility !== 'team' ||
        !isUsableKnowledgePassage(passage.text) || !passage.scope?.campus || passage.scope.campus.kind === 'unknown' ||
        !passage.scope.format || passage.scope.format === 'unknown' ||
        !fitsKnownScope(context, { ...passage, referenceId: '' })) throw stale()
      return passage
    }
    const { rows } = await client.query<{
      title: string; section: string; source: string; text: string; scope_json: string | null; markdown: string
    }>(
      `SELECT d.title, p.section, d.source, p.text, d.scope_json, d.markdown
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
    if (!scope) {
      // The legacy pricing page was reviewed against a pinned source before
      // scope metadata existed. Do not generalize this to other shared policies.
      if (key.documentId !== 'team-edu-v1-course-pricing' || digest(row.markdown) !== confirmedDigest()) throw stale()
      const { metadata, passages } = parseMarkdown(row.markdown)
      if (metadata.documentId !== key.documentId || metadata.version !== key.version || metadata.status !== 'reviewed' ||
          metadata.title !== row.title || !passages.some(p => p.passageId === key.passageId &&
            p.section === row.section && p.text === row.text)) throw stale()
      const approved = await client.query(`SELECT 1 FROM wiki_pages wp JOIN wiki_sources ws
        ON ws.page_id=wp.page_id AND ws.version=wp.current_version JOIN wiki_auto_reviews a ON a.page_id=wp.page_id
        WHERE wp.page_id=$1 AND ws.document_id=$2 AND ws.source_version=$3 AND ws.passage_id=$4
        AND a.state='published' FOR SHARE OF wp, ws, a`, [quotePage, key.documentId, key.version, key.passageId])
      if (!approved.rowCount || !(await verifiedWikiVersions(client)).has(quotePage)) throw stale()
    } else if (!scope.campus || scope.campus.kind === 'unknown' || !scope.format || scope.format === 'unknown') {
      throw stale()
    }
    const passage: KnowledgePassage = {
      documentId: key.documentId, version: key.version, passageId: key.passageId,
      title: row.title, section: row.section, source: row.source, text: row.text,
      status: 'reviewed', category: 'policy', scope,
    }
    if (!fitsKnownScope(context, { ...passage, referenceId: '' })) throw stale()
    return passage
  }

  private async readReference(client: PoolClient, owner: string, context: AgentContext, key: PassageKey,
    expected?: { status: string; category?: string; visibility?: string }): Promise<KnowledgePassage> {
    if (!expected || (expected.status === 'reviewed' && expected.category !== 'leader_script' &&
        expected.visibility !== 'personal')) return this.readPolicy(client, context, key)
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
    if (!fitsKnownScope(context, { ...passage, referenceId: '' })) throw stale()
    return passage
  }

  registerMatches(owner: string, runId: string, hits: KnowledgePassage[]) {
    return this.withRun(owner, runId, 'write', async (client, _run, context) => {
      const matches: SearchMatch[] = []
      for (const hit of hits) {
        try {
          const current = await this.readReference(client, owner, context, hit, hit)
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

  register(ownerId: string, runId: string, key: PassageKey): Promise<SearchMatch> {
    return this.withRun(ownerId, runId, 'write', async (client, _run, context) => {
      const passage = await this.readPolicy(client, context, key)
      return this.record(client, runId, passage)
    })
  }

  async preview(ownerId: string, runId: string, key: PassageKey): Promise<KnowledgePassage> {
    return (await this.displayReference(ownerId, runId, key, false)).passage
  }

  // Only the history view may read an older non-withdrawn public sample.
  // Publishing, context loading, quotes and live runs always require the current version.
  displayReference(ownerId: string, runId: string, key: PassageKey, includeHistory: boolean) {
    return this.withRun(ownerId, runId, 'preview', async (client, run, context) => {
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
      return { passage: await this.readReference(client, ownerId, context, key, expected), isCurrent: true }
    })
  }

  // Resolve every reference against the current policy before exposing an answer.
  publish(owner: string, runId: string, sequence: number, answer: Answer, ids: string[], text: string,
    observed?: ReadonlyMap<string, SearchMatch>, guides: WikiGuide[] = [],
    excerpts: { referenceId: string; quote: string }[] = []) {
    return this.withRun(owner, runId, 'write', async (client, run, context) => {
      if (Number(run.sequence) !== sequence || !ids.length || answer.citations.length) throw stale()
      const verified = guides.length ? await verifiedWikiVersions(client) : undefined
      for (const guide of guides) {
        if (verified?.get(guide.id) !== guide.version) throw stale()
        const current = await client.query(`SELECT 1 FROM wiki_pages p
          WHERE p.page_id=$1 AND p.current_version=$2 AND NOT EXISTS (
            SELECT 1 FROM wiki_auto_reviews a WHERE a.page_id=p.page_id AND a.state<>'published'
          ) FOR SHARE`, [guide.id, guide.version])
        if (!current.rowCount) throw stale()
        for (const source of guide.sourceKeys) await this.readPolicy(client, context, source)
      }
      const citations: Answer['citations'] = []
      const checked: SearchMatch[] = []
      for (const id of new Set(ids)) {
        const result = await client.query<PassageKey>(
          `UPDATE run_references SET published = 1 WHERE id = $1 AND run_id = $2
           RETURNING document_id AS "documentId", version, passage_id AS "passageId"`, [id, runId],
        )
        const key = result.rows[0]
        if (!key) throw stale()
        const expected = observed?.get(id)
        if (observed && !expected) throw stale()
        const passage = await this.readReference(client, owner, context, key, expected)
        if (expected && (expected.text !== passage.text || expected.documentId !== key.documentId ||
            expected.version !== key.version || expected.passageId !== key.passageId)) throw stale()
        checked.push({ ...passage, referenceId: id })
        const { title, section, status, category, visibility } = passage
        const highlights = [...new Set(excerpts.filter(e => e.referenceId === id && e.quote.trim() &&
          passage.text.includes(e.quote)).map(e => e.quote))]
        citations.push({ ...key, title, section, status, category, ...(visibility ? { visibility } : {}),
          ...(highlights.length ? { highlights } : {}) })
      }
      const notices = [...new Set([...(answer.notices ?? []), ...noticesForReferences(checked, ids)])]
      const completed = await client.query(
        `UPDATE runs SET status = 'completed', sequence = sequence + 1, answer_id = $1, answer = $2, text = $3
         WHERE id = $4 AND sequence = $5 AND status = 'running'`,
        [answer.id, JSON.stringify({ ...answer, citations, ...(notices.length ? { notices } : {}) }), text, runId, sequence],
      )
      if (completed.rowCount !== 1) throw stale()
    })
  }

  // Quotes have a separate transaction that also locks the current Wiki version.
  answerQuote(ownerId: string, runId: string, expectedSequence: number): Promise<Answer> {
    return this.withRun(ownerId, runId, 'write', async (client, run, context) => {
      if (!Number.isSafeInteger(expectedSequence) || Number(run.sequence) !== expectedSequence) {
        throw new RequestError(409, 'RUN_CONFLICT', '这轮回答已变化。')
      }
      if (quoteRequest(run.question, '线上课程报价')?.exception || run.attachment_id || context.intent !== 'method' || isDraftRequest(run.question)) throw stale()
      const page = await client.query<{ version: string; title: string; body: string }>(
        `SELECT v.version, v.title, v.body FROM wiki_pages p JOIN wiki_page_versions v
           ON v.page_id = p.page_id AND v.version = p.current_version
         WHERE p.page_id = $1 AND v.kind = 'policy'
           AND NOT EXISTS (SELECT 1 FROM wiki_auto_reviews a WHERE a.page_id = p.page_id AND a.state <> 'published')
         FOR SHARE OF p, v`, [quotePage],
      )
      const current = page.rows[0]
      if (!current || !Number.isSafeInteger(Number(current.version)) ||
          (await verifiedWikiVersions(client)).get(quotePage) !== Number(current.version)) throw stale()
      const sources = await client.query<PassageKey>(
        `SELECT document_id AS "documentId", source_version AS version, passage_id AS "passageId"
         FROM wiki_sources WHERE page_id = $1 AND version = $2 ORDER BY position LIMIT 7 FOR SHARE`,
        [quotePage, current.version],
      )
      if (!sources.rows.length || sources.rows.length > 6) throw stale()
      const passages: SearchMatch[] = []
      for (const key of sources.rows) {
        const passage = await this.readPolicy(client, context, key)
        passages.push(await this.record(client, runId, passage))
      }
      const quote = courseQuote(context, {
        mode: 'scenario', passages,
        guides: [{ id: quotePage, version: Number(current.version), title: current.title,
          kind: 'policy', body: current.body, sourceKeys: sources.rows }],
        // All underlying rows stay locked until publication in this transaction.
        isCurrent: () => true,
      })
      if (!quote) throw stale()
      const observed = new Map(passages.map(hit => [hit.referenceId, hit]))
      const result = guardPolicyClaims(context, quote, observed)
      validateResult(result)
      if (result.kind !== 'answered' || result.referenceIds.length !== 1) throw stale()
      const hit = observed.get(result.referenceIds[0]!)
      if (!hit) throw stale()
      const answer: Answer = {
        id: randomUUID(), kind: 'answered', title: result.title, conclusion: result.title, steps: result.steps,
        deliverable: { kind: 'steps', text: result.steps.join('\n') },
        citations: [{ documentId: hit.documentId, version: hit.version, passageId: hit.passageId,
          title: hit.title, section: hit.section, status: hit.status, category: hit.category }],
      }
      const published = await client.query(
        'UPDATE run_references SET published = 1 WHERE run_id = $1 AND id = $2', [runId, hit.referenceId],
      )
      if (published.rowCount !== 1) throw stale()
      const completed = await client.query(
        `UPDATE runs SET status = 'completed', sequence = sequence + 1, answer_id = $1, answer = $2, text = $3
         WHERE id = $4 AND sequence = $5 AND status = 'running'`,
        [answer.id, JSON.stringify(answer), [answer.title, ...answer.steps].join('\n\n'), runId, expectedSequence],
      )
      if (completed.rowCount !== 1) throw stale()
      return answer
    }, true)
  }
}
