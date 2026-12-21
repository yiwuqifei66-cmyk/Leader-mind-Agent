import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { Client } from 'pg';

import { profile } from './profile.js';

export const SCHEMA_NAME_PATTERN = profile.pattern;
export const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
export const REQUIRED_PG_DATABASE = profile.database;
export const REQUIRED_PG_MAJOR = 17;

export const APPROVED_TABLES: ReadonlySet<string> = new Set([
  'feedback',
  'trial_feedback',
  'attachments',
  'canonical_documents',
  'conversations',
  'knowledge_canonical_links',
  'knowledge_change_events',
  'knowledge_documents',
  'knowledge_file_history',
  'knowledge_files',
  'knowledge_passages',
  'leader_script_drafts',
  'messages',
  'personal_knowledge_uploads',
  'personal_memory_extractions',
  'personal_memory_index',
  'personal_memory_items',
  'personal_memory_jobs',
  'personal_memory_settings',
  'personal_memory_tombstones',
  'run_references',
  'runs',
  'sessions',
  'wiki_auto_reviews',
  'wiki_catalog_doc_state',
  'wiki_catalog_draft_members',
  'wiki_catalog_jobs',
  'wiki_catalog_links',
  'wiki_catalog_members',
  'wiki_catalog_meta',
  'wiki_catalog_nodes',
  'wiki_catalog_proposals',
  'wiki_change_requests',
  'wiki_gap_events',
  'wiki_gaps',
  'wiki_issues',
  'wiki_links',
  'wiki_logs',
  'wiki_maintenance_doc_state',
  'wiki_maintenance_meta',
  'wiki_maintenance_tasks',
  'wiki_origin_links',
  'wiki_page_versions',
  'wiki_pages',
  'wiki_source_assessments',
  'wiki_sources',
  'workbench_account_events',
  'workbench_account_grants',
  'workbench_account_sessions',
  'workbench_accounts',
]);

const IGNORED_VIRTUAL_TABLES: ReadonlySet<string> = new Set([
  'knowledge_search',
  'wiki_search',
]);

const IGNORED_SHADOW_TABLES: ReadonlySet<string> = new Set([
  'knowledge_search_data',
  'knowledge_search_idx',
  'knowledge_search_content',
  'knowledge_search_docsize',
  'knowledge_search_config',
  'wiki_search_data',
  'wiki_search_idx',
  'wiki_search_content',
  'wiki_search_docsize',
  'wiki_search_config',
]);

const ALLOWED_FK_ACTIONS: ReadonlySet<string> = new Set([
  'NO ACTION',
  'RESTRICT',
  'CASCADE',
  'SET NULL',
  'SET DEFAULT',
]);

const ALLOWED_STATUS_PARTIAL_VALUES: ReadonlySet<string> = new Set([
  'pending',
  'running',
]);

export class MigrationError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
  }
}

export interface MigrateOptions {
  apply?: boolean;
  withSearch?: boolean;
}

export interface TableMigrationSummary {
  table: string;
  rowCount: number;
  digest: string;
  hasSyntheticRowid: boolean;
  identityColumn: string;
  expectedSequenceValue: string;
  checkCount: number;
  indexCount: number;
  foreignKeyCount: number;
}

export interface MigrationReport {
  mode: 'dry-run' | 'apply';
  schema: string;
  schemaExisted: boolean;
  applied: boolean;
  totalRows: number;
  tables: TableMigrationSummary[];
  verification?: VerificationReport;
}

export interface TableVerificationResult {
  table: string;
  sourceRowCount: number;
  targetRowCount: number;
  sourceDigest: string;
  targetDigest: string;
  rowCountMatch: boolean;
  digestMatch: boolean;
  keysMatch: boolean;
  checksMatch: boolean;
  sequenceMatch: boolean;
  mismatches: string[];
}

export interface VerificationReport {
  ok: boolean;
  schema: string;
  tables: TableVerificationResult[];
  mismatches: string[];
}

type ColumnAffinity = 'integer' | 'real' | 'text' | 'blob';

interface ColumnSpec {
  cid: number;
  name: string;
  sqliteType: string;
  affinity: ColumnAffinity;
  pgType: string;
  notNull: boolean;
  defaultSql: string | null;
  pkOrder: number;
  isIntegerPkAlias: boolean;
}

interface UniqueConstraintSpec {
  name: string;
  columns: string[];
}

interface IndexColumnSpec {
  name: string;
  desc: boolean;
}

interface IndexSpec {
  name: string;
  unique: boolean;
  columns: IndexColumnSpec[];
  whereSql: string | null;
}

interface ForeignKeySpec {
  id: number;
  name: string;
  fromColumns: string[];
  toTable: string;
  toColumns: string[];
  onDelete: string;
  onUpdate: string;
}

interface CheckConstraintSpec {
  name: string;
  expressionSql: string;
}

interface TableSpec {
  name: string;
  columns: ColumnSpec[];
  pkColumns: string[];
  hasIntegerPkAlias: boolean;
  hasSyntheticRowid: boolean;
  identityColumn: string;
  uniqueConstraints: UniqueConstraintSpec[];
  indexes: IndexSpec[];
  foreignKeys: ForeignKeySpec[];
  checks: CheckConstraintSpec[];
  sqliteSequence: bigint;
}

type SqlTokenType = 'word' | 'string' | 'number' | 'symbol' | 'ident';

interface SqlToken {
  type: SqlTokenType;
  value: string;
}

interface SqliteMasterRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

interface TableXInfoRow {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
  hidden: number;
}

interface IndexListRow {
  seq: number;
  name: string;
  unique: number;
  origin: string;
  partial: number;
}

interface IndexXInfoRow {
  seqno: number;
  cid: number;
  name: string | null;
  desc: number;
  coll: string;
  key: number;
}

interface ForeignKeyListRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string | null;
  on_update: string;
  on_delete: string;
  match: string;
}

export function validateSchemaName(schema: string): string {
  if (!SCHEMA_NAME_PATTERN.test(schema)) {
    throw new MigrationError(
      'INVALID_SCHEMA',
      'Target schema name must match ' + SCHEMA_NAME_PATTERN.source,
    );
  }
  return schema;
}

function validateIdentifier(name: string, label: string): string {
  if (!IDENTIFIER_PATTERN.test(name)) {
    throw new MigrationError(
      'INVALID_IDENTIFIER',
      `Invalid SQL identifier for ${label}.`,
    );
  }
  return name;
}

function quoteIdent(name: string): string {
  validateIdentifier(name, 'identifier');
  return `"${name}"`;
}

function quoteStringLiteral(value: string): string {
  if (value.includes('\u0000')) {
    throw new MigrationError(
      'INVALID_LITERAL',
      'String literal contains unsupported NUL byte.',
    );
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function buildConstraintName(prefix: string, table: string, suffix: string): string {
  const raw = `${prefix}_${table}_${suffix}`;
  if (raw.length <= 63 && IDENTIFIER_PATTERN.test(raw)) {
    return raw;
  }
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
  const head = `${prefix}_${table}`.slice(0, 63 - 13);
  const candidate = `${head}_${hash}`;
  return validateIdentifier(candidate, 'constraint name');
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) {
    return false;
  }
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

function isLoopbackServerAddr(addr: string | null | undefined): boolean {
  if (!addr) {
    return false;
  }
  const stripped = addr.trim().replace(/\/(32|128)$/, '');
  return stripped === '127.0.0.1' || stripped === '::1';
}

async function assertPgGuard(client: Client): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new MigrationError(
      'PRODUCTION_FORBIDDEN',
      'Migration is forbidden when NODE_ENV is production.',
    );
  }

  const clientHost = (client as unknown as { host?: string }).host;
  if (!isLoopbackHost(clientHost)) {
    throw new MigrationError(
      'PG_GUARD_FAILED',
      'PostgreSQL client host must be loopback (127.0.0.1, localhost, or ::1).',
    );
  }

  const res = await client.query<{
    db: string;
    server_addr: string | null;
    version_num: string;
  }>(
    "SELECT current_database() AS db, inet_server_addr()::text AS server_addr, current_setting('server_version_num') AS version_num",
  );
  const row = res.rows[0];
  if (!row) {
    throw new MigrationError('PG_GUARD_FAILED', 'Failed to inspect PostgreSQL server metadata.');
  }

  const versionNum = Number.parseInt(row.version_num, 10);
  const major = Math.floor(versionNum / 10000);
  if (!Number.isFinite(versionNum) || major !== REQUIRED_PG_MAJOR) {
    throw new MigrationError(
      'PG_GUARD_FAILED',
      `PostgreSQL major version must be ${REQUIRED_PG_MAJOR}.`,
    );
  }

  if (row.db !== REQUIRED_PG_DATABASE) {
    throw new MigrationError(
      'PG_GUARD_FAILED',
      `PostgreSQL database must be ${REQUIRED_PG_DATABASE}.`,
    );
  }

  if (!isLoopbackServerAddr(row.server_addr)) {
    throw new MigrationError(
      'PG_GUARD_FAILED',
      'PostgreSQL inet_server_addr() must be loopback (127.0.0.1 or ::1).',
    );
  }
}

