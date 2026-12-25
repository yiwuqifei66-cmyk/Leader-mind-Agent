import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import type { ModelClient } from '../agent/model-client.js'
import { RequestError } from '../contracts.js'
import { isUsableKnowledgePassage } from '../knowledge.js'
import {
  assertExtractableSourceAnswer, describeScriptDraft, editScriptDraft, extractFields, requireLeader, scriptDocument, type DraftRow,
} from '../leader-scripts.js'
import { notFound } from '../workbench-store.js'
import type { AccountSession } from './auth.js'
import type { PostgresRehearsalHandle } from './connection.js'
import { rebuildSearchIndexes } from './search.js'
import { checkedLinks, field, uuid, workspaceTransaction } from './workbench-routes.js'

const columns = `id, status, title, scenario, scope_json AS "scopeJson", script_body AS "scriptBody",
  boundaries, raw_input AS "rawInput", source_conversation_id AS "sourceConversationId",
  source_message_id AS "sourceMessageId", target_visibility AS "targetVisibility",
  published_document_id AS "publishedDocumentId", created_at AS "createdAt", updated_at AS "updatedAt"`

function input(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new RequestError(400, 'INVALID_INPUT', '请检查原话和适用场景。')
  }
  return value.trim()
}

async function owned(client: PoolClient, actor: AccountSession, id: string, allowPublished = false) {
  const { rows } = await client.query<DraftRow>(
    `SELECT ${columns} FROM leader_script_drafts WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
    [uuid(id, '草稿编号'), actor.user.id])
  const draft = rows[0]
  if (!draft || (draft.status !== 'draft' && !(allowPublished && draft.status === 'published'))) throw notFound()
  return draft
}

async function checkExtractableMessage(client: PoolClient, ownerId: string, messageId?: string, segmentId?: string): Promise<string | undefined> {
  if (!messageId) return undefined
  const { rows } = await client.query<{ answer: string | null }>(
    `SELECT r.answer FROM runs r JOIN conversations c ON c.id = r.conversation_id
     WHERE r.message_id = $1 AND c.session_id = $2 AND r.status = 'completed'
     ORDER BY r.rowid DESC LIMIT 1`,
    [messageId, ownerId],
  )
  return assertExtractableSourceAnswer(rows[0]?.answer, segmentId)
}

export function registerScriptRoutes(
  app: FastifyInstance, store: PostgresRehearsalHandle, schema: string,
  requireAccount: (request: FastifyRequest) => Promise<AccountSession>, model?: ModelClient,
) {
  const transaction = workspaceTransaction(store, schema)
  type DraftRequest = { Params: { id: string } }

  app.post('/api/knowledge/scripts/extract', async (request, reply) => {
    const actor = await requireAccount(request)
    const rawTextInput = input(field(request.body, 'rawText'), 12000)
    const hint = field(request.body, 'scenarioHint')
    const conversation = field(request.body, 'conversationId')
    const message = field(request.body, 'messageId')
    const segField = field(request.body, 'segmentId')
    const segmentId = segField === undefined ? undefined : input(segField, 40)
    if (segmentId && message === undefined) {
      throw new RequestError(400, 'INVALID_INPUT', '按段提炼必须附带来源消息编号。')
    }
    const links = {
      conversationId: conversation === undefined ? undefined : uuid(conversation, '来源对话'),
      messageId: message === undefined ? undefined : uuid(message, '来源消息'),
    }
    let authoritativeSegmentText: string | undefined
    // Never keep a database lock while the model runs. Check the source again before saving.
    if (links.messageId || links.conversationId) {
      await transaction(async client => {
        const checked = await checkedLinks(client, actor.ownerId, links)
        authoritativeSegmentText = await checkExtractableMessage(client, actor.ownerId, checked.messageId, segmentId)
      })
    }
    const rawText = authoritativeSegmentText ?? rawTextInput
    const draft = await extractFields({ rawText, scenarioHint: hint === undefined ? undefined : input(hint, 600) }, model)
    const saved = await transaction(async client => {
      const source = await checkedLinks(client, actor.ownerId, links)
      const latestText = await checkExtractableMessage(client, actor.ownerId, source.messageId, segmentId)
      const persistedRaw = latestText ?? rawText
      const { rows } = await client.query<DraftRow>(`INSERT INTO leader_script_drafts
        (id, owner_id, status, title, scenario, scope_json, script_body, boundaries, raw_input,
          source_conversation_id, source_message_id, target_visibility, created_at, updated_at)
        VALUES ($1,$2,'draft',$3,$4,$5,$6,$7,$8,$9,$10,'personal',$11,$11) RETURNING ${columns}`,
      [randomUUID(), actor.user.id, draft.title, draft.scenario, JSON.stringify(draft.scope), draft.scriptBody,
        draft.boundaries, persistedRaw, source.conversationId, source.messageId, new Date().toISOString()])
      return describeScriptDraft(rows[0]!)
    })
    return reply.code(201).send(saved)
  })
  app.get('/api/knowledge/scripts/drafts', async request => {
    const actor = await requireAccount(request)
    return transaction(async client => {
      const { rows } = await client.query<DraftRow>(`SELECT ${columns} FROM leader_script_drafts
        WHERE owner_id=$1 AND status='draft' ORDER BY updated_at DESC, id`, [actor.user.id])
      return { drafts: rows.map(describeScriptDraft) }
    })
  })
  app.patch<DraftRequest>('/api/knowledge/scripts/drafts/:id', async request => {
    const actor = await requireAccount(request)
    return transaction(async client => {
      const draft = editScriptDraft(await owned(client, actor, request.params.id), request.body)
      const { rows } = await client.query<DraftRow>(`UPDATE leader_script_drafts SET title=$2, scenario=$3,
        scope_json=$4, script_body=$5, boundaries=$6, updated_at=$7 WHERE id=$1 RETURNING ${columns}`,
      [draft.id, draft.title, draft.scenario, draft.scopeJson, draft.scriptBody, draft.boundaries, new Date().toISOString()])
      return describeScriptDraft(rows[0]!)
    })
  })
  app.delete<DraftRequest>('/api/knowledge/scripts/drafts/:id', async request => {
    const actor = await requireAccount(request)
    return transaction(async client => {
      const draft = await owned(client, actor, request.params.id)
      await client.query("UPDATE leader_script_drafts SET status='discarded', updated_at=$2 WHERE id=$1",
        [draft.id, new Date().toISOString()])
      return { ok: true }
    })
  })
  app.post<DraftRequest>('/api/knowledge/scripts/drafts/:id/publish', async request => {
    const actor = await requireAccount(request)
    const visibility = field(request.body, 'visibility')
    if (visibility !== 'personal' && visibility !== 'team') throw new RequestError(400, 'INVALID_INPUT', '发布范围无效。')
    if (visibility === 'team') requireLeader(actor)
    return transaction(async client => {
      const draft = await owned(client, actor, request.params.id, true)
      if (draft.status === 'published') {
        if (draft.targetVisibility === visibility) return describeScriptDraft(draft)
        throw new RequestError(409, 'SCRIPT_ALREADY_PUBLISHED', '这份草稿已发布。')
      }
      const { documentId, scope, markdown, sections } = scriptDocument(draft)
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [schema])
      await client.query(`INSERT INTO knowledge_documents
        (document_id, version, title, source, status, markdown, active, withdrawn, category,
        scope_json, owner_session, created_by, source_conversation_id, source_message_id)
        VALUES ($1,'1',$2,'Leader 经验话术','reviewed',$3,1,0,'leader_script',$4,$5,$6,$7,$8)`,
      [documentId, draft.title, markdown, JSON.stringify(scope), visibility === 'personal' ? actor.ownerId : null,
        actor.user.id, draft.sourceConversationId, draft.sourceMessageId])
      let index = 0
      for (const section of sections) {
        if (!isUsableKnowledgePassage(section.text)) continue
        await client.query(`INSERT INTO knowledge_passages (document_id,version,passage_id,section,text)
          VALUES ($1,'1',$2,$3,$4)`, [documentId, 'p' + (++index), section.section, section.text])
      }
      await rebuildSearchIndexes(client)
      const { rows } = await client.query<DraftRow>(`UPDATE leader_script_drafts SET status='published',
        target_visibility=$2, published_document_id=$3, updated_at=$4 WHERE id=$1 RETURNING ${columns}`,
      [draft.id, visibility, documentId, new Date().toISOString()])
      return describeScriptDraft(rows[0]!)
    })
  })
  app.delete<{ Params: { documentId: string } }>('/api/knowledge/scripts/team/:documentId', async request => {
    requireLeader(await requireAccount(request))
    return transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [schema])
      const result = await client.query(`UPDATE knowledge_documents SET active=0, withdrawn=1
        WHERE document_id=$1 AND owner_session IS NULL AND category='leader_script' AND active=1 AND withdrawn=0`,
      [request.params.documentId])
      if (!result.rowCount) throw notFound()
      await rebuildSearchIndexes(client)
      return { ok: true }
    })
  })
}
