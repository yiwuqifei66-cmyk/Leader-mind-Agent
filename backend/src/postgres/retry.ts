import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { RequestError } from '../contracts.js'
import { validateSchemaName } from './migration.js'
import type { RunStatus, SubmitResult } from './workbench.js'

type Attempt = {
  id: string
  status: RunStatus
  sequence: string
}

export async function retryFailed(pool: Pool, schema: string, owner: string, runId: string): Promise<SubmitResult> {
  validateSchemaName(schema)
  if (process.env.NODE_ENV === 'production') throw new Error('Rehearsal only')
  const client = await pool.connect()
  let discard = false
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL search_path TO "${schema}"`)
    const check = await client.query(
      `SELECT 1 WHERE current_schema() = $1 AND current_database() = 'leader_pg_test'
        AND host(inet_server_addr()) = '127.0.0.1' AND inet_server_port() = 56547
        AND current_setting('server_version_num')::int / 10000 = 17`, [schema],
    )
    if (!check.rowCount) throw new Error('Invalid PostgreSQL rehearsal target')

    // Serialize submissions and retries on the same conversation. Read children
    // in a new statement after acquiring the lock so concurrent retries converge.
    const locked = await client.query<{
      conversationId: string; messageId: string; attachmentId: string | null
    }>(
      `SELECT c.id AS "conversationId", m.id AS "messageId", m.attachment_id AS "attachmentId"
       FROM runs r JOIN conversations c ON r.conversation_id = c.id
       JOIN messages m ON m.id = r.message_id AND m.conversation_id = c.id
       WHERE r.id = $1 AND c.session_id = $2 FOR UPDATE OF c`, [runId, owner],
    )
    const message = locked.rows[0]
    if (!message) throw new RequestError(404, 'NOT_FOUND', '找不到这条记录。')
    const previous = await client.query<Attempt>(
      `SELECT id, status, sequence FROM runs
       WHERE retry_of = $1 AND conversation_id = $2 AND message_id = $3`,
      [runId, message.conversationId, message.messageId],
    )
    const existing = previous.rows[0]
    if (existing) {
      await client.query('COMMIT')
      return { ...message, runId: existing.id, status: existing.status, sequence: Number(existing.sequence), deduplicated: true }
    }
    const latest = await client.query<Attempt>(
      `SELECT id, status, sequence FROM runs WHERE conversation_id = $1 AND message_id = $2
       ORDER BY rowid DESC LIMIT 1 FOR UPDATE`, [message.conversationId, message.messageId],
    )
    const failed = latest.rows[0]
    if (!failed || failed.id !== runId || failed.status !== 'failed') {
      throw new RequestError(409, 'NOT_RETRYABLE', '只有回复失败的提问可以重试。')
    }
    const busy = await client.query("SELECT 1 FROM runs WHERE conversation_id = $1 AND status = 'running'", [message.conversationId])
    if (busy.rowCount) throw new RequestError(409, 'RUN_CONFLICT', '请等待当前回复结束。')

    const id = randomUUID()
    await client.query(
      `INSERT INTO runs (id, conversation_id, message_id, retry_of, status, sequence, text)
       VALUES ($1, $2, $3, $4, 'running', 0, '')`, [id, message.conversationId, message.messageId, runId],
    )
    await client.query('UPDATE conversations SET updated_at = $1 WHERE id = $2', [new Date().toISOString(), message.conversationId])
    await client.query('COMMIT')
    return { ...message, runId: id, status: 'running', sequence: 0, deduplicated: false }
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { discard = true }
    throw error
  } finally {
    client.release(discard)
  }
}