async function pgSchemaExists(client: Client, schema: string): Promise<boolean> {
  const res = await client.query<{ exists: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists',
    [schema],
  );
  return res.rows[0]?.exists === true;
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    if (ch === undefined) {
      break;
    }

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i + 1 < len) {
        if (sql[i] === '*' && sql[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new MigrationError('SQL_PARSE_ERROR', 'Unterminated block comment in SQLite DDL.');
      }
      continue;
    }

    if (ch === "'") {
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        const c = sql[i];
        if (c === "'") {
          if (sql[i + 1] === "'") {
            val += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        val += c ?? '';
        i += 1;
      }
      if (!closed) {
        throw new MigrationError('SQL_PARSE_ERROR', 'Unterminated string literal in SQLite DDL.');
      }
      tokens.push({ type: 'string', value: val });
      continue;
    }

    if (ch === '"' || ch === '`' || ch === '[') {
      const closeCh = ch === '[' ? ']' : ch;
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        const c = sql[i];
        if (c === closeCh) {
          if (closeCh !== ']' && sql[i + 1] === closeCh) {
            val += closeCh;
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        val += c ?? '';
        i += 1;
      }
      if (!closed) {
        throw new MigrationError('SQL_PARSE_ERROR', 'Unterminated quoted identifier in SQLite DDL.');
      }
      tokens.push({ type: 'ident', value: val });
      continue;
    }

    if ((ch === '>' || ch === '<' || ch === '!') && sql[i + 1] === '=') {
      tokens.push({ type: 'symbol', value: `${ch}=` });
      i += 2;
      continue;
    }

    if (ch === '<' && sql[i + 1] === '>') {
      tokens.push({ type: 'symbol', value: '<>' });
      i += 2;
      continue;
    }

    if ('(),=><+-;'.includes(ch)) {
      tokens.push({ type: 'symbol', value: ch });
      i += 1;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let num = ch;
      i += 1;
      while (i < len && /[0-9._eE]/.test(sql[i] ?? '')) {
        num += sql[i] ?? '';
        i += 1;
      }
      tokens.push({ type: 'number', value: num });
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      let word = ch;
      i += 1;
      while (i < len && /[a-zA-Z0-9_]/.test(sql[i] ?? '')) {
        word += sql[i] ?? '';
        i += 1;
      }
      tokens.push({ type: 'word', value: word });
      continue;
    }

    throw new MigrationError('SQL_PARSE_ERROR', 'Unsupported token encountered in SQLite DDL.');
  }

  return tokens;
}

function stripOuterParens(tokens: SqlToken[]): SqlToken[] {
  let result = tokens;
  while (result.length >= 2) {
    const first = result[0];
    const last = result[result.length - 1];
    if (first?.type !== 'symbol' || first.value !== '(' || last?.type !== 'symbol' || last.value !== ')') {
      break;
    }
    let depth = 0;
    let wrapsEntire = true;
    for (let i = 0; i < result.length; i += 1) {
      const tok = result[i];
      if (tok?.type === 'symbol' && tok.value === '(') {
        depth += 1;
      } else if (tok?.type === 'symbol' && tok.value === ')') {
        depth -= 1;
        if (depth === 0 && i < result.length - 1) {
          wrapsEntire = false;
          break;
        }
      }
    }
    if (!wrapsEntire) {
      break;
    }
    result = result.slice(1, -1);
  }
  return result;
}

function parseIntegerTokenSequence(tokens: SqlToken[], startIdx: number): { value: bigint; nextIdx: number } | null {
  const first = tokens[startIdx];
  if (!first) {
    return null;
  }
  let sign = '';
  let idx = startIdx;
  if (first.type === 'symbol' && (first.value === '-' || first.value === '+')) {
    sign = first.value;
    idx += 1;
  }
  const numTok = tokens[idx];
  if (!numTok || numTok.type !== 'number' || !/^\d+$/.test(numTok.value)) {
    return null;
  }
  try {
    const parsed = BigInt(`${sign}${numTok.value}`);
    return { value: parsed, nextIdx: idx + 1 };
  } catch {
    return null;
  }
}

function extractColumnIdentifier(token: SqlToken | undefined, validColumns: ReadonlySet<string>): string | null {
  if (!token || (token.type !== 'word' && token.type !== 'ident')) {
    return null;
  }
  if (!validColumns.has(token.value)) {
    return null;
  }
  return validateIdentifier(token.value, 'column');
}

function parseSafeCheckTokens(tokens: SqlToken[], validColumns: ReadonlySet<string>, tableName: string): string {
  const inner = stripOuterParens(tokens);
  if (inner.length < 3) {
    throw new MigrationError(
      'UNSUPPORTED_CHECK_CONSTRAINT',
      `Unsupported CHECK constraint syntax on table ${tableName}.`,
    );
  }

  const col0 = extractColumnIdentifier(inner[0], validColumns);
  if (!col0) {
    throw new MigrationError(
      'UNSUPPORTED_CHECK_CONSTRAINT',
      `Unsupported CHECK constraint column reference on table ${tableName}.`,
    );
  }

  const op = inner[1];

  // Pattern 1: <col> IN (quoted text or integers)
  if (op?.type === 'word' && op.value.toUpperCase() === 'IN') {
    const openParen = inner[2];
    const closeParen = inner[inner.length - 1];
    if (
      openParen?.type !== 'symbol' ||
      openParen.value !== '(' ||
      closeParen?.type !== 'symbol' ||
      closeParen.value !== ')'
    ) {
      throw new MigrationError(
        'UNSUPPORTED_CHECK_CONSTRAINT',
        `Malformed IN CHECK constraint on table ${tableName}.`,
      );
    }

    const listTokens = inner.slice(3, -1);
    if (listTokens.length === 0) {
      throw new MigrationError(
        'UNSUPPORTED_CHECK_CONSTRAINT',
        `Empty IN CHECK constraint on table ${tableName}.`,
      );
    }

    const renderedItems: string[] = [];
    let i = 0;
    while (i < listTokens.length) {
      const tok = listTokens[i];
      if (!tok) {
        break;
      }
      if (tok.type === 'string') {
        renderedItems.push(quoteStringLiteral(tok.value));
        i += 1;
      } else {
        const intParsed = parseIntegerTokenSequence(listTokens, i);
        if (!intParsed) {
          throw new MigrationError(
            'UNSUPPORTED_CHECK_CONSTRAINT',
            `Unsupported literal in IN CHECK constraint on table ${tableName}.`,
          );
        }
        renderedItems.push(intParsed.value.toString());
        i = intParsed.nextIdx;
      }

      if (i < listTokens.length) {
        const sep = listTokens[i];
        if (sep?.type !== 'symbol' || sep.value !== ',') {
          throw new MigrationError(
            'UNSUPPORTED_CHECK_CONSTRAINT',
            `Expected comma in IN CHECK constraint on table ${tableName}.`,
          );
        }
        i += 1;
        if (i >= listTokens.length) {
          throw new MigrationError(
            'UNSUPPORTED_CHECK_CONSTRAINT',
            `Trailing comma in IN CHECK constraint on table ${tableName}.`,
          );
        }
      }
    }

    return `${quoteIdent(col0)} IN (${renderedItems.join(', ')})`;
  }

  // Pattern 2: <col> >= 1 (also safely permits >= 0 / positive integer constants)
  if (op?.type === 'symbol' && op.value === '>=') {
    const intParsed = parseIntegerTokenSequence(inner, 2);
    if (!intParsed || intParsed.nextIdx !== inner.length || intParsed.value !== 1n) {
      throw new MigrationError(
        'UNSUPPORTED_CHECK_CONSTRAINT',
        `Unsupported >= CHECK constraint on table ${tableName}; only >= 1 is permitted.`,
      );
    }
    return `${quoteIdent(col0)} >= 1`;
  }

  // Pattern 3: <col1> = 0 OR <col2> = 0 (e.g. active = 0 OR withdrawn = 0)
  if (
    inner.length === 7 &&
    op?.type === 'symbol' &&
    op.value === '=' &&
    inner[2]?.type === 'number' &&
    inner[2].value === '0' &&
    inner[3]?.type === 'word' &&
    inner[3].value.toUpperCase() === 'OR' &&
    inner[5]?.type === 'symbol' &&
    inner[5].value === '=' &&
    inner[6]?.type === 'number' &&
    inner[6].value === '0'
  ) {
    const col1 = extractColumnIdentifier(inner[4], validColumns);
    if (col1) {
      return `${quoteIdent(col0)} = 0 OR ${quoteIdent(col1)} = 0`;
    }
  }

  throw new MigrationError(
    'UNSUPPORTED_CHECK_CONSTRAINT',
    `Unsupported CHECK constraint syntax on table ${tableName}.`,
  );
}

function inspectCreateTableSql(
  tableSql: string,
  tableName: string,
  validColumns: ReadonlySet<string>,
): { checks: CheckConstraintSpec[]; hasWithoutRowid: boolean; hasPkDesc: boolean } {
  const tokens = tokenizeSql(tableSql);
  let openIdx = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok?.type === 'symbol' && tok.value === '(') {
      openIdx = i;
      break;
    }
  }
  if (openIdx === -1) {
    throw new MigrationError('UNSAFE_TABLE_SHAPE', `Unable to parse CREATE TABLE definition for ${tableName}.`);
  }

  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok?.type === 'symbol' && tok.value === '(') {
      depth += 1;
    } else if (tok?.type === 'symbol' && tok.value === ')') {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx === -1) {
    throw new MigrationError('UNSAFE_TABLE_SHAPE', `Unbalanced parentheses in CREATE TABLE for ${tableName}.`);
  }

  const trailingWords = tokens
    .slice(closeIdx + 1)
    .filter((t) => t.type === 'word')
    .map((t) => t.value.toUpperCase());
  const hasWithoutRowid =
    trailingWords.includes('WITHOUT') && trailingWords.includes('ROWID');

  const bodyTokens = tokens.slice(openIdx + 1, closeIdx);
  let hasPkDesc = false;
  for (let i = 0; i + 2 < bodyTokens.length; i += 1) {
    const t0 = bodyTokens[i];
    const t1 = bodyTokens[i + 1];
    const t2 = bodyTokens[i + 2];
    if (
      t0?.type === 'word' &&
      t0.value.toUpperCase() === 'PRIMARY' &&
      t1?.type === 'word' &&
      t1.value.toUpperCase() === 'KEY' &&
      t2?.type === 'word' &&
      t2.value.toUpperCase() === 'DESC'
    ) {
      hasPkDesc = true;
    }
  }

  const checks: CheckConstraintSpec[] = [];
  let i = 0;
  while (i < bodyTokens.length) {
    const tok = bodyTokens[i];
    if (tok?.type === 'word' && tok.value.toUpperCase() === 'CHECK') {
      const next = bodyTokens[i + 1];
      if (next?.type !== 'symbol' || next.value !== '(') {
        throw new MigrationError(
          'UNSUPPORTED_CHECK_CONSTRAINT',
          `Malformed CHECK clause on table ${tableName}.`,
        );
      }
      let checkDepth = 0;
      let checkEnd = -1;
      for (let j = i + 1; j < bodyTokens.length; j += 1) {
        const ct = bodyTokens[j];
        if (ct?.type === 'symbol' && ct.value === '(') {
          checkDepth += 1;
        } else if (ct?.type === 'symbol' && ct.value === ')') {
          checkDepth -= 1;
          if (checkDepth === 0) {
            checkEnd = j;
            break;
          }
        }
      }
      if (checkEnd === -1) {
        throw new MigrationError(
          'UNSUPPORTED_CHECK_CONSTRAINT',
          `Unbalanced CHECK clause on table ${tableName}.`,
        );
      }
      const checkTokens = bodyTokens.slice(i + 2, checkEnd);
      const exprSql = parseSafeCheckTokens(checkTokens, validColumns, tableName);
      checks.push({
        name: buildConstraintName('chk', tableName, String(checks.length + 1)),
        expressionSql: exprSql,
      });
      i = checkEnd + 1;
      continue;
    }
    i += 1;
  }

  return { checks, hasWithoutRowid, hasPkDesc };
}

