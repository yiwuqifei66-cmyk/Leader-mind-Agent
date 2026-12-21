import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { accountCookie, accountSessionSeconds, legacyCookie } from '../account-auth.js'
import { RequestError, type FeedbackCategory, type FeedbackItem } from '../contracts.js'
import { feedbackCategoryLabels, formatFeedbackCsv, formatFeedbackMarkdown } from '../feedback-export.js'
import type { AccountSession } from './auth.js'
import type { PostgresRehearsalHandle } from './connection.js'
import { validateSchemaName } from './migration.js'

export function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
}

function notFound(): never {
  throw new RequestError(404, 'NOT_FOUND', '找不到这条记录。')
}
function badInput(label: string): never {
  throw new RequestError(400, 'INVALID_INPUT', label + '无效或缺失。')
}
export function uuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value)) badInput(label)
  return value.toLowerCase()
}
function requiredContent(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 2000) badInput('反馈内容')
  return value.trim()
}
type Links = { conversationId?: string; messageId?: string; answerId?: string }

async function lockConversation(client: PoolClient, owner: string, id: string) {
  const row = await client.query('SELECT id FROM conversations WHERE id=$1 AND session_id=$2 FOR UPDATE', [id, owner])
  if (!row.rowCount) notFound()
}

export async function checkedLinks(client: PoolClient, owner: string, links: Links) {
  let { conversationId, messageId, answerId } = links
  if (conversationId !== undefined && answerId === undefined && messageId === undefined) await lockConversation(client, owner, conversationId)
  if (answerId !== undefined || messageId !== undefined) {
    const query = answerId !== undefined
      ? 'SELECT r.conversation_id AS "conversationId", r.message_id AS "messageId" FROM runs r JOIN conversations c ON c.id=r.conversation_id WHERE r.answer_id=$1 AND c.session_id=$2 FOR UPDATE OF c'
      : 'SELECT m.conversation_id AS "conversationId", m.id AS "messageId" FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=$1 AND c.session_id=$2 FOR UPDATE OF c'
    const { rows } = await client.query<{ conversationId: string; messageId: string }>(query, [answerId ?? messageId, owner])
    const row = rows[0]
    if (!row || (conversationId !== undefined && conversationId !== row.conversationId) || (messageId !== undefined && messageId !== row.messageId)) notFound()
    conversationId = row.conversationId
    messageId = row.messageId
  }
  return { conversationId, messageId, answerId }
}

const feedbackColumns = `json_strip_nulls(json_build_object(
  'id', id, 'category', category, 'content', reason, 'authorUsername', author_username,
  'createdAt', created_at, 'updatedAt', updated_at, 'authorAccountId', author_account_id,
  'conversationId', conversation_id, 'messageId', message_id, 'answerId', answer_id)) AS item`

async function saveFeedback(client: PoolClient, session: AccountSession, content: string, category: FeedbackCategory, links: Links, upsert: boolean) {
  const { ownerId, user } = session
  const { conversationId, messageId, answerId } = await checkedLinks(client, ownerId, links)
  const now = new Date().toISOString()
  const { rows } = await client.query<{ item: FeedbackItem }>(`
    INSERT INTO feedback (id, session_id, author_account_id, author_username, category,
      reason, conversation_id, message_id, answer_id, created_at, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
    ON CONFLICT (session_id, answer_id) WHERE answer_id IS NOT NULL ${upsert ? `DO UPDATE SET reason=excluded.reason,
      category=excluded.category, updated_at=excluded.updated_at,
      conversation_id=excluded.conversation_id, message_id=excluded.message_id,
      author_account_id=excluded.author_account_id, author_username=excluded.author_username` : 'DO NOTHING'}
    RETURNING ${feedbackColumns}`,
  [randomUUID(), ownerId, user.id, user.username, category, content, conversationId ?? null, messageId ?? null, answerId ?? null, now])
  if (!rows[0]) throw new RequestError(409, 'REQUEST_CONFLICT', '这条答复已有反馈。')
  return rows[0].item
}

async function removeGapContributions(client: PoolClient, id: string) {
  const { rows } = await client.query<{ events: string | null; gaps: string | null }>(
    "SELECT to_regclass('wiki_gap_events') AS events, to_regclass('wiki_gaps') AS gaps")
  if (!rows[0]?.events || !rows[0]?.gaps) return
  const ref = createHash('sha256').update('wiki-gap-conv:v1:' + id).digest('hex')
  const affected = await client.query<{ gap_id: string }>('DELETE FROM wiki_gap_events WHERE source_ref=$1 RETURNING gap_id', [ref])
  for (const gapId of new Set(affected.rows.map(row => row.gap_id))) {
    await client.query('SELECT id FROM wiki_gaps WHERE id=$1 FOR UPDATE', [gapId])
    const { rows: stats } = await client.query<{ count: string; first: string | null; last: string | null }>(
      'SELECT count(*) AS count,min(occurred_at) AS first,max(occurred_at) AS last FROM wiki_gap_events WHERE gap_id=$1', [gapId])
    const stat = stats[0]!
    if (!Number(stat.count)) await client.query('DELETE FROM wiki_gaps WHERE id=$1', [gapId])
    else await client.query('UPDATE wiki_gaps SET occurrence_count=$2,first_seen_at=$3,last_seen_at=$4,revision=revision+1,updated_at=$5 WHERE id=$1',
      [gapId, stat.count, stat.first, stat.last, new Date().toISOString()])
  }
}

