import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { createAcademicAgent, resolveRunBudget } from '../agent/index.js'
import { noticesForReferences } from '../agent/answer.js'
import { sameSource } from '../agent/evidence.js'
import { modelVerifier } from '../agent/loop.js'
import type { SearchMatch } from '../agent/retrieval.js'
import {
  RequestError,
  validateResult,
  type AgentInput,
  type Answer,
  type AnswerSegment,
  type Citation,
  type PassageKey,
} from '../contracts.js'
import { decodeScope, documentPassageLimit, isUsableKnowledgePassage, type KnowledgePassage } from '../knowledge.js'
import { ModelCatalog } from '../model-catalog.js'
import { isLinkedKnowledgeId } from '../team-knowledge.js'
import { sanitizeWebUrl, type WebSearchProvider } from '../web-search.js'
import type { WikiGuide } from '../wiki-query.js'
import type { PostgresRehearsalHandle } from '../postgres/connection.js'
import { validateSchemaName } from '../postgres/migration.js'
import { searchKnowledge } from '../postgres/search.js'
import { liveSources, verifiedWikiVersions } from '../postgres/trace-check.js'
import { demoDocument, type DocumentGrant } from './knowledge.js'

export interface AcademicAnswerHistoryTurn {
  question: string
  answer?: Answer
}

export interface AcademicAnswerInput {
  question: string
  history?: AcademicAnswerHistoryTurn[]
  webSearch?: boolean
}

export interface AcademicAnswerPayload {
  runId: string
  modelId: string
  answer: Answer
  renderedText: string
}

export type AcademicAnswerRunner = (
  input: AcademicAnswerInput,
  documents: DocumentGrant[],
  signal: AbortSignal,
) => Promise<AcademicAnswerPayload>

export interface StatelessAcademicAnswerOptions {
  store: PostgresRehearsalHandle
  schema: string
  models?: ModelCatalog
  wikiEnabled?: boolean
  webSearch?: WebSearchProvider
}

const followUpHeadings: Record<Answer['kind'], string> = {
  answered: '待确认',
  attachment_read: '还需确认',
  conversation: '还需确认',
  insufficient: '证据缺口与核实方向',
  needs_more_info: '待补充',
  needs_verification: '人工核实方向',
}

function isSegmentedDisplay(answer: Answer): boolean {
  const segs = answer.segments ?? []
  if (segs.length < 2) return false
  const sources = new Set(segs.map(seg => seg.sourceKind))
  const audiences = new Set(segs.map(seg => seg.audience))
  return sources.size > 1 || audiences.size > 1
}

function segmentLabel(segment: AnswerSegment): string {
  if (segment.sourceKind === 'internal_policy') {
    if (segment.verified === false) return '依据已失效 · 需重新核实'
    if (segment.audience === 'parent') return '家长回复 · 公司依据'
    if (segment.audience === 'student') return '学员回复 · 公司依据'
    return '内部依据 · 公司制度'
  }
  if (segment.sourceKind === 'web_reference') {
    if (segment.audience === 'parent') return '家长回复 · 网络参考（非公司制度）'
    if (segment.audience === 'student') return '学员回复 · 网络参考（非公司制度）'
    return '网络参考 · 非公司制度'
  }
  if (segment.sourceKind === 'general_reference') {
    if (segment.audience === 'parent') return '家长回复 · 通用参考（非公司制度）'
    if (segment.audience === 'student') return '学员回复 · 通用参考（非公司制度）'
    return '通用参考 · 非公司制度'
  }
  if (segment.sourceKind === 'verification') return '待核实说明'
  return '对话回复'
}

function formatCitationLabel(citation: Citation): string {
  const title = citation.canonicalTitle?.trim() || citation.title.trim()
  const section = citation.canonicalSection?.trim() || citation.section.trim()
  return section && section !== title ? `${title} · ${section}` : title
}