function parseSinglePartialPredicate(
  tokens: SqlToken[],
  validColumns: ReadonlySet<string>,
  indexName: string,
): string {
  const inner = stripOuterParens(tokens);
  const col = extractColumnIdentifier(inner[0], validColumns);
  if (!col) {
    throw new MigrationError(
      'UNSUPPORTED_PARTIAL_INDEX',
      `Unsupported partial index predicate column on index ${indexName}.`,
    );
  }

  // <col> = 1
  if (
    inner.length === 3 &&
    inner[1]?.type === 'symbol' &&
    inner[1].value === '=' &&
    inner[2]?.type === 'number' &&
    inner[2].value === '1'
  ) {
    return `${quoteIdent(col)} = 1`;
  }

  // <col> = 'pending' | 'running'
  if (
    inner.length === 3 &&
    inner[1]?.type === 'symbol' &&
    inner[1].value === '=' &&
    inner[2]?.type === 'string' &&
    ALLOWED_STATUS_PARTIAL_VALUES.has(inner[2].value)
  ) {
    return `${quoteIdent(col)} = ${quoteStringLiteral(inner[2].value)}`;
  }

  // <col> = 'pending' OR <col> = 'running'
  if (
    inner.length === 7 &&
    inner[1]?.type === 'symbol' &&
    inner[1].value === '=' &&
    inner[2]?.type === 'string' &&
    ALLOWED_STATUS_PARTIAL_VALUES.has(inner[2].value) &&
    inner[3]?.type === 'word' &&
    inner[3].value.toUpperCase() === 'OR' &&
    inner[5]?.type === 'symbol' &&
    inner[5].value === '=' &&
    inner[6]?.type === 'string' &&
    ALLOWED_STATUS_PARTIAL_VALUES.has(inner[6].value)
  ) {
    const col2 = extractColumnIdentifier(inner[4], validColumns);
    if (col2 === col) {
      return `(${quoteIdent(col)} = ${quoteStringLiteral(inner[2].value)} OR ${quoteIdent(col)} = ${quoteStringLiteral(inner[6].value)})`;
    }
  }

  // <col> IN ('pending', 'running')
  if (
    inner.length >= 5 &&
    inner[1]?.type === 'word' &&
    inner[1].value.toUpperCase() === 'IN' &&
    inner[2]?.type === 'symbol' &&
    inner[2].value === '(' &&
    inner[inner.length - 1]?.type === 'symbol' &&
    inner[inner.length - 1]?.value === ')'
  ) {
    const listTokens = inner.slice(3, -1);
    const values: string[] = [];
    for (let i = 0; i < listTokens.length; i += 2) {
      const valTok = listTokens[i];
      if (!valTok || valTok.type !== 'string' || !ALLOWED_STATUS_PARTIAL_VALUES.has(valTok.value)) {
        throw new MigrationError(
          'UNSUPPORTED_PARTIAL_INDEX',
          `Unsupported IN value in partial index ${indexName}.`,
        );
      }
      values.push(quoteStringLiteral(valTok.value));
      if (i + 1 < listTokens.length) {
        const sep = listTokens[i + 1];
        if (sep?.type !== 'symbol' || sep.value !== ',') {
          throw new MigrationError(
            'UNSUPPORTED_PARTIAL_INDEX',
            `Malformed IN predicate in partial index ${indexName}.`,
          );
        }
      }
    }
    if (values.length > 0) {
      return `${quoteIdent(col)} IN (${values.join(', ')})`;
    }
  }

  // <col> IS NULL
  if (
    inner.length === 3 &&
    inner[1]?.type === 'word' &&
    inner[1].value.toUpperCase() === 'IS' &&
    inner[2]?.type === 'word' &&
    inner[2].value.toUpperCase() === 'NULL'
  ) {
    return `${quoteIdent(col)} IS NULL`;
  }

  // <col> IS NOT NULL
  if (
    inner.length === 4 &&
    inner[1]?.type === 'word' &&
    inner[1].value.toUpperCase() === 'IS' &&
    inner[2]?.type === 'word' &&
    inner[2].value.toUpperCase() === 'NOT' &&
    inner[3]?.type === 'word' &&
    inner[3].value.toUpperCase() === 'NULL'
  ) {
    return `${quoteIdent(col)} IS NOT NULL`;
  }

  throw new MigrationError(
    'UNSUPPORTED_PARTIAL_INDEX',
    `Unsupported partial index WHERE predicate on index ${indexName}.`,
  );
}

