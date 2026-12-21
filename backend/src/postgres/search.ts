import { liveSources, verifiedWikiVersions } from './trace-check.js';
import { createHash } from 'node:crypto';
import type { Client, PoolClient } from 'pg';
import {
  RequestError,
  type KnowledgeCategory,
  type KnowledgeScope,
  type SearchConditions,
} from '../contracts.js';
import {
  decodeScope,
  isUsableKnowledgePassage,
  tokenize,
  type KnowledgePassage,
} from '../knowledge.js';
import type { WikiPage, WikiSource } from '../wiki-store.js';
import { wikiSearchAliases } from '../wiki-aliases.js';

export type PgSearchClient = Client | PoolClient;

const MAX_RESULTS = 6;
const MAX_QUERY_TERMS = 32;
const MAX_KNOWLEDGE_QUERY_LENGTH = 500;
const MAX_WIKI_QUERY_LENGTH = 1_000;
const REBUILD_BATCH_SIZE = 500;
const FETCH_PAGE_SIZE = 24;
// PostgreSQL ts_rank weights follow {D, C, B, A} in [0.0, 1.0].
// 0.75 / 0.5 / 0.25 preserves an exact 3 / 2 / 1 ratio for title / section(or aliases) / body.
const RANK_WEIGHTS_SQL = 'ARRAY[0.0, 0.25, 0.5, 0.75]::float4[]';
const MAX_RAW_LEXEME_BYTES = 900;

type BigIntValue = string | number;

interface KnowledgeRebuildRow {
  row_id: BigIntValue;
  title: string;
  section: string;
  text: string;
}

interface KnowledgeSearchRow {
  document_id: string;
  version: string;
  passage_id: string;
  title: string;
  section: string;
  source: string;
  status: KnowledgePassage['status'];
  category: KnowledgeCategory;
  text: string;
  scope_json: string | null;
  owner_session: string | null;
}

interface WikiRebuildRow {
  page_id: string;
  version: BigIntValue;
  title: string;
  aliases_json: string;
  body: string;
}

interface WikiVersionRow {
  page_id: string;
  version: BigIntValue;
  title: string;
  kind: WikiPage['kind'];
  body: string;
  aliases_json: string;
}

interface WikiSourceCheckRow extends KnowledgeSearchRow {
  doc_active: BigIntValue | null;
  doc_withdrawn: BigIntValue | null;
}

interface WikiLinkRow {
  target_page_id: string;
}

