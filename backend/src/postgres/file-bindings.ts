import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { changedFile, fileBinding, historySchema, linkedBinding, type AttachedFileMeta } from '../knowledge-files.js'
import { isLinkedKnowledgeId, type TeamKnowledge } from '../team-knowledge.js'

export async function prepareFileBindings(client: PoolClient, schema: string) {
  const fields = await client.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema=$1 AND table_name='knowledge_files'`, [schema])
  if (!fields.rowCount) return
  const ready = fields.rows.some(field => field.column_name === 'body_digest') &&
    fields.rows.some(field => field.column_name === 'body_version')
  if (ready && (await client.query("SELECT to_regclass($1) AS found", [schema + '.knowledge_file_history'])).rows[0].found) return
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL search_path TO "${schema}", pg_temp`)
    await client.query('ALTER TABLE knowledge_files ADD COLUMN IF NOT EXISTS body_version TEXT, ADD COLUMN IF NOT EXISTS body_digest TEXT')
    await client.query(historySchema(true))
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

// Callers apply their own visibility filters. Unbound legacy files remain in
// storage but cannot appear as the original for any live version.
export const currentFiles = `(
  SELECT f.* FROM knowledge_files f
  WHERE EXISTS (SELECT 1 FROM knowledge_documents d WHERE d.document_id=f.document_id
    AND d.owner_session IS NOT DISTINCT FROM f.owner_session AND d.active=1 AND d.withdrawn=0
    AND d.version=f.body_version AND encode(sha256(convert_to(d.markdown,'UTF8')),'hex')=f.body_digest)
  OR (f.owner_session IS NULL AND NOT EXISTS (SELECT 1 FROM knowledge_documents d WHERE d.document_id=f.document_id)
    AND EXISTS (SELECT 1 FROM canonical_documents c WHERE c.id=f.document_id AND c.active=1 AND c.withdrawn=0
      AND c.version=f.body_version AND encode(sha256(convert_to(c.markdown,'UTF8')),'hex')=f.body_digest))
)`

export async function saveBoundFile(client: PoolClient, id: string, owner: string | null, file: AttachedFileMeta,
  bytes: Uint8Array, expectedVersion?: string, team?: TeamKnowledge) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['file:' + id])
  let binding
  if (isLinkedKnowledgeId(id)) {
    binding = linkedBinding(team, id)
  } else {
    const local = await client.query(`SELECT version,markdown FROM knowledge_documents WHERE document_id=$1
      AND owner_session IS NOT DISTINCT FROM $2 AND active=1 AND withdrawn=0 FOR SHARE`, [id, owner])
    const row = local.rows[0] ?? (owner === null && (await client.query(`SELECT version,markdown FROM canonical_documents
      WHERE id=$1 AND active=1 AND withdrawn=0 AND NOT EXISTS
      (SELECT 1 FROM knowledge_documents WHERE document_id=$1) FOR SHARE`, [id])).rows[0])
    if (row) binding = fileBinding(row.version, row.markdown)
  }
  if (!binding || (expectedVersion !== undefined && expectedVersion !== binding.version)) changedFile()
  await client.query(`INSERT INTO knowledge_file_history
    (archive_id,document_id,owner_session,file_name,media_type,size,bytes,updated_at,body_version,body_digest)
    SELECT $1,document_id,owner_session,file_name,media_type,size,bytes,updated_at,body_version,body_digest
    FROM knowledge_files WHERE document_id=$2 AND owner_session IS NOT DISTINCT FROM $3 FOR UPDATE`, [randomUUID(), id, owner])
  const saved = await client.query(`INSERT INTO knowledge_files
    (document_id,owner_session,file_name,media_type,size,bytes,updated_at,body_version,body_digest)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (document_id) DO UPDATE SET file_name=excluded.file_name,media_type=excluded.media_type,
      size=excluded.size,bytes=excluded.bytes,updated_at=excluded.updated_at,
      body_version=excluded.body_version,body_digest=excluded.body_digest
    WHERE knowledge_files.owner_session IS NOT DISTINCT FROM excluded.owner_session`,
  [id, owner, file.fileName, file.mediaType, file.size, bytes, file.updatedAt, binding.version, binding.digest])
  if (saved.rowCount !== 1) changedFile()
}