function parseSafePartialIndexWhere(
  indexSql: string | null,
  validColumns: ReadonlySet<string>,
  indexName: string,
): string {
  if (!indexSql) {
    throw new MigrationError(
      'UNSUPPORTED_PARTIAL_INDEX',
      `Missing SQL definition for partial index ${indexName}.`,
    );
  }

  const tokens = tokenizeSql(indexSql);
  let depth = 0;
  let whereIdx = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok?.type === 'symbol' && tok.value === '(') {
      depth += 1;
    } else if (tok?.type === 'symbol' && tok.value === ')') {
      depth -= 1;
    } else if (depth === 0 && tok?.type === 'word' && tok.value.toUpperCase() === 'WHERE') {
      whereIdx = i;
      break;
    }
  }

  if (whereIdx === -1 || whereIdx + 1 >= tokens.length) {
    throw new MigrationError(
      'UNSUPPORTED_PARTIAL_INDEX',
      `Missing WHERE clause in partial index ${indexName}.`,
    );
  }

  const whereTokens = tokens.slice(whereIdx + 1);
  // Split top-level AND clauses
  const clauses: SqlToken[][] = [];
  let current: SqlToken[] = [];
  let pDepth = 0;
  for (const tok of whereTokens) {
    if (tok.type === 'symbol' && tok.value === '(') {
      pDepth += 1;
      current.push(tok);
    } else if (tok.type === 'symbol' && tok.value === ')') {
      pDepth -= 1;
      current.push(tok);
    } else if (pDepth === 0 && tok.type === 'word' && tok.value.toUpperCase() === 'AND') {
      if (current.length === 0) {
        throw new MigrationError(
          'UNSUPPORTED_PARTIAL_INDEX',
          `Malformed AND in partial index ${indexName}.`,
        );
      }
      clauses.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (current.length === 0) {
    throw new MigrationError(
      'UNSUPPORTED_PARTIAL_INDEX',
      `Empty WHERE predicate in partial index ${indexName}.`,
    );
  }
  clauses.push(current);

  return clauses
    .map((clause) => parseSinglePartialPredicate(clause, validColumns, indexName))
    .join(' AND ');
}

function mapSqliteType(rawType: string, tableName: string, colName: string): { affinity: ColumnAffinity; pgType: string } {
  const normalized = rawType.trim().toUpperCase().replace(/\s+/g, ' ');
  if (
    normalized === 'INTEGER' ||
    normalized === 'INT' ||
    normalized === 'BIGINT' ||
    normalized === 'SMALLINT' ||
    normalized === 'TINYINT' ||
    normalized === 'MEDIUMINT' ||
    normalized === 'INT2' ||
    normalized === 'INT8'
  ) {
    return { affinity: 'integer', pgType: 'BIGINT' };
  }
  if (
    normalized === 'TEXT' ||
    normalized === 'CLOB' ||
    /^(?:N?VARCHAR|N?CHAR|CHARACTER)\s*\(\s*\d+\s*\)$/.test(normalized)
  ) {
    return { affinity: 'text', pgType: 'TEXT' };
  }
  if (
    normalized === 'REAL' ||
    normalized === 'DOUBLE' ||
    normalized === 'DOUBLE PRECISION' ||
    normalized === 'FLOAT'
  ) {
    return { affinity: 'real', pgType: 'DOUBLE PRECISION' };
  }
  if (normalized === 'BLOB') {
    return { affinity: 'blob', pgType: 'BYTEA' };
  }

  throw new MigrationError(
    'UNSUPPORTED_COLUMN_TYPE',
    `Unsupported column type on ${tableName}.${colName}.`,
  );
}

function parseSafeDefault(
  dfltValue: string | null,
  affinity: ColumnAffinity,
  tableName: string,
  colName: string,
): string | null {
  if (dfltValue === null) {
    return null;
  }

  const trimmed = dfltValue.trim();
  if (trimmed.toUpperCase() === 'NULL') {
    return 'NULL';
  }
  if (trimmed.toUpperCase() === 'CURRENT_TIMESTAMP') {
    return 'CURRENT_TIMESTAMP';
  }
  if (trimmed.toUpperCase() === 'CURRENT_DATE') {
    return 'CURRENT_DATE';
  }
  if (trimmed.toUpperCase() === 'CURRENT_TIME') {
    return 'CURRENT_TIME';
  }
  if (/^\(\s*datetime\s*\(\s*'now'\s*\)\s*\)$/i.test(trimmed)) {
    return "(to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))";
  }

  const tokens = stripOuterParens(tokenizeSql(trimmed));
  if (tokens.length === 1) {
    const tok = tokens[0];
    if (tok?.type === 'string') {
      return quoteStringLiteral(tok.value);
    }
    if (tok?.type === 'word' && tok.value.toUpperCase() === 'NULL') {
      return 'NULL';
    }
    if (tok?.type === 'word' && tok.value.toUpperCase() === 'CURRENT_TIMESTAMP') {
      return 'CURRENT_TIMESTAMP';
    }
    if (tok?.type === 'number') {
      if (/^\d+$/.test(tok.value)) {
        return BigInt(tok.value).toString();
      }
      if (/^\d+\.\d*(?:[eE][+-]?\d+)?$/.test(tok.value)) {
        const parsed = Number(tok.value);
        if (Number.isFinite(parsed)) {
          return String(parsed);
        }
      }
    }
  }

  const signedInt = parseIntegerTokenSequence(tokens, 0);
  if (signedInt && signedInt.nextIdx === tokens.length) {
    return signedInt.value.toString();
  }

  if (
    tokens.length === 2 &&
    tokens[0]?.type === 'symbol' &&
    (tokens[0].value === '-' || tokens[0].value === '+') &&
    tokens[1]?.type === 'number' &&
    /^\d+\.\d*(?:[eE][+-]?\d+)?$/.test(tokens[1].value)
  ) {
    const parsed = Number(`${tokens[0].value}${tokens[1].value}`);
    if (Number.isFinite(parsed)) {
      return String(parsed);
    }
  }

  if (affinity === 'blob') {
    const hexMatch = /^X'([0-9a-fA-F]*)'$/i.exec(trimmed);
    const hexBody = hexMatch?.[1];
    if (hexBody !== undefined && hexBody.length % 2 === 0) {
      return `'\\x${hexBody.toLowerCase()}'::bytea`;
    }
  }

  throw new MigrationError(
    'UNSUPPORTED_DEFAULT',
    `Unsupported column default expression on ${tableName}.${colName}.`,
  );
}

function isIgnoredSqliteInternal(name: string): boolean {
  return name.startsWith('sqlite_');
}

function inspectSqliteSchema(source: DatabaseSync): TableSpec[] {
  // 1. Integrity check
  const qcRows = source.prepare('PRAGMA quick_check').all() as Array<Record<string, SQLOutputValue>>;
  if (qcRows.length !== 1 || qcRows[0]?.quick_check !== 'ok') {
    throw new MigrationError('SQLITE_INTEGRITY_FAILED', 'SQLite PRAGMA quick_check failed.');
  }

  // 2. Foreign key check
  const fkCheckRows = source.prepare('PRAGMA foreign_key_check').all() as Array<Record<string, SQLOutputValue>>;
  if (fkCheckRows.length > 0) {
    const firstTable = typeof fkCheckRows[0]?.table === 'string' ? fkCheckRows[0].table : 'unknown';
    throw new MigrationError(
      'SQLITE_FK_VIOLATION',
      `SQLite foreign key check failed with ${fkCheckRows.length} violation(s) (first table: ${firstTable}).`,
    );
  }

  // 3. Inspect sqlite_master and PRAGMA main.table_list
  const masterRows = source
    .prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name')
    .all() as unknown as SqliteMasterRow[];
  const tableListRows = source
    .prepare('PRAGMA main.table_list')
    .all() as Array<Record<string, SQLOutputValue>>;
  const tableTypeByName = new Map<string, string>();
  for (const entry of tableListRows) {
    if (entry.schema === 'main' && typeof entry.name === 'string' && typeof entry.type === 'string') {
      tableTypeByName.set(entry.name, entry.type);
    }
  }

  const validIgnoredVirtualTables = new Set<string>();
  for (const row of masterRows) {
    if (
      row.type === 'table' &&
      IGNORED_VIRTUAL_TABLES.has(row.name) &&
      tableTypeByName.get(row.name) === 'virtual' &&
      typeof row.sql === 'string' &&
      /^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\b/i.test(row.sql)
    ) {
      validIgnoredVirtualTables.add(row.name);
    }
  }

  const validIgnoredShadowTables = new Set<string>();
  for (const row of masterRows) {
    if (
      row.type === 'table' &&
      IGNORED_SHADOW_TABLES.has(row.name) &&
      tableTypeByName.get(row.name) === 'shadow' &&
      Array.from(validIgnoredVirtualTables).some((vt) => row.name.startsWith(`${vt}_`))
    ) {
      validIgnoredShadowTables.add(row.name);
    }
  }

  const approvedTableRows = new Map<string, SqliteMasterRow>();
  const indexSqlByName = new Map<string, string | null>();
  let hasSqliteSequence = false;

  for (const row of masterRows) {
    if (isIgnoredSqliteInternal(row.name)) {
      if (row.type === 'table' && row.name === 'sqlite_sequence') {
        hasSqliteSequence = true;
      }
      continue;
    }

    if (row.type === 'view') {
      throw new MigrationError('UNSUPPORTED_OBJECT', `Unsupported SQLite view: ${row.name}.`);
    }

    if (row.type === 'trigger') {
      throw new MigrationError('UNSUPPORTED_OBJECT', `Unsupported SQLite trigger: ${row.name}.`);
    }

    if (row.type === 'table') {
      const isVirtual = typeof row.sql === 'string' && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(row.sql);
      if (isVirtual) {
        if (validIgnoredVirtualTables.has(row.name)) {
          continue;
        }
        throw new MigrationError('UNSUPPORTED_OBJECT', `Unsupported virtual table: ${row.name}.`);
      }

      if (validIgnoredShadowTables.has(row.name)) {
        continue;
      }

      if (!APPROVED_TABLES.has(row.name)) {
        throw new MigrationError('UNKNOWN_TABLE', `Unapproved SQLite table: ${row.name}.`);
      }

      validateIdentifier(row.name, 'table');
      approvedTableRows.set(row.name, row);
      continue;
    }

    if (row.type === 'index') {
      if (
        isIgnoredSqliteInternal(row.tbl_name) ||
        validIgnoredVirtualTables.has(row.tbl_name) ||
        validIgnoredShadowTables.has(row.tbl_name)
      ) {
        continue;
      }
      indexSqlByName.set(row.name, row.sql);
      continue;
    }

    throw new MigrationError('UNSUPPORTED_OBJECT', `Unsupported SQLite object type: ${row.type}.`);
  }

  if (approvedTableRows.size === 0) {
    throw new MigrationError('EMPTY_SOURCE', 'SQLite source contains no approved tables to migrate.');
  }

  // 4. Read sqlite_sequence if present
  const sqliteSequences = new Map<string, bigint>();
  if (hasSqliteSequence) {
    const seqStmt = source.prepare('SELECT name, seq FROM sqlite_sequence');
    seqStmt.setReadBigInts(true);
    const seqRows = seqStmt.all() as Array<Record<string, SQLOutputValue>>;
    for (const r of seqRows) {
      if (typeof r.name === 'string' && typeof r.seq === 'bigint') {
        sqliteSequences.set(r.name, r.seq);
      }
    }
  }

  // 5. Build TableSpec for each approved table
  const sortedTableNames = Array.from(approvedTableRows.keys()).sort();
  const tableSpecs: TableSpec[] = [];
  const tableSpecMap = new Map<string, TableSpec>();

  for (const tableName of sortedTableNames) {
    const masterRow = approvedTableRows.get(tableName);
    if (!masterRow || !masterRow.sql) {
      throw new MigrationError('UNSAFE_TABLE_SHAPE', `Missing SQL definition for table ${tableName}.`);
    }

    const xinfoRows = source
      .prepare(`PRAGMA table_xinfo(${quoteIdent(tableName)})`)
      .all() as unknown as TableXInfoRow[];

    if (xinfoRows.length === 0) {
      throw new MigrationError('UNSAFE_TABLE_SHAPE', `Table ${tableName} has no columns.`);
    }

    const validColumns = new Set<string>();
    for (const col of xinfoRows) {
      if (col.hidden !== 0) {
        throw new MigrationError(
          'UNSAFE_TABLE_SHAPE',
          `Table ${tableName} contains unsupported generated or hidden column ${col.name}.`,
        );
      }
      validateIdentifier(col.name, `${tableName} column`);
      validColumns.add(col.name);
    }

    const { checks, hasWithoutRowid, hasPkDesc } = inspectCreateTableSql(
      masterRow.sql,
      tableName,
      validColumns,
    );

    if (hasWithoutRowid) {
      throw new MigrationError(
        'UNSAFE_TABLE_SHAPE',
        `Table ${tableName} uses WITHOUT ROWID, which is not supported.`,
      );
    }

    const pkColsSorted = xinfoRows
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk);

    const isSingleIntegerPkAlias =
      pkColsSorted.length === 1 &&
      pkColsSorted[0]?.type.trim().toUpperCase() === 'INTEGER' &&
      !hasPkDesc;

    const reservedRowidAliases = new Set(['rowid', '_rowid_', 'oid', '__sqlite_rowid__']);
    for (const c of xinfoRows) {
      const lowerName = c.name.toLowerCase();
      if (reservedRowidAliases.has(lowerName)) {
        const isExplicitIntegerPkRowid =
          isSingleIntegerPkAlias && c.pk === 1 && lowerName === 'rowid';
        if (!isExplicitIntegerPkRowid) {
          throw new MigrationError(
            'UNSAFE_TABLE_SHAPE',
            `Table ${tableName} defines a reserved rowid alias column: ${c.name}.`,
          );
        }
      }
    }

    const columns: ColumnSpec[] = xinfoRows.map((c) => {
      const mapped = mapSqliteType(c.type, tableName, c.name);
      const isIntegerPkAlias = isSingleIntegerPkAlias && c.pk === 1;
      const defaultSql = isIntegerPkAlias
        ? null
        : parseSafeDefault(c.dflt_value, mapped.affinity, tableName, c.name);

      return {
        cid: c.cid,
        name: c.name,
        sqliteType: c.type,
        affinity: mapped.affinity,
        pgType: mapped.pgType,
        notNull: c.notnull !== 0 || c.pk > 0,
        defaultSql,
        pkOrder: c.pk,
        isIntegerPkAlias,
      };
    });

    const pkColumns = pkColsSorted.map((c) => c.name);
    const hasSyntheticRowid = !isSingleIntegerPkAlias;
    const identityColumn = isSingleIntegerPkAlias ? (pkColumns[0] ?? 'id') : 'rowid';

    // Indexes & unique constraints
    const indexListRows = source
      .prepare(`PRAGMA index_list(${quoteIdent(tableName)})`)
      .all() as unknown as IndexListRow[];

    const uniqueConstraints: UniqueConstraintSpec[] = [];
    const indexes: IndexSpec[] = [];

    for (const idxRow of indexListRows) {
      if (idxRow.origin === 'pk') {
        continue;
      }

      const idxXinfo = source
        .prepare(`PRAGMA index_xinfo(${quoteIdent(idxRow.name)})`)
        .all() as unknown as IndexXInfoRow[];

      const keyCols = idxXinfo
        .filter((r) => r.key === 1)
        .sort((a, b) => a.seqno - b.seqno);

      if (keyCols.length === 0) {
        throw new MigrationError(
          'UNSUPPORTED_INDEX',
          `Index ${idxRow.name} on ${tableName} has no key columns.`,
        );
      }

      const indexColumns: IndexColumnSpec[] = [];
      for (const kc of keyCols) {
        if (kc.cid < 0 || !kc.name) {
          throw new MigrationError(
            'UNSUPPORTED_INDEX',
            `Expression index ${idxRow.name} on ${tableName} is not supported.`,
          );
        }
        if (kc.coll.toUpperCase() !== 'BINARY') {
          throw new MigrationError(
            'UNSUPPORTED_INDEX',
            `Non-BINARY collation on index ${idxRow.name} (${tableName}) is not supported.`,
          );
        }
        if (!validColumns.has(kc.name)) {
          throw new MigrationError(
            'UNSUPPORTED_INDEX',
            `Index ${idxRow.name} references unknown column on ${tableName}.`,
          );
        }
        indexColumns.push({ name: kc.name, desc: kc.desc !== 0 });
      }

      if (idxRow.origin === 'u') {
        uniqueConstraints.push({
          name: buildConstraintName('uq', tableName, String(uniqueConstraints.length + 1)),
          columns: indexColumns.map((c) => c.name),
        });
        continue;
      }

      if (idxRow.origin === 'c') {
        validateIdentifier(idxRow.name, 'index');
        let whereSql: string | null = null;
        if (idxRow.partial !== 0) {
          whereSql = parseSafePartialIndexWhere(
            indexSqlByName.get(idxRow.name) ?? null,
            validColumns,
            idxRow.name,
          );
        }
        indexes.push({
          name: idxRow.name,
          unique: idxRow.unique !== 0,
          columns: indexColumns,
          whereSql,
        });
        continue;
      }

      throw new MigrationError(
        'UNSUPPORTED_INDEX',
        `Unsupported index origin ${idxRow.origin} on table ${tableName}.`,
      );
    }

    const spec: TableSpec = {
      name: tableName,
      columns,
      pkColumns,
      hasIntegerPkAlias: isSingleIntegerPkAlias,
      hasSyntheticRowid,
      identityColumn,
      uniqueConstraints,
      indexes,
      foreignKeys: [],
      checks,
      sqliteSequence: sqliteSequences.get(tableName) ?? 0n,
    };

    tableSpecs.push(spec);
    tableSpecMap.set(tableName, spec);
  }

  // 6. Inspect foreign keys after all TableSpecs are built
  for (const spec of tableSpecs) {
    const fkRows = source
      .prepare(`PRAGMA foreign_key_list(${quoteIdent(spec.name)})`)
      .all() as unknown as ForeignKeyListRow[];

    const byId = new Map<number, ForeignKeyListRow[]>();
    for (const r of fkRows) {
      const list = byId.get(r.id);
      if (list) {
        list.push(r);
      } else {
        byId.set(r.id, [r]);
      }
    }

    const sortedIds = Array.from(byId.keys()).sort((a, b) => a - b);
    for (const fkId of sortedIds) {
      const group = (byId.get(fkId) ?? []).sort((a, b) => a.seq - b.seq);
      const first = group[0];
      if (!first) {
        continue;
      }

      const targetSpec = tableSpecMap.get(first.table);
      if (!targetSpec) {
        throw new MigrationError(
          'UNSUPPORTED_FOREIGN_KEY',
          `Foreign key on ${spec.name} references unapproved or missing table ${first.table}.`,
        );
      }

      const onDelete = first.on_delete.trim().toUpperCase();
      const onUpdate = first.on_update.trim().toUpperCase();
      const matchType = first.match.trim().toUpperCase();

      if (!ALLOWED_FK_ACTIONS.has(onDelete) || !ALLOWED_FK_ACTIONS.has(onUpdate)) {
        throw new MigrationError(
          'UNSUPPORTED_FOREIGN_KEY',
          `Unsupported foreign key action on ${spec.name}.`,
        );
      }
      if (matchType !== 'NONE' && matchType !== 'SIMPLE') {
        throw new MigrationError(
          'UNSUPPORTED_FOREIGN_KEY',
          `Unsupported foreign key MATCH clause on ${spec.name}.`,
        );
      }

      const validChildCols = new Set(spec.columns.map((c) => c.name));
      const validParentCols = new Set(targetSpec.columns.map((c) => c.name));

      const fromColumns: string[] = [];
      const toColumns: string[] = [];

      for (let idx = 0; idx < group.length; idx += 1) {
        const entry = group[idx];
        if (!entry) {
          continue;
        }
        if (!validChildCols.has(entry.from)) {
          throw new MigrationError(
            'UNSUPPORTED_FOREIGN_KEY',
            `Foreign key on ${spec.name} references unknown local column.`,
          );
        }
        fromColumns.push(entry.from);

        const targetCol = entry.to ?? targetSpec.pkColumns[idx];
        if (!targetCol || !validParentCols.has(targetCol)) {
          throw new MigrationError(
            'UNSUPPORTED_FOREIGN_KEY',
            `Foreign key on ${spec.name} references unknown parent column on ${first.table}.`,
          );
        }
        toColumns.push(targetCol);
      }

      spec.foreignKeys.push({
        id: fkId,
        name: buildConstraintName('fk', spec.name, String(fkId)),
        fromColumns,
        toTable: first.table,
        toColumns,
        onDelete,
        onUpdate,
      });
    }
  }

  return tableSpecs;
}