function toSafeInt(value: BigIntValue, field: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid bigint value for ${field}: ${String(value)}`);
  }
  return parsed;
}

function toBigIntParam(value: BigIntValue, field: string): string {
  const text = typeof value === 'string' ? value.trim() : String(value);
  if (!/^-?\d+$/.test(text)) {
    throw new Error(`Invalid bigint value for ${field}: ${String(value)}`);
  }
  return text;
}

function encodeSearchLexeme(token: string): string {
  const bytes = Buffer.from(token, 'utf8');
  if (bytes.length > MAX_RAW_LEXEME_BYTES) {
    return `h${createHash('sha256').update(bytes).digest('hex')}`;
  }
  return `x${bytes.toString('hex')}`;
}

function encodeSearchTerms(text: string): string {
  const lexemes: string[] = [];
  for (const term of tokenize(text)) {
    if (term.length === 0) continue;
    lexemes.push(encodeSearchLexeme(term));
  }
  return lexemes.join(' ');
}

function parseAliases(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new Error('Invalid aliases_json payload in wiki_page_versions.');
  }
  return parsed;
}

function buildTsQuery(rawQuery: string, maxInputLength: number): string | null {
  const terms = tokenize(rawQuery.slice(0, maxInputLength));
  const lexemes: string[] = [];
  const seen = new Set<string>();
  for (const term of terms) {
    if (term.length === 0) continue;
    const lexeme = encodeSearchLexeme(term);
    if (seen.has(lexeme)) continue;
    seen.add(lexeme);
    lexemes.push(lexeme);
    if (lexemes.length >= MAX_QUERY_TERMS) break;
  }
  return lexemes.length > 0 ? lexemes.join(' | ') : null;
}

function matchesScope(scope: KnowledgeScope | undefined, conditions: SearchConditions): boolean {
  if (conditions.campus !== undefined) {
    if (scope?.campus?.kind === 'specific' && !scope.campus.names.includes(conditions.campus)) {
      return false;
    }
  }
  if (conditions.format !== undefined) {
    const format = scope?.format ?? 'unknown';
    if (format !== 'unknown' && format !== 'any' && format !== conditions.format) {
      return false;
    }
  }
  return true;
}

function toKnowledgePassage(row: KnowledgeSearchRow): KnowledgePassage {
  return {
    documentId: row.document_id,
    version: row.version,
    passageId: row.passage_id,
    title: row.title,
    section: row.section,
    source: row.source,
    status: row.status,
    category: row.category,
    text: row.text,
    ...(typeof row.scope_json === 'string' ? { scope: decodeScope(row.scope_json) } : {}),
    ...(typeof row.owner_session === 'string'
      ? { visibility: 'personal' as const }
      : row.category === 'leader_script'
        ? { visibility: 'team' as const }
        : {}),
  };
}

function scopeFilterSql(docAlias: string, campusParam: string, formatParam: string): string {
  return `
    AND (
      ${campusParam}::text IS NULL
      OR ${docAlias}.scope_json IS NULL
      OR COALESCE(${docAlias}.scope_json::jsonb -> 'campus' ->> 'kind', 'unknown') <> 'specific'
      OR EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(
          COALESCE(${docAlias}.scope_json::jsonb -> 'campus' -> 'names', '[]'::jsonb)
        ) AS campus_name(value)
        WHERE campus_name.value = ${campusParam}::text
      )
    )
    AND (
      ${formatParam}::text IS NULL
      OR ${docAlias}.scope_json IS NULL
      OR COALESCE(${docAlias}.scope_json::jsonb ->> 'format', 'unknown') IN ('unknown', 'any', ${formatParam}::text)
    )
  `;
}

function wikiEligibleSql(campusParam: string, formatParam: string): string {
  return `
    p.current_version IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM wiki_auto_reviews r
      WHERE r.page_id = p.page_id
        AND r.state <> 'published'
    )
    AND EXISTS (
      SELECT 1
      FROM wiki_sources ws
      WHERE ws.page_id = v.page_id
        AND ws.version = v.version
    )
    AND NOT EXISTS (
      SELECT 1
      FROM wiki_sources ws
      WHERE ws.page_id = v.page_id
        AND ws.version = v.version
        AND NOT EXISTS (
          SELECT 1
          FROM knowledge_passages kp
          JOIN knowledge_documents kd
            ON kd.document_id = kp.document_id
           AND kd.version = kp.version
          WHERE kp.document_id = ws.document_id
            AND kp.version = ws.source_version
            AND kp.passage_id = ws.passage_id
            AND kd.active = 1
            AND COALESCE(kd.withdrawn, 0) = 0
            AND kd.status = 'reviewed'
            AND kd.owner_session IS NULL
            AND kd.category = 'policy'
            ${scopeFilterSql('kd', campusParam, formatParam)}
        )
    )
  `;
}

export async function rebuildSearchIndexes(client: PgSearchClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS knowledge_search (
      row_id BIGINT PRIMARY KEY REFERENCES knowledge_passages (row_id) ON DELETE CASCADE,
      token_count INTEGER,
      search_vector TSVECTOR NOT NULL
    )
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS knowledge_search_vector_gin
      ON knowledge_search USING GIN (search_vector)
  `);
  await client.query('DELETE FROM knowledge_search');
  const column = await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='knowledge_search'::regclass AND attname='token_count' AND NOT attisdropped");
  if (!column.rows.length) await client.query('ALTER TABLE knowledge_search ADD COLUMN token_count INTEGER');

  const knowledgeResult = await client.query<KnowledgeRebuildRow>(`
    SELECT p.row_id, d.title, p.section, p.text
    FROM knowledge_passages p
    JOIN knowledge_documents d
      ON d.document_id = p.document_id
     AND d.version = p.version
    ORDER BY p.row_id ASC
  `);

  for (let start = 0; start < knowledgeResult.rows.length; start += REBUILD_BATCH_SIZE) {
    const batch = knowledgeResult.rows.slice(start, start + REBUILD_BATCH_SIZE);
    const rowIds: string[] = [];
    const titleTerms: string[] = [];
    const sectionTerms: string[] = [];
    const bodyTerms: string[] = [];

    for (const row of batch) {
      rowIds.push(toBigIntParam(row.row_id, 'knowledge_passages.row_id'));
      titleTerms.push(encodeSearchTerms(row.title));
      sectionTerms.push(encodeSearchTerms(row.section));
      bodyTerms.push(encodeSearchTerms(row.text));
    }

    await client.query(
      `
      INSERT INTO knowledge_search (row_id, token_count, search_vector)
      SELECT
        u.row_id,
        cardinality(string_to_array(u.title_terms, ' ')) + cardinality(string_to_array(u.section_terms, ' '))
          + cardinality(string_to_array(u.body_terms, ' ')),
        setweight(to_tsvector('simple', u.title_terms), 'A')
          || setweight(to_tsvector('simple', u.section_terms), 'B')
          || setweight(to_tsvector('simple', u.body_terms), 'C')
      FROM UNNEST($1::bigint[], $2::text[], $3::text[], $4::text[])
        AS u(row_id, title_terms, section_terms, body_terms)
      `,
      [rowIds, titleTerms, sectionTerms, bodyTerms],
    );
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS wiki_search (
      page_id TEXT PRIMARY KEY REFERENCES wiki_pages (page_id) ON DELETE CASCADE,
      version BIGINT NOT NULL,
      search_vector TSVECTOR NOT NULL
    )
  `);
  await client.query('DELETE FROM wiki_search');
  await client.query(`
    ALTER TABLE wiki_search
    ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS wiki_search_vector_gin
      ON wiki_search USING GIN (search_vector)
  `);

  const wikiResult = await client.query<WikiRebuildRow>(`
    SELECT v.page_id, v.version, v.title, v.aliases_json, v.body
    FROM wiki_pages p
    JOIN wiki_page_versions v
      ON v.page_id = p.page_id
     AND v.version = p.current_version
    WHERE p.current_version IS NOT NULL
    ORDER BY v.page_id ASC
  `);

  for (let start = 0; start < wikiResult.rows.length; start += REBUILD_BATCH_SIZE) {
    const batch = wikiResult.rows.slice(start, start + REBUILD_BATCH_SIZE);
    const pageIds: string[] = [];
    const versions: string[] = [];
    const titleTerms: string[] = [];
    const aliasTerms: string[] = [];
    const bodyTerms: string[] = [];

    for (const row of batch) {
      const aliases = parseAliases(row.aliases_json);
      pageIds.push(row.page_id);
      versions.push(toBigIntParam(row.version, 'wiki_page_versions.version'));
      titleTerms.push(encodeSearchTerms(row.title));
      aliasTerms.push(encodeSearchTerms(aliases.join(' ')));
      bodyTerms.push(encodeSearchTerms(row.body));
    }

    await client.query(
      `
      INSERT INTO wiki_search (page_id, version, search_vector)
      SELECT
        u.page_id,
        u.version,
        setweight(to_tsvector('simple', u.title_terms), 'A')
          || setweight(to_tsvector('simple', u.alias_terms), 'B')
          || setweight(to_tsvector('simple', u.body_terms), 'C')
      FROM UNNEST($1::text[], $2::bigint[], $3::text[], $4::text[], $5::text[])
        AS u(page_id, version, title_terms, alias_terms, body_terms)
      `,
      [pageIds, versions, titleTerms, aliasTerms, bodyTerms],
    );
  }
}

// Match SQLite FTS5 weighted BM25 (3/2/1) for the agent's limited evidence window.
// Only aggregate statistics span the whole index.
const bm25 = `
  WITH corpus AS (
    SELECT count(*)::float8 AS total, avg(token_count)::float8 AS mean FROM knowledge_search
  ), occurrences AS (
    SELECT idx.row_id, idx.token_count, term.lexeme,
      (CASE WHEN 'A'=ANY(term.weights) THEN 3 ELSE 0 END +
       CASE WHEN 'B'=ANY(term.weights) THEN 2 ELSE 0 END +
       CASE WHEN 'C'=ANY(term.weights) THEN 1 ELSE 0 END)::float8 AS frequency,
      count(*) OVER (PARTITION BY term.lexeme) AS matched
    FROM knowledge_search idx CROSS JOIN LATERAL unnest(idx.search_vector) term
    WHERE idx.search_vector @@ to_tsquery('simple',$1) AND term.lexeme=ANY(string_to_array($1,' | '))
  ), scores AS (
    SELECT row_id, sum(greatest(0.000001, ln((total-matched+0.5)/(matched+0.5))) *
      frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * token_count / nullif(mean,0)))) AS score
    FROM occurrences CROSS JOIN corpus GROUP BY row_id
  )`;

export async function searchKnowledge(
  client: PgSearchClient,
  query: string,
  conditions: SearchConditions = {},
  owner?: string,
  ranking: 'weighted' | 'bm25' = 'weighted',
): Promise<KnowledgePassage[]> {
  const tsQuery = buildTsQuery(query, MAX_KNOWLEDGE_QUERY_LENGTH);
  if (tsQuery === null) return [];

  const ownerParam = owner ?? null;
  const campusParam = conditions.campus ?? null;
  const formatParam = conditions.format ?? null;
  const byFrequency = ranking === 'bm25';
  const sql = `
    ${byFrequency ? bm25 : ''}
    SELECT
      d.document_id,
      d.version,
      p.passage_id,
      d.title,
      p.section,
      d.source,
      d.status,
      d.category,
      p.text,
      d.scope_json,
      d.owner_session
    FROM knowledge_search s
    ${byFrequency ? 'JOIN scores ON scores.row_id=s.row_id' : ''}
    JOIN knowledge_passages p
      ON p.row_id = s.row_id
    JOIN knowledge_documents d
      ON d.document_id = p.document_id
     AND d.version = p.version
    WHERE s.search_vector @@ to_tsquery('simple', $1)
      AND d.active = 1
      AND COALESCE(d.withdrawn, 0) = 0
      AND (d.owner_session IS NULL OR ($2::text IS NOT NULL AND d.owner_session = $2::text))
      ${scopeFilterSql('d', '$3', '$4')}
    ORDER BY
      CASE WHEN d.category = 'leader_script' THEN 1 ELSE 0 END ASC,
      ${byFrequency ? 'scores.score' : `ts_rank(${RANK_WEIGHTS_SQL}, s.search_vector, to_tsquery('simple', $1))`} DESC,
      p.row_id ASC
    LIMIT $5 OFFSET $6
  `;

  const results: KnowledgePassage[] = [];
  let offset = 0;

  while (results.length < MAX_RESULTS) {
    const page = await client.query<KnowledgeSearchRow>(sql, [
      tsQuery,
      ownerParam,
      campusParam,
      formatParam,
      FETCH_PAGE_SIZE,
      offset,
    ]);
    const hits = page.rows.filter(row => isUsableKnowledgePassage(row.text)).map(toKnowledgePassage);
    for (const hit of await liveSources(client, hits, row => row)) {
      results.push(hit);
      if (results.length >= MAX_RESULTS) break;
    }
    if (page.rows.length < FETCH_PAGE_SIZE) break;
    offset += FETCH_PAGE_SIZE;
  }

  return results;
}

async function hydrateEligibleWikiPage(
  client: PgSearchClient,
  row: WikiVersionRow,
  conditions: SearchConditions,
  exactSources?: KnowledgePassage[],
): Promise<(WikiPage & { version: number }) | null> {
  const version = toSafeInt(row.version, 'wiki_page_versions.version');
  const sourceResult = await client.query<WikiSourceCheckRow>(
    `
    SELECT
      ws.document_id,
      ws.source_version AS version,
      ws.passage_id,
      kp.text, kp.section, kd.title, kd.source,
      kd.active AS doc_active,
      kd.withdrawn AS doc_withdrawn,
      kd.status, kd.owner_session, kd.category, kd.scope_json
    FROM wiki_sources ws
    LEFT JOIN knowledge_passages kp
      ON kp.document_id = ws.document_id
     AND kp.version = ws.source_version
     AND kp.passage_id = ws.passage_id
    LEFT JOIN knowledge_documents kd
      ON kd.document_id = kp.document_id
     AND kd.version = kp.version
    WHERE ws.page_id = $1
      AND ws.version = $2
    ORDER BY ws.position ASC
    `,
    [row.page_id, version],
  );

  if (sourceResult.rows.length === 0) return null;

  const sources: WikiSource[] = [];
  for (const src of sourceResult.rows) {
    if (
      src.text === null
      || src.doc_active === null
      || toSafeInt(src.doc_active, 'knowledge_documents.active') !== 1
      || (src.doc_withdrawn !== null && toSafeInt(src.doc_withdrawn, 'knowledge_documents.withdrawn') !== 0)
      || src.status !== 'reviewed'
      || src.owner_session !== null
      || src.category !== 'policy'
      || !isUsableKnowledgePassage(src.text)
    ) {
      return null;
    }
    const scope = typeof src.scope_json === 'string' ? decodeScope(src.scope_json) : undefined;
    if (!matchesScope(scope, conditions)) {
      return null;
    }
    sources.push({
      documentId: src.document_id,
      version: src.version,
      passageId: src.passage_id,
    });
  }

  // Never return even one bound passage until all sources on the page passed review and scope checks.
  if (exactSources) exactSources.push(...sourceResult.rows.map(toKnowledgePassage));
  const linkResult = await client.query<WikiLinkRow>(
    `
    SELECT target_page_id
    FROM wiki_links
    WHERE page_id = $1
      AND version = $2
    ORDER BY position ASC
    `,
    [row.page_id, version],
  );

  return {
    id: row.page_id,
    title: row.title,
    kind: row.kind,
    body: row.body,
    aliases: parseAliases(row.aliases_json),
    links: linkResult.rows.map((link) => link.target_page_id),
    sources,
    version,
  };
}

export async function searchWiki(
  client: PgSearchClient,
  query: string,
  conditions: SearchConditions = {},
  exactSources?: KnowledgePassage[],
): Promise<Array<WikiPage & { version: number }>> {
  if (typeof query !== 'string') {
    throw new RequestError(400, 'INVALID_QUERY', '检索关键词必须是字符串。');
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.length > MAX_WIKI_QUERY_LENGTH) {
    throw new RequestError(
      400,
      'QUERY_TOO_LONG',
      `检索关键词长度不能超过 ${MAX_WIKI_QUERY_LENGTH} 个字符。`,
    );
  }

  const campusParam = conditions.campus ?? null;
  const formatParam = conditions.format ?? null;
  const normalizedQuery = trimmed.toLowerCase();

  const publishedResult = await client.query<WikiVersionRow>(
    `
    SELECT v.page_id, v.version, v.title, v.kind, v.body, v.aliases_json
    FROM wiki_pages p
    JOIN wiki_page_versions v
      ON v.page_id = p.page_id
     AND v.version = p.current_version
    WHERE ${wikiEligibleSql('$1', '$2')}
    ORDER BY v.page_id ASC
    `,
    [campusParam, formatParam],
  );

  let verified: Map<string, number> | undefined;
  async function current(row: WikiVersionRow) {
    verified ??= await verifiedWikiVersions(client);
    return verified.get(row.page_id) === Number(row.version);
  }

  const directMatches: Array<{ row: WikiVersionRow; score: number }> = [];
  for (const row of publishedResult.rows) {
    const titleLower = row.title.trim().toLowerCase();
    const aliases = parseAliases(row.aliases_json);
    let bestScore = 0;

    if (titleLower === normalizedQuery) {
      bestScore = Math.max(bestScore, 4);
    } else if (titleLower.length > 0 && (normalizedQuery.includes(titleLower) || titleLower.includes(normalizedQuery))) {
      bestScore = Math.max(bestScore, 3);
    }

    for (const alias of wikiSearchAliases(row.page_id, aliases)) {
      const aliasLower = alias.trim().toLowerCase();
      if (aliasLower.length === 0) continue;
      if (aliasLower === normalizedQuery) {
        bestScore = Math.max(bestScore, 4);
      } else if (normalizedQuery.includes(aliasLower) || aliasLower.includes(normalizedQuery)) {
        bestScore = Math.max(bestScore, 2);
      }
    }

    if (bestScore > 0) {
      directMatches.push({ row, score: bestScore });
    }
  }

  directMatches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.row.page_id.localeCompare(b.row.page_id);
  });

  const results: Array<WikiPage & { version: number }> = [];
  const seenIds = new Set<string>();

  for (const match of directMatches) {
    if (results.length >= MAX_RESULTS) return results;
    seenIds.add(match.row.page_id);
    if (!await current(match.row)) continue;
    const hydrated = await hydrateEligibleWikiPage(client, match.row, conditions, match.score === 4 ? exactSources : undefined);
    if (hydrated) results.push(hydrated);
  }

  const tsQuery = buildTsQuery(trimmed, MAX_WIKI_QUERY_LENGTH);
  if (tsQuery === null || results.length >= MAX_RESULTS) {
    return results;
  }

  const ftsSql = `
    SELECT v.page_id, v.version, v.title, v.kind, v.body, v.aliases_json
    FROM wiki_search s
    JOIN wiki_pages p
      ON p.page_id = s.page_id
     AND p.current_version = s.version
    JOIN wiki_page_versions v
      ON v.page_id = p.page_id
     AND v.version = p.current_version
    WHERE s.search_vector @@ to_tsquery('simple', $1)
      AND ${wikiEligibleSql('$2', '$3')}
    ORDER BY
      ts_rank(${RANK_WEIGHTS_SQL}, s.search_vector, to_tsquery('simple', $1)) DESC,
      s.page_id ASC
    LIMIT $4 OFFSET $5
  `;

  let offset = 0;
  while (results.length < MAX_RESULTS) {
    const ftsPage = await client.query<WikiVersionRow>(ftsSql, [
      tsQuery,
      campusParam,
      formatParam,
      FETCH_PAGE_SIZE,
      offset,
    ]);
    for (const row of ftsPage.rows) {
      if (results.length >= MAX_RESULTS) break;
      if (seenIds.has(row.page_id)) continue;
      seenIds.add(row.page_id);
      if (!await current(row)) continue;
      const hydrated = await hydrateEligibleWikiPage(client, row, conditions);
      if (hydrated) results.push(hydrated);
    }
    if (ftsPage.rows.length < FETCH_PAGE_SIZE) break;
    offset += FETCH_PAGE_SIZE;
  }

  return results;
}

// Call within the same read snapshot so a replacement cannot mix versions across searches.
export async function searchWithWiki(
  client: PgSearchClient,
  query: string,
  conditions: SearchConditions = {},
  owner?: string,
) {
  const exactSources: KnowledgePassage[] = [];
  const pages = await searchWiki(client, query, conditions, exactSources);
  const keywordHits = await searchKnowledge(client, query, conditions, owner);
  const unique = new Map<string, KnowledgePassage>();
  for (const passage of [...exactSources, ...keywordHits]) {
    const key = JSON.stringify([passage.documentId, passage.version, passage.passageId]);
    if (!unique.has(key)) unique.set(key, passage);
    if (unique.size === MAX_RESULTS) break;
  }
  return { pages, passages: [...unique.values()], keywordHits };
}
