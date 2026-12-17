import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrateSqliteToPostgres, verifyMigration } from './migration.js';
import { validatePgTestUrl } from './migration-cli.js';
import { inspectPostgresJobs, inventorySqliteJobs } from './jobs.js';
import { tokenize } from '../knowledge.js';
import { searchWithWiki } from './search.js';

type Stage = 'cli' | 'connect' | 'migrate' | 'verify' | 'search' | 'cleanup';
type FailureCode =
  | 'PRODUCTION_ENV_FORBIDDEN' | 'INVALID_ARGS' | 'INVALID_SOURCE_PATH' | 'INVALID_PG_URL'
  | 'SQLITE_OPEN_FAILED' | 'PG_CONNECT_FAILED' | 'MIGRATION_FAILED'
  | 'VERIFICATION_FAILED' | 'SEARCH_FAILED' | 'CLEANUP_FAILED' | 'REHEARSAL_FAILED';

class RehearsalError extends Error {
  readonly code: FailureCode;
  readonly stage: Stage;
  constructor(code: FailureCode, stage: Stage) { super(code); this.code = code; this.stage = stage; }
}

export interface RehearsalReport {
  ok: boolean; migrationApplied: boolean; migrationVerified: boolean;
  tableCount: number; rowCount: number;
  queuesMatch: boolean; activeTasks: number; waitingTasks: number; unknownStates: number;
  wikiPageCount: number; missingWikiPageCount: number;
  bindingCount: number; invalidBindingCount: number; pagesWithoutBindingsCount: number;
  wikiTitleHitCount: number; wikiTitleMissCount: number;
  wikiAliasTestedCount: number; wikiAliasHitCount: number;
  knowledgeTitleHitCount: number; knowledgeTitleMissCount: number;
  pairedQueries: number; sqliteHits: number; postgresHits: number;
  wikiAssistedHits: number; wikiAssistedLosses: number;
  sqliteKeywordMs: number; postgresWikiAndKeywordMs: number;
  importAndIndexMs: number; verificationMs: number;
  lostAfterMigration: number; gainedAfterMigration: number;
  elapsedMs: number;
}

interface PageRow {
  page_id: string; current_version: string | number | bigint; title: string | null; aliases_json: unknown;
}
interface SourceRow {
  page_id: string; document_id: string; source_version: string | number | bigint; passage_id: string;
  matched_passage_id: string | null; matched_document_id: string | null;
  active: unknown; withdrawn: unknown; status: string | null; category: string | null; owner_session: string | null;
}

const isTruthyFlag = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 1n;

function firstNonEmptyAlias(raw: unknown): string | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(parsed)) return null;
  for (const item of parsed) {
    if (typeof item === 'string' && item.trim().length > 0) return item.trim();
  }
  return null;
}

interface SqliteKnowledgeHit {
  document_id: string; version: string | number | bigint; passage_id: string;
}

function searchSqliteKnowledge(stmt: ReturnType<DatabaseSync['prepare']>, query: string): SqliteKnowledgeHit[] {
  const tokens = tokenize(query.slice(0, 500)).slice(0, 32);
  if (tokens.length === 0) return [];
  const matchExpr = tokens.map((t) => `"${t.replaceAll('"', '""')}"`).join(' OR ');
  return stmt.all(matchExpr) as unknown as SqliteKnowledgeHit[];
}

