import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import { isUsableKnowledgePassage, parseMarkdown } from '../knowledge.js';
import { sensitive } from '../wiki-auto-model.js';
import { validateSchemaName } from './migration.js';
import { rebuildSearchIndexes } from './search.js';

export interface RehearsalPolicyInput {
  documentId: string;
  expectedVersion: string;
  markdown: string;
  approvedSha256: string;
}

interface ExistingDocRow {
  version: string;
  status: string;
  category: string | null;
  active: number | string;
  withdrawn: number | string;
  owner_session: string | null;
  source_conversation_id: string | null;
  source_message_id: string | null;
  scope_json: string | null;
}

const SCHEMA_RE = /^leader_test_[a-z0-9_]{1,40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const DESENSITIZED_RE = /^desensitized:\s*true\s*$/m;

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    return ak.length === Object.keys(bo).length && ak.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && sameJson(ao[k], bo[k]));
  }
  return false;
}

function parseScopeJson(raw: string | null): unknown {
  if (!raw) throw new Error('Persisted policy scope is missing');
  try { return JSON.parse(raw) as unknown; } catch { throw new Error('Persisted policy scope is invalid'); }
}

export async function replaceRehearsalPolicy(
  client: Client,
  schema: string,
  input: RehearsalPolicyInput,
): Promise<void> {
  if (process.env.NODE_ENV?.trim().toLowerCase() === 'production') {
    throw new Error('Rehearsal policy helper is disabled in production');
  }
  validateSchemaName(schema);
  if (!SCHEMA_RE.test(schema)) throw new Error('Invalid rehearsal schema name');

  const documentId = input.documentId.trim();
  const expectedVersion = input.expectedVersion.trim();
  if (!documentId || !expectedVersion) throw new Error('Document id and expected version are required');
  if (documentId.startsWith('personal-') || documentId.startsWith('leader-script-')) {
    throw new Error('Disallowed rehearsal policy document id');
  }
  if (!SHA256_RE.test(input.approvedSha256)) throw new Error('Invalid approved digest format');
  const actualSha = createHash('sha256').update(input.markdown, 'utf8').digest('hex');
  if (actualSha !== input.approvedSha256) throw new Error('Approved digest does not match markdown');

  const frontmatter = FRONTMATTER_RE.exec(input.markdown)?.[1];
  if (!frontmatter || !DESENSITIZED_RE.test(frontmatter)) {
    throw new Error('Policy header must declare desensitized: true');
  }

  const { metadata, markdown, passages } = parseMarkdown(input.markdown);
  if (metadata.documentId !== documentId) throw new Error('Policy document id mismatch');
  if (metadata.status !== 'reviewed') throw new Error('Policy status must be reviewed');
  const nextVersion = metadata.version.trim();
  if (!nextVersion || nextVersion === expectedVersion) throw new Error('Policy version must differ');
  const scope = metadata.scope;
  if (!scope?.campus || scope.campus.kind === 'unknown' || !scope.format || scope.format === 'unknown') {
    throw new Error('Policy scope must specify explicit campus and format');
  }
  const scopeJson = JSON.stringify(scope);
  if (sensitive(metadata.title) || sensitive(metadata.source) || sensitive(scopeJson)) {
    throw new Error('Policy metadata contains sensitive content');
  }
  if (passages.length === 0) throw new Error('Policy must contain usable passages');
  for (const p of passages) {
    if (!p.passageId.trim() || !p.text.trim() || !isUsableKnowledgePassage(p.text)) {
      throw new Error('Policy contains unusable passage');
    }
    if (sensitive(p.section) || sensitive(p.text)) throw new Error('Policy passage contains sensitive content');
  }

  const envRes = await client.query<{ db: string | null; addr: string | null; port: number | string | null; ver: number | string | null }>(
    "SELECT current_database() AS db, host(inet_server_addr()) AS addr, inet_server_port() AS port, current_setting('server_version_num')::int AS ver",
  );
  const env = envRes.rows[0];
  const ver = Number(env?.ver);
  if (env?.db !== 'leader_pg_test' || env.addr !== '127.0.0.1' || Number(env.port) !== 56547 || ver < 170000 || ver >= 180000) {
    throw new Error('Rehearsal helper requires PG17 test database leader_pg_test on 127.0.0.1:56547');
  }

  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    await client.query(`SET LOCAL search_path TO "${schema}"`);
    const schemaRes = await client.query<{ schema_name: string | null }>('SELECT current_schema() AS schema_name');
    if (schemaRes.rows[0]?.schema_name !== schema) throw new Error('Failed to bind rehearsal search_path');
    await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [schema]);

    const existingRes = await client.query<ExistingDocRow>(
      `SELECT version, status, category, active, withdrawn, owner_session,
              source_conversation_id, source_message_id, scope_json
       FROM knowledge_documents WHERE document_id = $1 FOR UPDATE`,
      [documentId],
    );
    if (existingRes.rows.some((r) => r.version === nextVersion)) throw new Error('Policy version already exists');
    const activeRows = existingRes.rows.filter((r) => Number(r.active) === 1);
    const current = activeRows[0];
    if (
      activeRows.length !== 1 || !current || Number(current.withdrawn) !== 0 ||
      current.status !== 'reviewed' || current.category !== 'policy' ||
      current.owner_session !== null || current.source_conversation_id !== null ||
      current.source_message_id !== null || current.version !== expectedVersion
    ) {
      throw new Error('Existing active policy does not meet rehearsal preconditions');
    }
    if (!sameJson(parseScopeJson(current.scope_json), scope)) throw new Error('Policy scope mismatch');

    const deact = await client.query(
      'UPDATE knowledge_documents SET active = 0 WHERE document_id = $1 AND version = $2 AND active = 1',
      [documentId, expectedVersion],
    );
    if (deact.rowCount !== 1) throw new Error('Failed to deactivate existing policy');

    await client.query(
      `INSERT INTO knowledge_documents (
         document_id, version, title, source, status, markdown,
         scope_json, owner_session, active, withdrawn, category
       ) VALUES ($1, $2, $3, $4, 'reviewed', $5, $6, NULL, 1, 0, 'policy')`,
      [documentId, nextVersion, metadata.title, metadata.source, markdown, scopeJson],
    );
    for (const p of passages) {
      await client.query(
        'INSERT INTO knowledge_passages (document_id, version, passage_id, section, text) VALUES ($1, $2, $3, $4, $5)',
        [documentId, nextVersion, p.passageId, p.section, p.text],
      );
    }
    await client.query(
      "INSERT INTO knowledge_change_events (document_id, version, event_type, created_at) VALUES ($1, $2, 'import', $3)",
      [documentId, nextVersion, new Date().toISOString()],
    );

    await rebuildSearchIndexes(client);
    await client.query('COMMIT');
    inTx = false;
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