function canonicalizeValue(
  value: unknown,
  affinity: ColumnAffinity,
  tableName: string,
  colName: string,
): [string] | [string, string] {
  if (value === null || value === undefined) {
    return ['null'];
  }

  if (affinity === 'blob') {
    if (!(value instanceof Uint8Array)) {
      throw new MigrationError(
        'TYPE_MISMATCH',
        `Expected binary BLOB value on ${tableName}.${colName}.`,
      );
    }
    const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return ['blob', buf.toString('hex')];
  }

  if (affinity === 'integer') {
    if (typeof value === 'bigint') {
      return ['int', value.toString()];
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      return ['int', BigInt(value).toString()];
    }
    if (typeof value === 'string' && /^-?\d+$/.test(value)) {
      return ['int', BigInt(value).toString()];
    }
    throw new MigrationError(
      'TYPE_MISMATCH',
      `Expected integer value on ${tableName}.${colName}.`,
    );
  }

  if (affinity === 'real') {
    let num: number;
    if (typeof value === 'number') {
      num = value;
    } else if (typeof value === 'bigint') {
      num = Number(value);
    } else if (typeof value === 'string') {
      num = Number(value);
    } else {
      throw new MigrationError(
        'TYPE_MISMATCH',
        `Expected numeric REAL value on ${tableName}.${colName}.`,
      );
    }
    if (!Number.isFinite(num)) {
      throw new MigrationError(
        'TYPE_MISMATCH',
        `Non-finite floating point value on ${tableName}.${colName} is not supported.`,
      );
    }
    const normalized = Object.is(num, -0) ? 0 : num;
    return ['real', String(normalized)];
  }

  // affinity === 'text'
  if (value instanceof Uint8Array) {
    throw new MigrationError(
      'TYPE_MISMATCH',
      `Unexpected binary value in TEXT column ${tableName}.${colName}.`,
    );
  }
  const str = typeof value === 'string' ? value : String(value);
  if (str.includes('\u0000')) {
    throw new MigrationError(
      'INVALID_TEXT_VALUE',
      `TEXT value on ${tableName}.${colName} contains unsupported NUL byte.`,
    );
  }
  return ['text', str];
}