export async function rehearse(source: DatabaseSync, client: pg.Client): Promise<RehearsalReport> {
  const startedAt = performance.now();
  const schema = `leader_test_${randomUUID().replaceAll('-', '')}`;
  let owned = false, inTx = false, stage: Stage = 'migrate';
  try {
    const report = await migrateSqliteToPostgres(source, client, schema, { apply: true, withSearch: true });
    if (!report.applied) throw new RehearsalError('MIGRATION_FAILED', 'migrate');
    owned = true;
    const importedAt = performance.now();
    stage = 'verify';
    const verification = await verifyMigration(source, client, schema, { withSearch: true });
    const migrationVerified = Boolean(report.verification?.ok && verification.ok);
    const queues = inventorySqliteJobs(source);
    const { before } = await inspectPostgresJobs(client, schema);
    const queuesMatch = JSON.stringify(queues) === JSON.stringify(before);
    const verifiedAt = performance.now();

    stage = 'search';
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    inTx = true;
    await client.query(`SET LOCAL search_path TO "${schema}"`);

    const pagesRes = await client.query<PageRow>(
      `SELECT wp.page_id, wp.current_version, wpv.title, wpv.aliases_json
       FROM wiki_pages wp
       LEFT JOIN wiki_page_versions wpv ON wpv.page_id = wp.page_id AND wpv.version = wp.current_version
       WHERE wp.current_version IS NOT NULL`,
    );
    const sourcesRes = await client.query<SourceRow>(
      `SELECT ws.page_id, ws.document_id, ws.source_version, ws.passage_id,
              kp.passage_id AS matched_passage_id, kd.document_id AS matched_document_id,
              kd.active, kd.withdrawn, kd.status, kd.category, kd.owner_session
       FROM wiki_pages wp
       INNER JOIN wiki_sources ws ON ws.page_id = wp.page_id AND ws.version = wp.current_version
       LEFT JOIN knowledge_passages kp
         ON kp.document_id = ws.document_id AND kp.version = ws.source_version AND kp.passage_id = ws.passage_id
       LEFT JOIN knowledge_documents kd
         ON kd.document_id = ws.document_id AND kd.version = ws.source_version`,
    );

    let invalidBindingCount = 0;
    const sourcesByPage = new Map<string, Set<string>>();
    for (const r of sourcesRes.rows) {
      const invalid =
        r.matched_passage_id === null || r.matched_document_id === null || r.status !== 'reviewed' ||
        !isTruthyFlag(r.active) || isTruthyFlag(r.withdrawn) ||
        (r.owner_session !== null && String(r.owner_session).trim() !== '') || r.category !== 'policy';
      if (invalid) invalidBindingCount += 1;
      const key = `${r.document_id}\0${String(r.source_version)}\0${r.passage_id}`;
      const set = sourcesByPage.get(r.page_id);
      if (set) set.add(key); else sourcesByPage.set(r.page_id, new Set([key]));
    }

    const sqliteSearchStmt = source.prepare(
      `SELECT p.document_id, p.version, p.passage_id
       FROM knowledge_search
       JOIN knowledge_passages p ON p.row_id = knowledge_search.rowid
       JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
       WHERE knowledge_search MATCH ? AND d.active = 1 AND d.withdrawn = 0 AND d.owner_session IS NULL
       ORDER BY d.category = 'leader_script', bm25(knowledge_search, 3.0, 2.0, 1.0), p.row_id
       LIMIT 6`,
    );

    let missingWikiPageCount = 0, pagesWithoutBindingsCount = 0, wikiTitleHitCount = 0, wikiTitleMissCount = 0;
    let wikiAliasTestedCount = 0, wikiAliasHitCount = 0, knowledgeTitleHitCount = 0, knowledgeTitleMissCount = 0;
    let pairedQueries = 0, sqliteHits = 0, postgresHits = 0, lostAfterMigration = 0, gainedAfterMigration = 0;
    let wikiAssistedHits = 0, wikiAssistedLosses = 0;
    let sqliteKeywordMs = 0, postgresWikiAndKeywordMs = 0;

    const compareKnowledge = async (query: string, pageId: string, expected: Set<string> | undefined) => {
      const pgStarted = performance.now();
      const { keywordHits: pgHits, pages, passages } = await searchWithWiki(client, query);
      postgresWikiAndKeywordMs += performance.now() - pgStarted;
      const assistedHit = passages.some(h => expected?.has(`${h.documentId}\0${h.version}\0${h.passageId}`));
      const pgHit = expected !== undefined &&
        pgHits.some((h) => expected.has(`${h.documentId}\0${String(h.version)}\0${h.passageId}`));
      const sqliteStarted = performance.now();
      const sqliteHitsForQuery = searchSqliteKnowledge(sqliteSearchStmt, query);
      sqliteKeywordMs += performance.now() - sqliteStarted;
      const sqliteHit = expected !== undefined &&
        sqliteHitsForQuery.some(
          (h) => expected.has(`${h.document_id}\0${String(h.version)}\0${h.passage_id}`),
        );
      pairedQueries += 1;
      if (sqliteHit) sqliteHits += 1;
      if (pgHit) postgresHits += 1;
      if (sqliteHit && !pgHit) lostAfterMigration += 1;
      if (!sqliteHit && pgHit) gainedAfterMigration += 1;
      if (assistedHit) wikiAssistedHits += 1;
      if ((sqliteHit || pgHit) && !assistedHit) wikiAssistedLosses += 1;
      return { pgHit, pageHit: pages.some(page => page.id === pageId) };
    };

    for (const p of pagesRes.rows) {
      const expected = sourcesByPage.get(p.page_id);
      if (!expected || expected.size === 0) pagesWithoutBindingsCount += 1;
      const title = p.title?.trim() ?? '';
      if (title.length === 0) {
        missingWikiPageCount += 1; wikiTitleMissCount += 1; knowledgeTitleMissCount += 1; continue;
      }
      const titleResult = await compareKnowledge(title, p.page_id, expected);
      if (titleResult.pageHit) wikiTitleHitCount += 1;
      else wikiTitleMissCount += 1;
      if (titleResult.pgHit) knowledgeTitleHitCount += 1;
      else knowledgeTitleMissCount += 1;
      const alias = firstNonEmptyAlias(p.aliases_json);
      if (alias) {
        wikiAliasTestedCount += 1;
        if ((await compareKnowledge(alias, p.page_id, expected)).pageHit) wikiAliasHitCount += 1;
      }
    }

    await client.query('ROLLBACK');
    inTx = false;
    const wikiPageCount = pagesRes.rows.length;
    const ok = migrationVerified && queuesMatch && wikiPageCount > 0 && missingWikiPageCount === 0 &&
      invalidBindingCount === 0 && pagesWithoutBindingsCount === 0 && wikiTitleMissCount === 0 &&
      wikiAliasHitCount === wikiAliasTestedCount && lostAfterMigration === 0 &&
      wikiAssistedLosses === 0 && wikiAssistedHits === pairedQueries;
    return {
      ok, migrationApplied: true, migrationVerified,
      queuesMatch,
      activeTasks: queues.reduce((sum, queue) => sum + queue.active, 0),
      waitingTasks: queues.reduce((sum, queue) => sum + queue.waiting, 0),
      unknownStates: queues.reduce((sum, queue) => sum + queue.unknown, 0),
      tableCount: report.tables.length, rowCount: Number(report.totalRows),
      wikiPageCount, missingWikiPageCount, bindingCount: sourcesRes.rows.length,
      invalidBindingCount, pagesWithoutBindingsCount,
      wikiTitleHitCount, wikiTitleMissCount, wikiAliasTestedCount, wikiAliasHitCount,
      knowledgeTitleHitCount, knowledgeTitleMissCount,
      pairedQueries, sqliteHits, postgresHits, lostAfterMigration, gainedAfterMigration,
      wikiAssistedHits, wikiAssistedLosses,
      importAndIndexMs: Math.round(importedAt - startedAt),
      verificationMs: Math.round(verifiedAt - importedAt),
      sqliteKeywordMs: Math.round(sqliteKeywordMs),
      postgresWikiAndKeywordMs: Math.round(postgresWikiAndKeywordMs),
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  } catch (err) {
    if (err instanceof RehearsalError) throw err;
    throw new RehearsalError(stage === 'migrate' ? 'MIGRATION_FAILED' : stage === 'verify' ? 'VERIFICATION_FAILED' : 'SEARCH_FAILED', stage);
  } finally {
    if (inTx) { try { await client.query('ROLLBACK'); } catch { /* ignore */ } }
    if (owned) {
      try { await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      catch { throw new RehearsalError('CLEANUP_FAILED', 'cleanup'); }
    }
  }
}

function parseCliSource(argv: readonly string[]): string {
  if (argv.length === 2 && argv[0] === '--source' && argv[1]) return resolve(argv[1]);
  if (argv.length === 1 && argv[0]?.startsWith('--source=') && argv[0].length > 9) return resolve(argv[0].slice(9));
  throw new RehearsalError('INVALID_ARGS', 'cli');
}

function resolveValidatedPgUrl(raw: string | undefined): string {
  if (!raw) throw new RehearsalError('INVALID_PG_URL', 'cli');
  try {
    validatePgTestUrl(raw);
    const u = new URL(raw);
    if ((u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') ||
        u.hostname !== '127.0.0.1' || u.port !== '56547' || u.pathname !== '/leader_pg_test' || u.search !== '') throw new Error();
    return raw;
  } catch { throw new RehearsalError('INVALID_PG_URL', 'cli'); }
}

async function runCli(): Promise<void> {
  let source: DatabaseSync | undefined, client: pg.Client | undefined;
  try {
    if (process.env.NODE_ENV === 'production') throw new RehearsalError('PRODUCTION_ENV_FORBIDDEN', 'cli');
    const sourcePath = parseCliSource(process.argv.slice(2));
    if (basename(sourcePath) !== 'rehearsal-copy.sqlite') throw new RehearsalError('INVALID_SOURCE_PATH', 'cli');
    const pgUrl = resolveValidatedPgUrl(process.env.WORKBENCH_PG_TEST_URL);
    try { source = new DatabaseSync(sourcePath, { readOnly: true }); } catch { throw new RehearsalError('SQLITE_OPEN_FAILED', 'connect'); }
    client = new pg.Client({ connectionString: pgUrl });
    try { await client.connect(); } catch { throw new RehearsalError('PG_CONNECT_FAILED', 'connect'); }
    const report = await rehearse(source, client);
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (!report.ok) process.exitCode = 1;
  } catch (err) {
    const code: FailureCode = err instanceof RehearsalError ? err.code : 'REHEARSAL_FAILED';
    const stage: Stage = err instanceof RehearsalError ? err.stage : 'cli';
    process.stderr.write(`${JSON.stringify({ ok: false, stage, code })}\n`);
    process.exitCode = 1;
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
    if (source) { try { source.close(); } catch { /* ignore */ } }
  }
}

const entry = process.argv[1] ? resolve(process.argv[1]) : '';
if (entry === resolve(fileURLToPath(import.meta.url))) void runCli();
