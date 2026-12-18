import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Client, PoolClient } from 'pg'
import { isUsableKnowledgePassage, parseMarkdown } from '../knowledge.js'
import { sensitive } from '../wiki-auto-model.js'
import { validateSchemaName } from './migration.js'
import { rebuildSearchIndexes } from './search.js'

export class PolicyImportError extends Error {}

function parsePolicy(input: string) {
  let parsed: ReturnType<typeof parseMarkdown>
  try {
    parsed = parseMarkdown(input)
  } catch {
    throw new PolicyImportError('制度 Markdown 资料头或正文无效。')
  }
  const { metadata, markdown, passages } = parsed
  const lines = markdown.split('\n')
  const separator = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  const header = lines.slice(1, separator).join('\n')
  const scope = metadata.scope
  if (/^(personal-|leader-script-)/iu.test(metadata.documentId) || metadata.status !== 'reviewed'
    || !/^desensitized:[ \t]*true[ \t]*$/mu.test(header)
    || !scope?.campus || scope.campus.kind === 'unknown' || !scope.format || scope.format === 'unknown'
    || sensitive(markdown) || passages.some(p => !isUsableKnowledgePassage(p.text))) {
    throw new PolicyImportError('仅可导入已审核、已脱敏且校区和授课形式明确的共享制度，请检查原文和资料头。')
  }
  return parsed
}

type StoredVersion = {
  version: string
  markdown: string
  active: number | string
  withdrawn: number | string
  shared: boolean
  scope_json: string | null
}

function digest(markdown: string) {
  return createHash('sha256').update(markdown).digest('hex')
}

async function publish(client: Client | PoolClient, policy: ReturnType<typeof parsePolicy>) {
  const { metadata, markdown, passages } = policy
  const { documentId, version, title, source, scope } = metadata
  const { rows } = await client.query<StoredVersion>(
    `SELECT version, markdown, active, withdrawn, scope_json,
       (status = 'reviewed' AND category = 'policy' AND owner_session IS NULL
        AND source_conversation_id IS NULL AND source_message_id IS NULL) AS shared
     FROM knowledge_documents WHERE document_id = $1 FOR UPDATE`, [documentId],
  )
  const current = rows.filter(row => Number(row.active) === 1)
  if (rows.some(row => !row.shared) ||
      (rows.length && (current.length !== 1 || Number(current[0]?.withdrawn) !== 0))) {
    throw new PolicyImportError('该编号已有样例、非共享制度或已撤回的资料，禁止覆盖或自动转正。')
  }
  const result = { documentId, version, passageCount: passages.length }
  const existing = rows.find(row => row.version === version)
  if (existing) {
    if (digest(existing.markdown) !== digest(markdown)) {
      throw new PolicyImportError('同一版本已存在不同内容，请核对原文并使用新版本号。')
    }
    return { ...result, imported: false }
  }
  if (current[0]) {
    if (!current[0].scope_json || !isDeepStrictEqual(JSON.parse(current[0].scope_json), scope)) {
      throw new PolicyImportError('换版不能改变原制度的适用范围，请重新核实。')
    }
    await client.query('UPDATE knowledge_documents SET active = 0 WHERE document_id = $1 AND active = 1', [documentId])
  }
  await client.query(
    `INSERT INTO knowledge_documents
       (document_id, version, title, source, status, markdown, scope_json, active, withdrawn, category, owner_session)
     VALUES ($1, $2, $3, $4, 'reviewed', $5, $6, 1, 0, 'policy', NULL)`,
    [documentId, version, title, source, markdown, JSON.stringify(scope)],
  )
  for (const passage of passages) {
    await client.query(
      `INSERT INTO knowledge_passages (document_id, version, passage_id, section, text)
       VALUES ($1, $2, $3, $4, $5)`,
      [documentId, version, passage.passageId, passage.section, passage.text],
    )
  }
  await client.query(
    `INSERT INTO knowledge_change_events (document_id, version, event_type, created_at)
     VALUES ($1, $2, 'import', $3)`, [documentId, version, new Date().toISOString()],
  )
  return { ...result, imported: true }
}

export async function importPolicies(client: Client | PoolClient, schema: string, inputs: string[]) {
  validateSchemaName(schema)
  if (process.env.NODE_ENV?.trim().toLowerCase() === 'production' || !inputs.length) {
    throw new PolicyImportError('仅允许向非生产演练库导入非空制度批次。')
  }
  const policies = inputs.map(parsePolicy)
  if (client.getTransactionStatus() !== 'I') throw new PolicyImportError('导入需要空闲连接。')
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL search_path TO "${schema}", pg_temp`)
    const target = await client.query(
      `SELECT 1 WHERE current_database() = 'leader_pg_test' AND current_schema() = $1
       AND inet_server_port() = 56547 AND host(inet_server_addr()) = '127.0.0.1'
       AND current_setting('server_version_num')::int / 10000 = 17`, [schema],
    )
    if (!target.rowCount) throw new PolicyImportError('演练库连接目标或版本不正确。')
    await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [schema])
    const results = []
    for (const policy of policies) results.push(await publish(client, policy))
    if (results.some(result => result.imported)) {
      await rebuildSearchIndexes(client)
      await client.query("SELECT pg_notify('leader_wiki_change', $1)", [schema])
    }
    await client.query('COMMIT')
    return results
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}