function toPgParam(
  value: SQLOutputValue | undefined,
  affinity: ColumnAffinity,
  tableName: string,
  colName: string,
): unknown {
  if (value === null || value === undefined) {
    return null;
  }

  if (affinity === 'blob') {
    if (!(value instanceof Uint8Array)) {
      throw new MigrationError(
        'TYPE_MISMATCH',
        `Expected binary BLOB value on ${tableName}.${colName}.`,
      );
    }
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }

  if (affinity === 'integer') {
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      return BigInt(value).toString();
    }
    throw new MigrationError(
      'TYPE_MISMATCH',
      `Expected integer value on ${tableName}.${colName}.`,
    );
  }

  if (affinity === 'real') {
    const num = typeof value === 'bigint' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
    if (!Number.isFinite(num)) {
      throw new MigrationError(
        'TYPE_MISMATCH',
        `Non-finite floating point value on ${tableName}.${colName} is not supported.`,
      );
    }
    return Object.is(num, -0) ? 0 : num;
  }

  if (value instanceof Uint8Array) {
    throw new MigrationError(
      'TYPE_MISMATCH',
      `Unexpected binary value in TEXT column ${tableName}.${colName}.`,
    );
  }
  const str = typeof value === 'string' ? value : String(value);
  if (str.includes('\u0000')) {
    throw new MigrationError(
      'INVALID_TEXT_VALUE',
      `TEXT value on ${tableName}.${colName} contains unsupported NUL byte.`,
    );
  }
  return str;
}

function computeTableDigest(tableName: string, rowHashes: string[]): string {
  const sorted = [...rowHashes].sort();
  const hasher = createHash('sha256');
  hasher.update(`table:${tableName}\n`, 'utf8');
  hasher.update(`count:${sorted.length}\n`, 'utf8');
  for (const h of sorted) {
    hasher.update(h, 'utf8');
    hasher.update('\n', 'utf8');
  }
  return hasher.digest('hex');
}

interface SqliteTableSnapshot {
  rowCount: number;
  digest: string;
  maxIdentityValue: bigint;
  expectedSequenceValue: bigint;
  pgColumnNames: string[];
  pgColumnAffinities: ColumnAffinity[];
  pgRows: unknown[][];
}

function readSqliteTableSnapshot(
  source: DatabaseSync,
  spec: TableSpec,
  collectRows: boolean,
): SqliteTableSnapshot {
  const selectParts: string[] = [];
  const pgColumnNames: string[] = [];
  const pgColumnAffinities: ColumnAffinity[] = [];

  if (spec.hasSyntheticRowid) {
    selectParts.push('"rowid" AS "__sqlite_rowid__"');
    pgColumnNames.push('rowid');
    pgColumnAffinities.push('integer');
  }

  for (const col of spec.columns) {
    selectParts.push(quoteIdent(col.name));
    pgColumnNames.push(col.name);
    pgColumnAffinities.push(col.affinity);
  }

  const textCols = spec.columns.filter((col) => col.affinity === 'text');
  if (textCols.length > 0) {
    const nulPredicates = textCols.map((col) => {
      const q = quoteIdent(col.name);
      return `(typeof(${q}) = 'text' AND instr(CAST(${q} AS BLOB), X'00') > 0)`;
    });
    const nulHit = source
      .prepare(
        `SELECT 1 AS hit FROM ${quoteIdent(spec.name)} WHERE ${nulPredicates.join(' OR ')} LIMIT 1`,
      )
      .get() as Record<string, SQLOutputValue> | undefined;
    if (nulHit !== undefined) {
      throw new MigrationError(
        'INVALID_TEXT_VALUE',
        `Table ${spec.name} contains a text value with an embedded NUL byte.`,
      );
    }
  }

  const sql = `SELECT ${selectParts.join(', ')} FROM ${quoteIdent(spec.name)}`;
  const stmt = source.prepare(sql);
  stmt.setReadBigInts(true);

  const rowHashes: string[] = [];
  const pgRows: unknown[][] = [];
  let maxIdentityValue = 0n;
  let rowCount = 0;

  for (const row of stmt.iterate() as Iterable<Record<string, SQLOutputValue>>) {
    rowCount += 1;
    const canonicalTuple: Array<[string] | [string, string]> = [];
    const pgRow: unknown[] = [];

    if (spec.hasSyntheticRowid) {
      const ridVal = row.__sqlite_rowid__;
      if (typeof ridVal !== 'bigint') {
        throw new MigrationError(
          'INVALID_ROWID',
          `Missing or non-integer rowid on table ${spec.name}.`,
        );
      }
      if (ridVal > maxIdentityValue) {
        maxIdentityValue = ridVal;
      }
      canonicalTuple.push(canonicalizeValue(ridVal, 'integer', spec.name, 'rowid'));
      if (collectRows) {
        pgRow.push(ridVal.toString());
      }
    }

    for (const col of spec.columns) {
      const rawVal = row[col.name];
      if (col.isIntegerPkAlias && typeof rawVal === 'bigint' && rawVal > maxIdentityValue) {
        maxIdentityValue = rawVal;
      }
      canonicalTuple.push(canonicalizeValue(rawVal, col.affinity, spec.name, col.name));
      if (collectRows) {
        pgRow.push(toPgParam(rawVal, col.affinity, spec.name, col.name));
      }
    }

    const rowHash = createHash('sha256')
      .update(JSON.stringify(canonicalTuple), 'utf8')
      .digest('hex');
    rowHashes.push(rowHash);

    if (collectRows) {
      pgRows.push(pgRow);
    }
  }

  const expectedSequenceValue =
    spec.sqliteSequence > maxIdentityValue ? spec.sqliteSequence : maxIdentityValue;

  return {
    rowCount,
    digest: computeTableDigest(spec.name, rowHashes),
    maxIdentityValue,
    expectedSequenceValue,
    pgColumnNames,
    pgColumnAffinities,
    pgRows,
  };
}

function buildCreateTableSql(schema: string, spec: TableSpec): string {
  const definitions: string[] = [];

  if (spec.hasSyntheticRowid) {
    definitions.push(`${quoteIdent('rowid')} BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE`);
  }

  for (const col of spec.columns) {
    if (col.isIntegerPkAlias) {
      definitions.push(
        `${quoteIdent(col.name)} BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`,
      );
      continue;
    }

    const parts: string[] = [quoteIdent(col.name), col.pgType];
    if (col.notNull) {
      parts.push('NOT NULL');
    }
    if (col.defaultSql !== null) {
      parts.push(`DEFAULT ${col.defaultSql}`);
    }
    definitions.push(parts.join(' '));
  }

  if (!spec.hasIntegerPkAlias && spec.pkColumns.length > 0) {
    definitions.push(
      `PRIMARY KEY (${spec.pkColumns.map((c) => quoteIdent(c)).join(', ')})`,
    );
  }

  for (const uq of spec.uniqueConstraints) {
    definitions.push(
      `CONSTRAINT ${quoteIdent(uq.name)} UNIQUE (${uq.columns.map((c) => quoteIdent(c)).join(', ')})`,
    );
  }

  for (const chk of spec.checks) {
    definitions.push(
      `CONSTRAINT ${quoteIdent(chk.name)} CHECK (${chk.expressionSql})`,
    );
  }

  return `CREATE TABLE ${quoteIdent(schema)}.${quoteIdent(spec.name)} (\n  ${definitions.join(',\n  ')}\n)`;
}

function buildCreateIndexSql(schema: string, tableName: string, idx: IndexSpec): string {
  const uniqueKw = idx.unique ? 'UNIQUE ' : '';
  const colList = idx.columns
    .map((c) => `${quoteIdent(c.name)} ${c.desc ? 'DESC' : 'ASC'}`)
    .join(', ');
  const whereClause = idx.whereSql ? ` WHERE ${idx.whereSql}` : '';
  return `CREATE ${uniqueKw}INDEX ${quoteIdent(idx.name)} ON ${quoteIdent(schema)}.${quoteIdent(tableName)} (${colList})${whereClause}`;
}

function buildAddForeignKeySql(schema: string, tableName: string, fk: ForeignKeySpec): string {
  const fromCols = fk.fromColumns.map((c) => quoteIdent(c)).join(', ');
  const toCols = fk.toColumns.map((c) => quoteIdent(c)).join(', ');
  return (
    `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(tableName)} ` +
    `ADD CONSTRAINT ${quoteIdent(fk.name)} ` +
    `FOREIGN KEY (${fromCols}) REFERENCES ${quoteIdent(schema)}.${quoteIdent(fk.toTable)} (${toCols}) ` +
    `ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`
  );
}