export function workspaceTransaction(store: PostgresRehearsalHandle, schema: string) {
  validateSchemaName(schema)
  return async function transaction<T>(action: (client: PoolClient) => Promise<T>) {
    const client = await store.pool.connect()
    let discard = false
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL search_path TO "${schema}", pg_catalog`)
      const result = await action(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally { client.release(discard) }
  }
}

export function registerRemainingWorkbenchRoutes(
  app: FastifyInstance, store: PostgresRehearsalHandle, schema: string,
  requireAccount: (request: FastifyRequest) => Promise<AccountSession>,
  cancelConversation?: (owner: string, id: string) => void,
) {
  validateSchemaName(schema)
  const transaction = workspaceTransaction(store, schema)
  app.post('/api/auth/register', async (request, reply) => {
    store.auth.limit('register:' + request.ip, 6)
    const claimLegacy = field(request.body, 'claimLegacy')
    if (claimLegacy !== undefined && typeof claimLegacy !== 'boolean') badInput('旧会话关联')
    const { user, token } = await store.auth.register(field(request.body, 'username'), field(request.body, 'password'),
      claimLegacy === true, request.cookies[legacyCookie], request.cookies[accountCookie], field(request.body, 'invitation'))
    const options = { path: '/api', httpOnly: true, sameSite: 'strict' as const, secure: request.protocol === 'https' }
    reply.setCookie(accountCookie, token, { ...options, maxAge: accountSessionSeconds })
    if (claimLegacy) reply.clearCookie(legacyCookie, options)
    return reply.code(201).send({ authenticationRequired: true, user, legacyAvailable: false })
  })

  app.delete<{ Params: { id: string } }>('/api/conversations/:id', async request => {
    const { ownerId } = await requireAccount(request)
    const id = uuid(request.params.id, '对话编号')
    await transaction(async client => {
      await client.query('SELECT id FROM sessions WHERE id=$1 FOR UPDATE', [ownerId])
      await lockConversation(client, ownerId, id)
      await removeGapContributions(client, id)
      await client.query(`DELETE FROM personal_memory_extractions WHERE job_id IN
        (SELECT id FROM personal_memory_jobs WHERE owner=$1 AND conversation_id=$2 AND status<>'completed')`, [ownerId, id])
      await client.query("DELETE FROM personal_memory_jobs WHERE owner=$1 AND conversation_id=$2 AND status<>'completed'", [ownerId, id])
      await client.query('DELETE FROM run_references WHERE run_id IN (SELECT id FROM runs WHERE conversation_id=$1)', [id])
      await client.query('UPDATE runs SET retry_of=NULL WHERE conversation_id=$1', [id])
      await client.query('DELETE FROM runs WHERE conversation_id=$1', [id])
      await client.query('DELETE FROM messages WHERE conversation_id=$1', [id])
      await client.query('DELETE FROM attachments WHERE conversation_id=$1', [id])
      await client.query('DELETE FROM conversations WHERE id=$1 AND session_id=$2', [id, ownerId])
    })
    cancelConversation?.(ownerId, id)
    store.memoryJobs.onConversationDeleted(ownerId, id)
    return { deleted: true, id }
  })

  app.post<{ Params: { id: string } }>('/api/messages/:id/feedback', async request => {
    const session = await requireAccount(request)
    const answerId = uuid(request.params.id, '答复编号')
    const content = requiredContent(field(request.body, 'reason'))
    const item = await transaction(client => saveFeedback(client, session, content, 'wrong_answer', { answerId }, true))
    return { feedbackId: item.id }
  })
  app.post('/api/feedback', async (request, reply) => {
    const session = await requireAccount(request)
    const content = requiredContent(field(request.body, 'content'))
    const category = field(request.body, 'category')
    if (category !== undefined && (typeof category !== 'string' || !Object.hasOwn(feedbackCategoryLabels, category))) badInput('反馈分类')
    const links: Links = {}
    for (const [key, label] of [['conversationId', '对话编号'], ['messageId', '消息编号'], ['answerId', '答复编号']] as const) {
      const value = field(request.body, key)
      if (value !== undefined) links[key] = uuid(value, label)
    }
    const item = await transaction(client => saveFeedback(client, session, content, (category ?? 'other') as FeedbackCategory, links, false))
    return reply.code(201).send({ item })
  })
  app.get('/api/feedback/export', async (request, reply) => {
    const { ownerId } = await requireAccount(request)
    const format = field(request.query, 'format')
    if (format !== undefined && format !== 'markdown' && format !== 'csv') badInput('导出格式')
    const items = await store.workbench.listFeedback(ownerId)
    const csv = format === 'csv'
    return reply.type(csv ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="trial-feedback.' + (csv ? 'csv' : 'md') + '"')
      .send(csv ? formatFeedbackCsv(items) : formatFeedbackMarkdown(items, '本人反馈'))
  })
}