export function renderAnswerForWorkbench(answer: Answer, question = ''): string {
  const noticeSet = new Set((answer.notices ?? []).map(item => item.trim()).filter(Boolean))
  const steps = answer.steps.map(step => step.trim()).filter(step => step && !noticeSet.has(step))
  const notices = [...noticeSet]
  const strictLengthRewrite = /\d{1,4}\s*字(?:以?内|之内)/u.test(question)
    && answer.kind === 'answered'
    && answer.deliverable?.kind === 'parent_message'
    && !isSegmentedDisplay(answer)
    && !answer.followUp

  if (strictLengthRewrite && answer.deliverable) {
    return answer.deliverable.text.trim()
  }

  const blocks: string[] = []
  const segmented = isSegmentedDisplay(answer)

  if (segmented && answer.segments?.length) {
    for (const seg of answer.segments) {
      const text = seg.text.trim()
      if (!text) continue
      blocks.push(`【${segmentLabel(seg)}】\n${text}`)
    }
  } else if (answer.kind === 'conversation') {
    if (answer.deliverable?.text.trim()) blocks.push(answer.deliverable.text.trim())
    else if (steps.length) blocks.push(steps.join('\n\n'))
    else if (answer.conclusion?.trim()) blocks.push(answer.conclusion.trim())
  } else if (answer.deliverable?.kind === 'parent_message') {
    blocks.push(answer.deliverable.text.trim())
  } else {
    const bodyText = answer.deliverable?.text.trim()
      || (steps.length > 1 ? steps.map((step, idx) => `${idx + 1}. ${step}`).join('\n') : steps[0] ?? '')
    const heading = (answer.conclusion ?? answer.title ?? '').trim()
    if (heading && heading !== bodyText) blocks.push(heading)
    if (bodyText) blocks.push(bodyText)
  }

  if (answer.followUp?.trim()) {
    const heading = followUpHeadings[answer.kind] ?? '待确认'
    const followUpText = answer.followUp.trim()
    if (!blocks.some(block => block.includes(followUpText))) {
      blocks.push(`${heading}：${followUpText}`)
    }
  }

  const footers: string[] = []
  for (const notice of notices) {
    footers.push(`> ${notice}`)
  }
  if (answer.citations.length > 0 && answer.kind !== 'conversation') {
    const labels = [...new Set(answer.citations.map(formatCitationLabel).filter(Boolean))]
    if (labels.length > 0) footers.push(`> 依据：${labels.join('；')}`)
  }
  if (answer.webSources?.length) {
    const links = answer.webSources
      .filter(source => Boolean(sanitizeWebUrl(source.url)))
      .map(source => `${source.title} (${source.url})`)
    if (links.length > 0) footers.push(`> 网络参考：${links.join('；')}`)
  }

  if (footers.length > 0) blocks.push(footers.join('\n'))
  return blocks.filter(Boolean).join('\n\n').trim() || '当前依据不足，请核实相关制度后重试。'
}