async function insertTableRows(
  client: Client,
  schema: string,
  tableName: string,
  columnNames: string[],
  rows: unknown[][],
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const colCount = columnNames.length;
  const maxRowsPerBatch = Math.max(1, Math.min(500, Math.floor(30000 / colCount)));
  const colListSql = columnNames.map((c) => quoteIdent(c)).join(', ');
  const prefixSql = `INSERT INTO ${quoteIdent(schema)}.${quoteIdent(tableName)} (${colListSql}) VALUES `;

  for (let start = 0; start < rows.length; start += maxRowsPerBatch) {
    const chunk = rows.slice(start, start + maxRowsPerBatch);
    const valueTuples: string[] = [];
    const params: unknown[] = [];
    let paramIdx = 1;

    for (const row of chunk) {
      const placeholders: string[] = [];
      for (const val of row) {
        placeholders.push(`$${paramIdx}`);
        params.push(val);
        paramIdx += 1;
      }
      valueTuples.push(`(${placeholders.join(', ')})`);
    }

    await client.query(`${prefixSql}${valueTuples.join(', ')}`, params);
  }
}

async function syncIdentitySequence(
  client: Client,
  schema: string,
  spec: TableSpec,
  expectedSequenceValue: bigint,
): Promise<void> {
  const seqRes = await client.query<{ seq: string | null }>(
    'SELECT pg_get_serial_sequence($1, $2) AS seq',
    [`${quoteIdent(schema)}.${quoteIdent(spec.name)}`, spec.identityColumn],
  );
  const seqName = seqRes.rows[0]?.seq;
  if (!seqName) {
    throw new MigrationError(
      'SEQUENCE_MISSING',
      `Failed to resolve PostgreSQL identity sequence for ${spec.name}.${spec.identityColumn}.`,
    );
  }

  if (expectedSequenceValue > 0n) {
    await client.query('SELECT setval($1, $2, true)', [
      seqName,
      expectedSequenceValue.toString(),
    ]);
  } else {
    await client.query('SELECT setval($1, 1, false)', [seqName]);
  }
}

function parseSequenceIdentifier(qualifiedSeq: string): { seqSchema: string; seqName: string } {
  const parts = qualifiedSeq.split('.');
  if (parts.length !== 2) {
    throw new MigrationError('SEQUENCE_PARSE_ERROR', 'Unexpected PostgreSQL sequence identifier format.');
  }
  const rawSchema = (parts[0] ?? '').replace(/^"|"$/g, '');
  const rawName = (parts[1] ?? '').replace(/^"|"$/g, '');
  return {
    seqSchema: validateIdentifier(rawSchema, 'sequence schema'),
    seqName: validateIdentifier(rawName, 'sequence name'),
  };
}

async function verifyAgainstPg(
  client: Client,
  schema: string,
  specs: TableSpec[],
  sourceSnapshots: Map<string, SqliteTableSnapshot>,
  withSearch = false,
): Promise<VerificationReport> {
  const globalMismatches: string[] = [];
  const tableResults: TableVerificationResult[] = [];

  const exists = await pgSchemaExists(client, schema);
  if (!exists) {
    return {
      ok: false,
      schema,
      tables: [],
      mismatches: [`Target schema ${schema} does not exist.`],
    };
  }

  const pgTablesRes = await client.query<{ tablename: string }>(
    'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
    [schema],
  );
  const pgTableSet = new Set(pgTablesRes.rows.map((r) => r.tablename));
  const expectedTableSet = new Set(specs.map((s) => s.name));
  if (withSearch) {
    expectedTableSet.add('knowledge_search');
    expectedTableSet.add('wiki_search');
  }

  for (const expectedTable of expectedTableSet) {
    if (!pgTableSet.has(expectedTable)) {
      globalMismatches.push(`Missing table in PostgreSQL: ${expectedTable}.`);
    }
  }
  for (const actualTable of pgTableSet) {
    if (!expectedTableSet.has(actualTable)) {
      globalMismatches.push(`Unexpected extra table in PostgreSQL: ${actualTable}.`);
    }
  }

  for (const spec of specs) {
    const sourceSnap = sourceSnapshots.get(spec.name);
    if (!sourceSnap) {
      globalMismatches.push(`Missing source snapshot for table ${spec.name}.`);
      continue;
    }

    const tableMismatches: string[] = [];

    if (!pgTableSet.has(spec.name)) {
      tableMismatches.push(`Table ${spec.name} is missing in PostgreSQL.`);
      tableResults.push({
        table: spec.name,
        sourceRowCount: sourceSnap.rowCount,
        targetRowCount: 0,
        sourceDigest: sourceSnap.digest,
        targetDigest: '',
        rowCountMatch: false,
        digestMatch: false,
        keysMatch: false,
        checksMatch: false,
        sequenceMatch: false,
        mismatches: tableMismatches,
      });
      globalMismatches.push(...tableMismatches);
      continue;
    }

    // 1. Verify PG rows & canonical digest
    const selectCols = sourceSnap.pgColumnNames.map((c) => quoteIdent(c)).join(', ');
    const pgRowsRes = await client.query<Record<string, unknown>>(
      `SELECT ${selectCols} FROM ${quoteIdent(schema)}.${quoteIdent(spec.name)}`,
    );

    const targetRowCount = pgRowsRes.rows.length;
    const pgRowHashes: string[] = [];
    for (const pgRow of pgRowsRes.rows) {
      const tuple: Array<[string] | [string, string]> = [];
      for (let i = 0; i < sourceSnap.pgColumnNames.length; i += 1) {
        const colName = sourceSnap.pgColumnNames[i];
        const affinity = sourceSnap.pgColumnAffinities[i];
        if (!colName || !affinity) {
          continue;
        }
        tuple.push(canonicalizeValue(pgRow[colName], affinity, spec.name, colName));
      }
      const hash = createHash('sha256')
        .update(JSON.stringify(tuple), 'utf8')
        .digest('hex');
      pgRowHashes.push(hash);
    }

    const targetDigest = computeTableDigest(spec.name, pgRowHashes);
    const rowCountMatch = sourceSnap.rowCount === targetRowCount;
    const digestMatch = sourceSnap.digest === targetDigest;

    if (!rowCountMatch) {
      tableMismatches.push(
        `Row count mismatch on ${spec.name}: sqlite=${sourceSnap.rowCount}, postgres=${targetRowCount}.`,
      );
    }
    if (!digestMatch) {
      tableMismatches.push(`Canonical digest mismatch on ${spec.name}.`);
    }

    // 2. Verify PK, UNIQUE, FK, CHECK constraints and explicit indexes
    const conRes = await client.query<{
      conname: string;
      contype: string;
      convalidated: boolean;
      cols: string[] | null;
      ref_schema: string | null;
      ref_table: string | null;
      ref_cols: string[] | null;
    }>(
      `SELECT c.conname, c.contype, c.convalidated,
              ARRAY(
                SELECT a.attname::text
                FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
                ORDER BY k.ord
              ) AS cols,
              ref_n.nspname::text AS ref_schema,
              ref_r.relname::text AS ref_table,
              ARRAY(
                SELECT a.attname::text
                FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum
                ORDER BY k.ord
              ) AS ref_cols
       FROM pg_constraint c
       JOIN pg_class r ON r.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
       LEFT JOIN pg_class ref_r ON ref_r.oid = c.confrelid
       LEFT JOIN pg_namespace ref_n ON ref_n.oid = ref_r.relnamespace
       WHERE n.nspname = $1 AND r.relname = $2`,
      [schema, spec.name],
    );

    let keysMatch = true;
    let checksMatch = true;

    const pgPk = conRes.rows.find((c) => c.contype === 'p');
    const actualPkCols = pgPk?.cols ?? [];
    if (
      actualPkCols.length !== spec.pkColumns.length ||
      actualPkCols.some((col, idx) => col !== spec.pkColumns[idx])
    ) {
      keysMatch = false;
      tableMismatches.push(`Primary key mismatch on ${spec.name}.`);
    }

    const canonicalUniqueKey = (cols: readonly string[]): string =>
      [...cols].sort().join('\u0000');
    const expectedUniqueKeys = [
      ...spec.uniqueConstraints.map((u) => canonicalUniqueKey(u.columns)),
      ...(spec.hasSyntheticRowid ? [canonicalUniqueKey(['rowid'])] : []),
    ].sort();
    const pgUniques = conRes.rows.filter((c) => c.contype === 'u');
    const actualUniqueKeys = pgUniques
      .map((u) => canonicalUniqueKey(u.cols ?? []))
      .sort();
    if (
      actualUniqueKeys.length !== expectedUniqueKeys.length ||
      actualUniqueKeys.some((k, idx) => k !== expectedUniqueKeys[idx])
    ) {
      keysMatch = false;
      tableMismatches.push(
        `Unique constraint mismatch on ${spec.name}: expected=${expectedUniqueKeys.length}, actual=${actualUniqueKeys.length}.`,
      );
    }

    const canonicalFkKey = (
      fromCols: readonly string[],
      toSchema: string | null,
      toTable: string | null,
      toCols: readonly string[],
    ): string =>
      `${fromCols.join('\u0000')}=>${toSchema ?? ''}.${toTable ?? ''}(${toCols.join('\u0000')})`;
    const expectedFkKeys = spec.foreignKeys
      .map((fk) => canonicalFkKey(fk.fromColumns, schema, fk.toTable, fk.toColumns))
      .sort();
    const pgFks = conRes.rows.filter((c) => c.contype === 'f');
    const actualFkKeys = pgFks
      .map((fk) => canonicalFkKey(fk.cols ?? [], fk.ref_schema, fk.ref_table, fk.ref_cols ?? []))
      .sort();
    if (
      actualFkKeys.length !== expectedFkKeys.length ||
      actualFkKeys.some((k, idx) => k !== expectedFkKeys[idx]) ||
      pgFks.some((fk) => !fk.convalidated)
    ) {
      keysMatch = false;
      tableMismatches.push(
        `Foreign key verification failed on ${spec.name}: expected=${spec.foreignKeys.length}, actual=${pgFks.length}.`,
      );
    }

    const pgIdxRes = await client.query<{ indexname: string }>(
      'SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2',
      [schema, spec.name],
    );
    const pgIdxSet = new Set(pgIdxRes.rows.map((r) => r.indexname));
    for (const idx of spec.indexes) {
      if (!pgIdxSet.has(idx.name)) {
        keysMatch = false;
        tableMismatches.push(`Missing index ${idx.name} on ${spec.name}.`);
      }
    }

    const pgChecks = conRes.rows.filter((c) => c.contype === 'c');
    if (
      pgChecks.length !== spec.checks.length ||
      pgChecks.some((chk) => !chk.convalidated)
    ) {
      checksMatch = false;
      tableMismatches.push(
        `CHECK constraint verification failed on ${spec.name}: expected=${spec.checks.length}, actual=${pgChecks.length}.`,
      );
    }

    // 3. Verify identity sequence state
    let sequenceMatch = true;
    const seqRes = await client.query<{ seq: string | null }>(
      'SELECT pg_get_serial_sequence($1, $2) AS seq',
      [`${quoteIdent(schema)}.${quoteIdent(spec.name)}`, spec.identityColumn],
    );
    const seqQualified = seqRes.rows[0]?.seq;
    if (!seqQualified) {
      sequenceMatch = false;
      tableMismatches.push(`Missing identity sequence on ${spec.name}.${spec.identityColumn}.`);
    } else {
      const { seqSchema, seqName } = parseSequenceIdentifier(seqQualified);
      const seqStateRes = await client.query<{ last_value: string; is_called: boolean }>(
        `SELECT last_value::text AS last_value, is_called FROM ${quoteIdent(seqSchema)}.${quoteIdent(seqName)}`,
      );
      const seqState = seqStateRes.rows[0];
      if (!seqState) {
        sequenceMatch = false;
        tableMismatches.push(`Unable to read sequence state for ${spec.name}.${spec.identityColumn}.`);
      } else {
        const lastVal = BigInt(seqState.last_value);
        if (sourceSnap.expectedSequenceValue > 0n) {
          if (!seqState.is_called || lastVal !== sourceSnap.expectedSequenceValue) {
            sequenceMatch = false;
            tableMismatches.push(
              `Sequence mismatch on ${spec.name}.${spec.identityColumn}: expected=${sourceSnap.expectedSequenceValue.toString()} (called=true), actual=${lastVal.toString()} (called=${String(seqState.is_called)}).`,
            );
          }
        } else if (seqState.is_called || lastVal !== 1n) {
          sequenceMatch = false;
          tableMismatches.push(
            `Sequence mismatch on empty ${spec.name}.${spec.identityColumn}: expected=1 (called=false), actual=${lastVal.toString()} (called=${String(seqState.is_called)}).`,
          );
        }
      }
    }

    tableResults.push({
      table: spec.name,
      sourceRowCount: sourceSnap.rowCount,
      targetRowCount,
      sourceDigest: sourceSnap.digest,
      targetDigest,
      rowCountMatch,
      digestMatch,
      keysMatch,
      checksMatch,
      sequenceMatch,
      mismatches: tableMismatches,
    });
    globalMismatches.push(...tableMismatches);
  }

  return {
    ok: globalMismatches.length === 0,
    schema,
    tables: tableResults,
    mismatches: globalMismatches,
  };
}

