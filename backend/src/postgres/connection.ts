import { prepareFileBindings } from './file-bindings.js'
import { AgentKnowledge } from './agent-knowledge.js'
import { confirmedDigest, connectionUrl, profile } from './profile.js'
import pg from 'pg';
import type { ModelClient } from '../agent/model-client.js';
import { extractPersonalMemory } from '../agent/memory-extraction.js';
import { PostgresMemoryJobs } from './memory-jobs.js';
import { PostgresWikiReview } from './wiki-review.js';
import { isLinkedKnowledgeId, type TeamKnowledge } from '../team-knowledge.js';
import type { SearchConditions } from '../contracts.js';
import { PostgresAccountAuth } from './auth.js';
import { validatePgTestUrl } from './migration-cli.js';
import { searchKnowledge, searchWiki, searchWithWiki } from './search.js';
import { retryFailed } from './retry.js';
import { PostgresWorkbench } from './workbench.js';
import { PostgresPersonalStore } from './personal.js';
import { PostgresEvidenceStore } from './evidence.js';

const REHEARSAL_SCHEMA_PATTERN = profile.pattern;
const EXPECTED_HOST = '127.0.0.1';
const EXPECTED_PORT = String(profile.port);
const EXPECTED_DATABASE = profile.database;
const EXPECTED_PG_MAJOR = 17;
const POOL_MAX_CONNECTIONS = 6;
const POOL_CONNECTION_TIMEOUT_MS = 5_000;

const REQUIRED_TABLES = [
  'workbench_accounts',
  'knowledge_documents',
  'sessions',
  'wiki_pages',
  'messages',
  'wiki_sources',
  'knowledge_search',
  'wiki_search',
  'workbench_account_sessions',
  'runs',
  'conversations',
  'run_references',
  'personal_memory_items',
  'feedback',
] as const;

export interface PostgresRehearsalSearchResult {
  pages: Awaited<ReturnType<typeof searchWiki>>;
  passages: Awaited<ReturnType<typeof searchKnowledge>>;
}

export interface PostgresRehearsalHandle {
  pool: pg.Pool;
  team?: TeamKnowledge;
  memoryJobs: PostgresMemoryJobs;
  wiki: PostgresWikiReview;
  watchImports(): Promise<void>;
  auth: PostgresAccountAuth;
  workbench: PostgresWorkbench;
  knowledge: AgentKnowledge;
  personal: PostgresPersonalStore;
  evidence: PostgresEvidenceStore;
  retry(ownerId: string, runId: string): ReturnType<typeof retryFailed>;
  search(
    ownerId: string,
    query: string,
    conditions?: SearchConditions,
    agent?: boolean,
  ): Promise<PostgresRehearsalSearchResult>;
  close(): Promise<void>;
}

function assertValidSchemaName(schema: string): void {
  if (!REHEARSAL_SCHEMA_PATTERN.test(schema)) {
    throw new Error(
      'Invalid PostgreSQL rehearsal schema name; expected /^leader_test_[a-z0-9_]{1,40}$/.',
    );
  }
}

function resolveRehearsalConnectionString(): string {
  if (profile.production) return connectionUrl(process.env)!
  if (process.env.NODE_ENV === 'production') {
    throw new Error('PostgreSQL rehearsal connection is disallowed when NODE_ENV=production.');
  }

  const connectionString = validatePgTestUrl(connectionUrl(process.env));
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('Invalid PostgreSQL rehearsal URL configuration.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('PostgreSQL rehearsal URL must use postgres:// or postgresql:// protocol.');
  }
  if (parsed.hostname !== EXPECTED_HOST || parsed.port !== EXPECTED_PORT) {
    throw new Error(
      `PostgreSQL rehearsal URL must target ${EXPECTED_HOST}:${EXPECTED_PORT}/${EXPECTED_DATABASE}.`,
    );
  }
  if (parsed.pathname !== `/${EXPECTED_DATABASE}`) {
    throw new Error(`PostgreSQL rehearsal URL must target database "${EXPECTED_DATABASE}".`);
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('PostgreSQL rehearsal URL must not contain query parameters or fragments.');
  }

  return connectionString;
}

function isLoopbackAddress(address: string | null): boolean {
  if (!address) {
    return false;
  }
  const normalized = address.split('/')[0]?.trim() ?? '';
  return normalized === '127.0.0.1' || normalized === '::1';
}