export function createStatelessAcademicAnswerRunner(options: StatelessAcademicAnswerOptions): AcademicAnswerRunner {
  const { store, schema, models = new ModelCatalog(), wikiEnabled = false, webSearch } = options
  validateSchemaName(schema)

  async function withReadOnly<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await store.pool.connect()
    let discard = false
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query(`SET LOCAL search_path TO "${schema}", pg_catalog`)
      const result = await work(client)
      await client.query('ROLLBACK')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally {
      client.release(discard)
    }
  }

  async function readAuthorizedPassage(
    client: PoolClient,
    allowed: ReadonlyMap<string, string>,
    key: PassageKey,
    expected?: { status?: string; category?: string },
  ): Promise<KnowledgePassage | undefined> {
    if (isLinkedKnowledgeId(key.documentId) || key.documentId === demoDocument.documentId) return undefined
    if (allowed.get(key.documentId) !== key.version) return undefined
    const { rows } = await client.query<{
      title: string
      section: string
      source: string
      status: KnowledgePassage['status']
      category: KnowledgePassage['category']
      text: string
      scope_json: string | null
    }>(
      `SELECT d.title, p.section, d.source, d.status, d.category, p.text, d.scope_json
       FROM knowledge_documents d
       JOIN knowledge_passages p USING (document_id, version)
       WHERE d.document_id = $1 AND d.version = $2 AND p.passage_id = $3
         AND d.active = 1 AND COALESCE(d.withdrawn, 0) = 0
         AND d.owner_session IS NULL
         AND d.status = 'reviewed'
         AND d.category IN ('policy', 'leader_script')`,
      [key.documentId, key.version, key.passageId],
    )
    const row = rows[0]
    if (!row || !isUsableKnowledgePassage(row.text)) return undefined
    if (expected?.status && row.status !== expected.status) return undefined
    if (expected?.category && row.category !== expected.category) return undefined
    const live = await liveSources(client, [{ ...key, source: row.source, category: row.category }], item => item)
    if (!live.length) return undefined
    const scope = row.scope_json ? decodeScope(row.scope_json) : undefined
    return {
      documentId: key.documentId,
      version: key.version,
      passageId: key.passageId,
      title: row.title,
      section: row.section,
      source: row.source,
      status: row.status,
      category: row.category,
      text: row.text,
      ...(row.category === 'leader_script' ? { visibility: 'team' as const } : {}),
      ...(scope ? { scope } : {}),
    }
  }

  async function verifyWikiGuides(client: PoolClient, allowed: ReadonlyMap<string, string>, guides: readonly WikiGuide[]) {
    if (!guides.length) return true
    const versions = await verifiedWikiVersions(client)
    for (const guide of guides) {
      if (versions.get(guide.id) !== guide.version) return false
      const current = await client.query(
        `SELECT 1 FROM wiki_pages p
         WHERE p.page_id = $1 AND p.current_version = $2
           AND NOT EXISTS (SELECT 1 FROM wiki_auto_reviews a WHERE a.page_id = p.page_id AND a.state <> 'published')`,
        [guide.id, guide.version],
      )
      if (!current.rowCount) return false
      for (const source of guide.sourceKeys) {
        const passage = await readAuthorizedPassage(client, allowed, source, { status: 'reviewed', category: 'policy' })
        if (!passage || !passage.scope?.campus || passage.scope.campus.kind === 'unknown' ||
            !passage.scope.format || passage.scope.format === 'unknown') return false
      }
    }
    return true
  }

  return async (payload, documents, externalSignal) => {
    if (!documents.length || documents.some(doc => doc.documentId === demoDocument.documentId || isLinkedKnowledgeId(doc.documentId))) {
      throw new RequestError(403, 'FORBIDDEN', '当前服务凭证未授权正式教务问答资料。')
    }
    const allowed = new Map(documents.map(doc => [doc.documentId, doc.version]))
    const resolved = models.resolve()
    const resolvedModelId = resolved.id
    const model = resolved.client
    const effectiveWebSearch = Boolean(payload.webSearch && model && webSearch)
    const budget = resolveRunBudget(resolvedModelId, effectiveWebSearch)
    const timeout = AbortSignal.timeout(budget.runTimeoutMs)
    const signal = AbortSignal.any([externalSignal, timeout])
    signal.throwIfAborted()

    // Validate multi-turn history against currently authorized live revisions,
    // matching local-run.ts truncation behavior when any prior citation is stale.
    const verifiedHistory: AgentInput['history'] = []
    const rawHistory = (payload.history ?? []).slice(-12)
    if (rawHistory.length) {
      await withReadOnly(async client => {
        for (const turn of rawHistory) {
          signal.throwIfAborted()
          const answer = turn.answer
          if (!answer) {
            verifiedHistory.push({ question: turn.question })
            continue
          }
          let valid = true
          for (const citation of answer.citations ?? []) {
            const current = await readAuthorizedPassage(client, allowed, citation)
            if (!current) {
              valid = false
              break
            }
          }
          if (!valid) {
            verifiedHistory.length = 0
            continue
          }
          verifiedHistory.push({ question: turn.question, answer })
        }
      })
    }

    const runId = randomUUID()
    const observed = new Map<string, SearchMatch>()
    const keyToRefId = new Map<string, string>()
    const guides: WikiGuide[] = []

    const register = async (hits: KnowledgePassage[]): Promise<SearchMatch[]> => {
      if (!hits.length) return []
      signal.throwIfAborted()
      return withReadOnly(async client => {
        const matches: SearchMatch[] = []
        for (const hit of hits) {
          const current = await readAuthorizedPassage(client, allowed, hit, { status: hit.status, category: hit.category })
          if (!current || current.text !== hit.text) continue
          const composite = `${current.documentId}|${current.version}|${current.passageId}`
          let refId = keyToRefId.get(composite)
          if (!refId) {
            refId = randomUUID()
            keyToRefId.set(composite, refId)
          }
          const match: SearchMatch = { ...current, referenceId: refId }
          observed.set(refId, match)
          matches.push(match)
        }
        return matches
      })
    }

    const agent = createAcademicAgent({
      runTimeoutMs: budget.runTimeoutMs,
      webSearchRunTimeoutMs: budget.runTimeoutMs,
      stepTimeoutMs: budget.stepTimeoutMs,
      verifierTimeoutMs: budget.verifierTimeoutMs,
      webSearch: effectiveWebSearch ? webSearch : undefined,
      model,
      verifier: model && modelVerifier(model),
      fileCatalog: async () => [],
      search: async (_runId, query, stepSignal, conditions) => {
        stepSignal.throwIfAborted()
        const raw = await withReadOnly(client => searchKnowledge(client, query, conditions, undefined, 'bm25'))
        const filtered = raw.filter(hit =>
          allowed.get(hit.documentId) === hit.version
          && hit.status === 'reviewed'
          && !isLinkedKnowledgeId(hit.documentId))
        return register(filtered)
      },
      readDocument: async (_runId, documentId) => {
        signal.throwIfAborted()
        const passages = await withReadOnly(async client => {
          const linked = await client.query<{ id: string }>(
            `SELECT l.retrieval_document_id AS id
             FROM knowledge_canonical_links l
             JOIN canonical_documents c ON c.id = l.canonical_document_id
             WHERE c.id = $1 AND c.active = 1 AND c.withdrawn = 0
             ORDER BY l.retrieval_document_id LIKE '%workbook-k%', l.retrieval_document_id`,
            [documentId],
          )
          for (const id of [documentId, ...linked.rows.map(row => row.id)]) {
            const version = allowed.get(id)
            if (!version || isLinkedKnowledgeId(id) || id === demoDocument.documentId) continue
            const { rows } = await client.query<KnowledgePassage & { scopeJson: string | null }>(
              `SELECT d.document_id AS "documentId", d.version, p.passage_id AS "passageId", d.title, p.section,
                d.source, d.status, d.category, p.text, d.scope_json AS "scopeJson"
               FROM knowledge_documents d
               JOIN knowledge_passages p USING (document_id, version)
               WHERE d.document_id = $1 AND d.version = $2
                 AND d.active = 1 AND COALESCE(d.withdrawn, 0) = 0
                 AND d.owner_session IS NULL
                 AND d.status = 'reviewed'
                 AND d.category IN ('policy', 'leader_script')
               ORDER BY p.row_id`,
              [id, version],
            )
            const usable = rows.filter(hit => isUsableKnowledgePassage(hit.text))
            const live = (await liveSources(client, usable, row => row)).slice(0, documentPassageLimit)
            if (live.length) {
              return live.map(({ scopeJson, ...hit }) => ({
                ...hit,
                ...(hit.category === 'leader_script' ? { visibility: 'team' as const } : {}),
                ...(scopeJson ? { scope: decodeScope(scopeJson) } : {}),
              }))
            }
          }
          return []
        })
        return register(passages)
      },
      wikiLookup: wikiEnabled ? async (_runId, context) => {
        signal.throwIfAborted()
        const snapshot = await store.wiki.lookup(context)
        const permittedGuides = snapshot.guides.filter(guide =>
          guide.sourceKeys.length > 0 && guide.sourceKeys.every(key => allowed.get(key.documentId) === key.version))
        const permittedPassages = snapshot.passages.filter(passage =>
          allowed.get(passage.documentId) === passage.version
          && passage.status === 'reviewed'
          && !isLinkedKnowledgeId(passage.documentId))
        const passages = await register(permittedPassages)
        if (passages.length !== permittedPassages.length) {
          throw new RequestError(409, 'WIKI_CHANGED', '依据已变化，请重新提问。')
        }
        guides.push(...permittedGuides)
        return {
          mode: permittedGuides.length ? snapshot.mode : 'none',
          guides: permittedGuides,
          passages,
          isCurrent: () => withReadOnly(client => verifyWikiGuides(client, allowed, permittedGuides)),
        }
      } : undefined,
      verifyReferences: async (_runId, ids, stepSignal, hits) => {
        stepSignal.throwIfAborted()
        if (hits.some((hit, index) => hit.referenceId !== ids[index])) return false
        return withReadOnly(async client => {
          if (!(await verifyWikiGuides(client, allowed, guides))) return false
          for (const hit of hits) {
            const expected = observed.get(hit.referenceId)
            if (!expected || expected.documentId !== hit.documentId ||
                expected.version !== hit.version || expected.passageId !== hit.passageId) return false
            const current = await readAuthorizedPassage(client, allowed, hit, { status: hit.status, category: hit.category })
            if (!current || !sameSource(hit, current)) return false
          }
          return true
        })
      },
    })

    const input: AgentInput = {
      runId,
      question: payload.question,
      history: verifiedHistory,
      ...(effectiveWebSearch ? { webSearch: true } : {}),
    }

    let emittedLength = 0
    const startedAt = Date.now()
    let result
    for (let attempt = 1; attempt <= 2; attempt++) {
      emittedLength = 0
      try {
        result = await agent.generate(input, text => {
          signal.throwIfAborted()
          emittedLength += text.length
          if (emittedLength > 32_000) throw new RequestError(502, 'INVALID_AGENT_RESULT', '回答长度超过限制。')
        }, signal)
        break
      } catch (error) {
        const retryableUpstream = error instanceof RequestError
          && ['MODEL_UPSTREAM_ERROR', 'MODEL_CONNECTION_FAILED'].includes(error.code)
        const elapsed = Date.now() - startedAt
        if (attempt === 1 && retryableUpstream && !signal.aborted && elapsed < 15_000 && budget.runTimeoutMs - elapsed > 30_000) {
          await new Promise<void>((resolveWait, rejectWait) => {
            const onAbort = () => { clearTimeout(t); rejectWait(signal.reason) }
            const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolveWait() }, 1200)
            signal.addEventListener('abort', onAbort, { once: true })
          })
          continue
        }
        throw error
      }
    }
    if (!result) throw new RequestError(502, 'MODEL_UPSTREAM_ERROR', '上游模型未返回有效结果。')

    signal.throwIfAborted()
    validateResult(result)

    const { referenceIds, excerpts = [], usedMemoryIds: _dropMem, files: _dropFiles, webSources, ...content } = result

    // Final publication re-verification in a single read-only PG snapshot.
    const verified = await withReadOnly(async client => {
      if (!(await verifyWikiGuides(client, allowed, guides))) {
        throw new RequestError(409, 'WIKI_CHANGED', '资料版本已变化，请重新提问。')
      }
      const citations: Citation[] = []
      const checked: SearchMatch[] = []
      const refToKey = new Map<string, PassageKey>()
      const uniqueIds = [...new Set(referenceIds)]

      const docIds = uniqueIds
        .map(id => observed.get(id)?.documentId)
        .filter((id): id is string => Boolean(id))
      const canonicalLinks = new Map<string, {
        canonicalDocumentId: string
        canonicalTitle: string
        canonicalSection?: string
      }>()
      if (docIds.length) {
        const { rows: links } = await client.query<{
          documentId: string
          canonicalDocumentId: string
          canonicalTitle: string
          canonicalSection: string | null
        }>(
          `SELECT l.retrieval_document_id AS "documentId",
                  c.id AS "canonicalDocumentId",
                  c.title AS "canonicalTitle",
                  l.anchor_section AS "canonicalSection"
           FROM knowledge_canonical_links l
           JOIN canonical_documents c ON c.id = l.canonical_document_id
           WHERE c.active = 1 AND c.withdrawn = 0 AND l.retrieval_document_id = ANY($1::text[])`,
          [docIds],
        )
        for (const link of links) {
          canonicalLinks.set(link.documentId, {
            canonicalDocumentId: link.canonicalDocumentId,
            canonicalTitle: link.canonicalTitle,
            ...(link.canonicalSection ? { canonicalSection: link.canonicalSection } : {}),
          })
        }
      }

      for (const id of uniqueIds) {
        const expected = observed.get(id)
        if (!expected) throw new RequestError(409, 'STALE_REFERENCE', '引用依据不可用，请重新提问。')
        const current = await readAuthorizedPassage(client, allowed, expected, {
          status: expected.status,
          category: expected.category,
        })
        if (!current || !sameSource(expected, current)) {
          throw new RequestError(409, 'STALE_REFERENCE', '资料版本已变化，请重新提问。')
        }
        const key: PassageKey = {
          documentId: current.documentId,
          version: current.version,
          passageId: current.passageId,
        }
        checked.push({ ...current, referenceId: id })
        refToKey.set(id, key)
        const highlights = [...new Set(excerpts
          .filter(item => item.referenceId === id && item.quote.trim() && current.text.includes(item.quote))
          .map(item => item.quote))]
        const link = current.category !== 'leader_script' ? canonicalLinks.get(current.documentId) : undefined
        citations.push({
          ...key,
          title: current.title,
          section: current.section,
          status: current.status,
          category: current.category,
          ...(current.visibility ? { visibility: current.visibility } : {}),
          ...(highlights.length ? { highlights } : {}),
          ...(link ? {
            canonicalDocumentId: link.canonicalDocumentId,
            canonicalTitle: link.canonicalTitle,
            ...(link.canonicalSection ? { canonicalSection: link.canonicalSection } : {}),
          } : {}),
        })
      }
      return { citations, checked, refToKey }
    })

    const cleanWebSources = new Map<string, NonNullable<Answer['webSources']>[number]>()
    for (const source of webSources ?? []) {
      const url = sanitizeWebUrl(source.url)
      if (url && !cleanWebSources.has(url)) cleanWebSources.set(url, { ...source, url })
    }
    const finalWebSources = [...cleanWebSources.values()]

    const persistedSegments = content.segments?.map(seg => {
      const segCitations = [...new Set(seg.referenceIds ?? [])].flatMap(refId => {
        const key = verified.refToKey.get(refId)
        return key ? [key] : []
      })
      const validWebIds = (seg.webSourceIds ?? []).filter(wid => finalWebSources.some(ws => ws.id === wid))
      const { referenceIds: _dropRefs, ...rest } = seg
      return {
        ...rest,
        ...(segCitations.length ? { citations: segCitations } : {}),
        ...(validWebIds.length ? { webSourceIds: validWebIds } : {}),
        verified: seg.verified ?? (seg.sourceKind === 'internal_policy' ? segCitations.length > 0 : true),
      }
    })

    const notices = [...new Set([...(content.notices ?? []), ...noticesForReferences(verified.checked, referenceIds)])]
    const answer: Answer = {
      ...content,
      id: randomUUID(),
      citations: verified.citations,
      ...(persistedSegments?.length ? { segments: persistedSegments } : {}),
      ...(finalWebSources.length ? { webSources: finalWebSources } : {}),
      ...(notices.length ? { notices } : {}),
    }

    return {
      runId,
      modelId: resolvedModelId,
      answer,
      renderedText: renderAnswerForWorkbench(answer, payload.question),
    }
  }
}