async function withSqliteReadSnapshot<T>(
  source: DatabaseSync,
  fn: () => Promise<T>,
): Promise<T> {
  source.exec('BEGIN');
  try {
    return await fn();
  } finally {
    try {
      source.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if transaction was already closed
    }
  }
}

// Recovery uses the same allow-listed DDL as migration. No SQL from the
// data archive is executed. The new schema stays invisible until verified.
export async function restoreWorkbenchSchema(
  template: DatabaseSync,
  client: Client,
  schema: string,
  load: (table: string, identity: string) => Promise<void>,
  verify: () => Promise<void>,
) {
  validateSchemaName(schema);
  await assertPgGuard(client);
  if (client.getTransactionStatus() !== 'I') throw new Error('Expected an idle connection');
  const specs = inspectSqliteSchema(template);
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query('SET LOCAL standard_conforming_strings = on');
    await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
    for (const spec of specs) {
      await client.query(buildCreateTableSql(schema, spec));
      await load(spec.name, spec.identityColumn);
    }
    for (const spec of specs) {
      for (const index of spec.indexes) await client.query(buildCreateIndexSql(schema, spec.name, index));
    }
    for (const spec of specs) {
      for (const key of spec.foreignKeys) await client.query(buildAddForeignKeySql(schema, spec.name, key));
    }
    const { rebuildSearchIndexes } = await import('./search.js');
    await client.query(`SET LOCAL search_path TO ${quoteIdent(schema)}, pg_temp`);
    await rebuildSearchIndexes(client);
    await verify();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function migrateSqliteToPostgres(
  source: DatabaseSync,
  client: Client,
  schema: string,
  options?: MigrateOptions,
): Promise<MigrationReport> {
  validateSchemaName(schema);
  await assertPgGuard(client);

  const apply = options?.apply === true;

  return withSqliteReadSnapshot(source, async () => {
    const specs = inspectSqliteSchema(source);
    const schemaExisted = await pgSchemaExists(client, schema);

    if (apply && schemaExisted) {
      throw new MigrationError(
        'TARGET_SCHEMA_EXISTS',
        `Target schema ${schema} already exists; refusing to reuse or drop it.`,
      );
    }

    const snapshots = new Map<string, SqliteTableSnapshot>();
    const tableSummaries: TableMigrationSummary[] = [];
    let totalRows = 0;

    for (const spec of specs) {
      const snap = readSqliteTableSnapshot(source, spec, apply);
      snapshots.set(spec.name, snap);
      totalRows += snap.rowCount;
      tableSummaries.push({
        table: spec.name,
        rowCount: snap.rowCount,
        digest: snap.digest,
        hasSyntheticRowid: spec.hasSyntheticRowid,
        identityColumn: spec.identityColumn,
        expectedSequenceValue: snap.expectedSequenceValue.toString(),
        checkCount: spec.checks.length,
        indexCount: spec.indexes.length,
        foreignKeyCount: spec.foreignKeys.length,
      });
    }

    if (!apply) {
      return {
        mode: 'dry-run',
        schema,
        schemaExisted,
        applied: false,
        totalRows,
        tables: tableSummaries,
      };
    }

    await client.query('BEGIN');
    try {
      await client.query('SET LOCAL standard_conforming_strings = on');
      await client.query('SET LOCAL search_path = pg_catalog');
      await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);

      for (const spec of specs) {
        await client.query(buildCreateTableSql(schema, spec));
      }

      for (const spec of specs) {
        const snap = snapshots.get(spec.name);
        if (!snap) {
          throw new MigrationError('INTERNAL_ERROR', `Missing snapshot for table ${spec.name}.`);
        }
        await insertTableRows(client, schema, spec.name, snap.pgColumnNames, snap.pgRows);
        await syncIdentitySequence(client, schema, spec, snap.expectedSequenceValue);
      }

      for (const spec of specs) {
        for (const idx of spec.indexes) {
          await client.query(buildCreateIndexSql(schema, spec.name, idx));
        }
      }

      for (const spec of specs) {
        for (const fk of spec.foreignKeys) {
          await client.query(buildAddForeignKeySql(schema, spec.name, fk));
        }
      }

      if (options?.withSearch) {
        const { rebuildSearchIndexes } = await import('./search.js');
        await client.query(`SET LOCAL search_path TO "${schema}"`);
        await rebuildSearchIndexes(client);
      }
      const verification = await verifyAgainstPg(client, schema, specs, snapshots, options?.withSearch);
      if (!verification.ok) {
        throw new MigrationError(
          'VERIFICATION_FAILED',
          `Post-load verification failed: ${verification.mismatches.join(' | ')}`,
        );
      }

      await client.query('COMMIT');

      return {
        mode: 'apply',
        schema,
        schemaExisted: false,
        applied: true,
        totalRows,
        tables: tableSummaries,
        verification,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure on broken connection
      }
      throw error;
    }
  });
}

export async function verifyMigration(
  source: DatabaseSync,
  client: Client,
  schema: string,
  options: Pick<MigrateOptions, 'withSearch'> = {},
): Promise<VerificationReport> {
  validateSchemaName(schema);
  await assertPgGuard(client);

  return withSqliteReadSnapshot(source, async () => {
    const specs = inspectSqliteSchema(source);
    const snapshots = new Map<string, SqliteTableSnapshot>();

    for (const spec of specs) {
      snapshots.set(spec.name, readSqliteTableSnapshot(source, spec, false));
    }

    return verifyAgainstPg(client, schema, specs, snapshots, options.withSearch);
  });
}