async function verifyServerAndSchema(client: pg.PoolClient, schema: string): Promise<void> {
  const serverInfo = await client.query<{
    database_name: string;
    server_version_num: number;
    server_addr: string | null;
  }>(
    `SELECT
       current_database() AS database_name,
       current_setting('server_version_num')::int AS server_version_num,
       host(inet_server_addr()) AS server_addr`,
  );

  const info = serverInfo.rows[0];
  if (!info) {
    throw new Error('Failed to inspect PostgreSQL server metadata.');
  }
  if (info.database_name !== EXPECTED_DATABASE) {
    throw new Error(`Expected PostgreSQL database "${EXPECTED_DATABASE}".`);
  }
  const majorVersion = Math.floor(info.server_version_num / 10_000);
  if (majorVersion !== EXPECTED_PG_MAJOR) {
    throw new Error(`Expected PostgreSQL major version ${EXPECTED_PG_MAJOR}, got ${majorVersion}.`);
  }
  if (!isLoopbackAddress(info.server_addr)) {
    throw new Error('PostgreSQL rehearsal server must be reachable only on a loopback address.');
  }

  const schemaCheck = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.schemata
       WHERE schema_name = $1
     ) AS exists`,
    [schema],
  );
  if (!schemaCheck.rows[0]?.exists) {
    throw new Error(`PostgreSQL rehearsal schema "${schema}" does not exist.`);
  }

  const tableCheck = await client.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = $1
       AND table_type = 'BASE TABLE'
       AND table_name = ANY($2::text[])`,
    [schema, [...REQUIRED_TABLES]],
  );
  const foundTables = new Set(tableCheck.rows.map((row) => row.table_name));
  const missingTables = REQUIRED_TABLES.filter((table) => !foundTables.has(table));
  if (missingTables.length > 0) {
    throw new Error(
      `PostgreSQL rehearsal schema "${schema}" is missing required tables: ${missingTables.join(', ')}.`,
    );
  }

  const sessionIdCheck = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'sessions'
         AND column_name = 'id'
     ) AS exists`,
    [schema],
  );
  if (!sessionIdCheck.rows[0]?.exists) {
    throw new Error(`PostgreSQL rehearsal schema "${schema}" is missing sessions.id column.`);
  }
}

export async function openPostgresRehearsal(schema: string, reviewModel?: ModelClient, team?: TeamKnowledge): Promise<PostgresRehearsalHandle> {
  assertValidSchemaName(schema);
  const connectionString = resolveRehearsalConnectionString();

  const pool = new pg.Pool({
    connectionString,
    max: POOL_MAX_CONNECTIONS,
    connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS,
  });
  // A disconnected idle client is evicted by pg. Avoid printing connection details.
  pool.on('error', () => console.warn('演练库空闲连接中断。'));

  try {
    const client = await pool.connect();
    let discardPreflight = false;
    try {
      await verifyServerAndSchema(client, schema);
      await prepareFileBindings(client, schema);
    } catch (error) {
      discardPreflight = true;
      throw error;
    } finally {
      client.release(discardPreflight);
    }

    const auth = await PostgresAccountAuth.create(pool, schema, '', 'member');
    const workbench = new PostgresWorkbench(pool, schema);

    const memoryJobs = new PostgresMemoryJobs(pool, schema, input => extractPersonalMemory(input));
    const wiki = new PostgresWikiReview(pool, schema, reviewModel, { pinned: confirmedDigest() });
    let listener: pg.Client | undefined;
    let stopping = false;
    let reconnect: NodeJS.Timeout | undefined;
    async function watchImports() {
      if (listener || stopping) return;
      const client = new pg.Client({ connectionString, connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS });
      listener = client;
      client.on('notification', event => {
        if (!stopping && event.channel === 'leader_wiki_change' && event.payload === schema) void wiki.run();
      });
      client.on('error', () => console.warn('Wiki 导入通知连接中断。'));
      client.once('end', () => {
        if (listener !== client || stopping) return;
        listener = undefined;
        reconnect = setTimeout(() => {
          void watchImports().catch(() => console.warn('Wiki 导入通知重连失败。'));
        }, 2000);
        reconnect.unref();
      });
      try {
        await client.connect();
        await client.query('LISTEN leader_wiki_change');
        // Pick up changes committed before LISTEN or during a reconnect.
        void wiki.run();
      } catch (error) {
        await client.end().catch(() => {});
        throw error;
      }
    }

    return {
      pool, wiki, memoryJobs, watchImports, team,
      auth,
      workbench,
      knowledge: new AgentKnowledge(pool, schema, team),
      personal: new PostgresPersonalStore(pool, schema),
      evidence: new PostgresEvidenceStore(pool, schema, team),
      retry: (ownerId, runId) => retryFailed(pool, schema, ownerId, runId),
      async search(
        ownerId: string,
        query: string,
        conditions?: SearchConditions,
        agent = false,
      ): Promise<PostgresRehearsalSearchResult> {
        if (!ownerId || ownerId.trim() !== ownerId) {
          throw new Error('PostgreSQL rehearsal search requires a non-empty ownerId without padding.');
        }

        const client = await pool.connect();
        let inTransaction = false;
        let discardConnection = false;
        try {
          await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
          inTransaction = true;
          await client.query(`SET LOCAL search_path TO "${schema}", pg_catalog`);

          const ownerCheck = await client.query('SELECT 1 FROM sessions WHERE id = $1', [ownerId]);
          if (ownerCheck.rows.length === 0) {
            throw new Error(`PostgreSQL rehearsal search owner not found`);
          }

          const { pages, passages } = agent
            ? { pages: [], passages: await searchKnowledge(client, query, conditions, ownerId, 'bm25') }
            : await searchWithWiki(client, query, conditions, ownerId);

          await client.query('ROLLBACK');
          inTransaction = false;
          const shared = passages.filter(passage => !isLinkedKnowledgeId(passage.documentId));
          const linked = team?.search(query, conditions) ?? [];
          return { pages, passages: team ? team.rank([...shared, ...linked], query) : shared };
        } catch (error) {
          discardConnection = true;
          if (inTransaction) {
            try {
              await client.query('ROLLBACK');
            } catch {
              // Connection will be discarded on release.
            }
          }
          throw error;
        } finally {
          client.release(discardConnection);
        }
      },
      async close() {
        stopping = true;
        clearTimeout(reconnect);
        try {
          await listener?.end();
        } finally {
          await Promise.allSettled([memoryJobs.stop(), wiki.stop()]);
          try { await pool.end(); } finally { team?.close(); }
        }
      },
    };
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}
