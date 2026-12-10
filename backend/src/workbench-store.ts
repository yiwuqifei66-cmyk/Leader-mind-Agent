import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isSocialAnswer, RequestError } from './contracts.js'
import type {
  AgentInput, Answer, ApiError, AttachmentInfo, AttachmentInput, AttachmentMediaType, Conversation, ConversationSummary,
  PassageKey, Run, RunTraceStep, Submission, TracePhase,
} from './contracts.js'
import { writeTransaction } from './database.js'

type Row = {
  id: string; conversation_id: string; message_id: string; status: Run['status']; sequence: number;
  text: string; thinking: string; model_id: string | null; answer: string | null; error: string | null; trace: string | null;
}

type ReferenceRow = PassageKey & { referenceId: string }
type MessageRow = { id: string; question: string; rowid: number; attachment_id: string | null }
type ModelSelection = { requested?: string; resolve: (requested?: string, mediaType?: AttachmentMediaType) => string }
const runWithModel = 'SELECT runs.*, messages.model_id FROM runs JOIN messages ON messages.id = runs.message_id'
const attachmentFields = 'attachments.id AS attachmentId, name, media_type AS mediaType, length(bytes) AS size'
const attachmentLifetime = 24 * 60 * 60 * 1000

export type AttachmentLimits = { ownerBytes?: number; conversationCount?: number }

export function notFound(): RequestError {
  return new RequestError(404, 'NOT_FOUND', '找不到这条记录。')
}

function toRun(row: Row): Run {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    status: row.status,
    sequence: row.sequence,
    text: row.text,
    ...(row.thinking ? { thinking: row.thinking } : {}),
    ...(row.model_id ? { modelId: row.model_id } : {}),
    ...(row.trace ? { trace: JSON.parse(row.trace) as RunTraceStep[] } : {}),
    ...(row.answer ? { answer: JSON.parse(row.answer) as Answer } : {}),
    ...(row.error ? { error: JSON.parse(row.error) as ApiError } : {}),
  }
}

export class WorkbenchStore {
  constructor(private readonly db: DatabaseSync, private readonly attachmentLimits: AttachmentLimits = {}) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        title TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        temporary INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS conversations_session ON conversations(session_id, updated_at);
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        name TEXT NOT NULL,
        media_type TEXT NOT NULL,
        bytes BLOB NOT NULL,
        expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS attachments_expires_at ON attachments(expires_at);
      CREATE INDEX IF NOT EXISTS attachments_conversation ON attachments(conversation_id);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        request_id TEXT NOT NULL,
        question TEXT NOT NULL,
        model_id TEXT,
        UNIQUE(conversation_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        message_id TEXT NOT NULL REFERENCES messages(id),
        retry_of TEXT UNIQUE REFERENCES runs(id),
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
        sequence INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL DEFAULT '',
        thinking TEXT NOT NULL DEFAULT '',
        answer_id TEXT UNIQUE,
        answer TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS runs_message ON runs(message_id);
      CREATE INDEX IF NOT EXISTS runs_conversation_message ON runs(conversation_id, message_id);
      CREATE UNIQUE INDEX IF NOT EXISTS runs_active_conversation
        ON runs(conversation_id) WHERE status = 'running';
      CREATE TABLE IF NOT EXISTS run_references (
        id TEXT PRIMARY KEY NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(id),
        document_id TEXT NOT NULL,
        version TEXT NOT NULL,
        passage_id TEXT NOT NULL,
        published INTEGER NOT NULL DEFAULT 0,
        UNIQUE(run_id, document_id, version, passage_id)
      );
      CREATE INDEX IF NOT EXISTS run_references_preview
        ON run_references(document_id, version, passage_id) WHERE published = 1;
      CREATE TABLE IF NOT EXISTS feedback (
        id TEXT PRIMARY KEY NOT NULL,
        answer_id TEXT UNIQUE NOT NULL REFERENCES runs(answer_id),
        reason TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
    this.transaction(() => {
      if (!this.db.prepare('PRAGMA table_info(conversations)').all().some(({ name }) => name === 'temporary')) {
        this.db.exec('ALTER TABLE conversations ADD COLUMN temporary INTEGER NOT NULL DEFAULT 0')
      }
      const columns = this.db.prepare('PRAGMA table_info(messages)').all()
      if (!columns.some((column) => column.name === 'model_id')) {
        this.db.exec('ALTER TABLE messages ADD COLUMN model_id TEXT')
      }
      if (!columns.some((column) => column.name === 'attachment_id')) {
        this.db.exec('ALTER TABLE messages ADD COLUMN attachment_id TEXT REFERENCES attachments(id)')
      }
      const runColumns = this.db.prepare('PRAGMA table_info(runs)').all()
      if (!runColumns.some(({ name }) => name === 'thinking')) {
        this.db.exec("ALTER TABLE runs ADD COLUMN thinking TEXT NOT NULL DEFAULT ''")
      }
      if (!runColumns.some(({ name }) => name === 'trace')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN trace TEXT')
      }
    })
  }

  recoverInterruptedRuns(): void {
    const error: ApiError = { code: 'INTERRUPTED', message: '服务已重启，之前的回复中断了。可以重试。' }
    this.db.prepare(`UPDATE runs SET status = 'failed', sequence = sequence + 1, error = ?
      WHERE status = 'running'`).run(JSON.stringify(error))
    this.removeExpiredAttachments()
  }

  createSession(id: string): void {
    this.db.prepare('INSERT INTO sessions (id) VALUES (?)').run(id)
  }

  listConversations(sessionId: string): ConversationSummary[] {
    return this.db.prepare(`SELECT id, title, updated_at AS updatedAt, temporary FROM conversations
      WHERE session_id = ? AND EXISTS (SELECT 1 FROM messages WHERE conversation_id = conversations.id)
      ORDER BY updated_at DESC, rowid DESC`).all(sessionId).map((row) => ({
        id: String(row.id), title: String(row.title), updatedAt: String(row.updatedAt),
        ...(row.temporary ? { temporary: true } : {}),
      }))
  }

  requireConversation(sessionId: string, id: string): void {
    if (!this.db.prepare('SELECT 1 FROM conversations WHERE id = ? AND session_id = ?').get(id, sessionId)) {
      throw notFound()
    }
  }

  deleteConversation(sessionId: string, id: string, cleanupMemory?: () => void): void {
    this.transaction(() => {
      this.requireConversation(sessionId, id)
      this.db.prepare(`DELETE FROM feedback WHERE answer_id IN (
        SELECT answer_id FROM runs WHERE conversation_id = ? AND answer_id IS NOT NULL)`).run(id)
      this.db.prepare('DELETE FROM run_references WHERE run_id IN (SELECT id FROM runs WHERE conversation_id = ?)').run(id)
      this.db.prepare('UPDATE runs SET retry_of = NULL WHERE conversation_id = ?').run(id)
      this.db.prepare('DELETE FROM runs WHERE conversation_id = ?').run(id)
      this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
      this.db.prepare('DELETE FROM attachments WHERE conversation_id = ?').run(id)
      this.db.prepare('DELETE FROM conversations WHERE id = ? AND session_id = ?').run(id, sessionId)
      cleanupMemory?.()
    })
  }

  createConversation(sessionId: string, id: string, temporary?: boolean): Conversation {
    const existing = this.db.prepare('SELECT temporary FROM conversations WHERE id = ? AND session_id = ?')
      .get(id, sessionId)
    if (existing && temporary !== undefined && Boolean(existing.temporary) !== temporary) {
      throw new RequestError(409, 'REQUEST_CONFLICT', '对话建立后不能更改临时模式。')
    }
    this.db.prepare(`INSERT INTO conversations (id, session_id, title, updated_at, temporary)
      VALUES (?, ?, '新对话', ?, ?) ON CONFLICT(id) DO NOTHING`).run(id, sessionId, new Date().toISOString(), Number(temporary === true))
    return this.conversation(sessionId, id)
  }

  saveAttachment(sessionId: string, conversationId: string, name: string, mediaType: AttachmentMediaType, bytes: Uint8Array): AttachmentInfo {
    return this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM conversations WHERE id = ? AND session_id = ?').get(conversationId, sessionId)) {
        throw notFound()
      }
      const now = Date.now()
      this.removeExpiredAttachments(now)
      const { count } = this.db.prepare('SELECT COUNT(*) AS count FROM attachments WHERE conversation_id = ?')
        .get(conversationId) as { count: number }
      const conversationLimit = this.attachmentLimits.conversationCount ?? 30
      if (count >= conversationLimit) {
        throw new RequestError(400, 'ATTACHMENT_QUOTA_EXCEEDED', `每段对话最多可上传 ${conversationLimit} 个附件。请在新对话中上传。`)
      }
      const { size } = this.db.prepare(`SELECT COALESCE(SUM(length(bytes)), 0) AS size FROM attachments
        JOIN conversations ON conversations.id = attachments.conversation_id WHERE conversations.session_id = ?`)
        .get(sessionId) as { size: number }
      if (size + bytes.byteLength > (this.attachmentLimits.ownerBytes ?? 100 * 1024 * 1024)) {
        throw new RequestError(400, 'ATTACHMENT_QUOTA_EXCEEDED', '附件总容量已达上限。请改用更小的文件，或等未提交的附件过期后再上传。')
      }
      const attachmentId = randomUUID()
      this.db.prepare(`INSERT INTO attachments (id, conversation_id, name, media_type, bytes, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(attachmentId, conversationId, name, mediaType, bytes, now + attachmentLifetime)
      return { attachmentId, name, mediaType, size: bytes.byteLength }
    })
  }

  ownedAttachment(sessionId: string, conversationId: string, attachmentId: string): AttachmentInput {
    const attachment = this.db.prepare(`SELECT ${attachmentFields}, bytes FROM attachments
      JOIN conversations ON conversations.id = attachments.conversation_id
      WHERE attachments.id = ? AND conversations.id = ? AND conversations.session_id = ?
      AND (expires_at IS NULL OR expires_at > ?)`).get(attachmentId, conversationId, sessionId, Date.now()) as AttachmentInput | undefined
    if (!attachment) throw notFound()
    return attachment
  }

  private removeExpiredAttachments(now = Date.now()): void {
    this.db.prepare('DELETE FROM attachments WHERE expires_at <= ?').run(now)
  }

  knowledgeSource(sessionId: string, conversationId?: string, messageId?: string): { conversationId?: string; messageId?: string } {
    if (messageId) {
      const row = this.db.prepare(`SELECT c.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = ? AND c.session_id = ? AND (? IS NULL OR c.id = ?)`)
        .get(messageId, sessionId, conversationId ?? null, conversationId ?? null)
      if (typeof row?.id !== 'string') throw notFound()
      return { conversationId: row.id, messageId }
    }
    if (conversationId) {
      if (!this.db.prepare('SELECT 1 FROM conversations WHERE id = ? AND session_id = ?').get(conversationId, sessionId)) throw notFound()
      return { conversationId }
    }
    return {}
  }

  conversation(sessionId: string, id: string): Conversation {
    const summary = this.db.prepare(`SELECT id, title, updated_at AS updatedAt, temporary FROM conversations
      WHERE id = ? AND session_id = ?`).get(id, sessionId) as (Omit<ConversationSummary, 'temporary'> & { temporary: number }) | undefined
    if (!summary) throw notFound()
    const messages = this.db.prepare(`SELECT id, question, rowid, attachment_id FROM messages
      WHERE conversation_id = ? ORDER BY rowid`).all(id) as MessageRow[]
    const latest = new Map<string, Run>()
    const attachments = new Map<string, AttachmentInfo>()
    if (messages.length) {
      const rows = this.db.prepare(`${runWithModel} WHERE runs.rowid IN (
        SELECT MAX(rowid) FROM runs WHERE conversation_id = ? GROUP BY message_id
      )`).all(id) as Row[]
      for (const row of rows) latest.set(row.message_id, toRun(row))

      const files = this.db.prepare(`SELECT messages.id AS messageId, ${attachmentFields} FROM messages
        JOIN attachments ON attachments.id = messages.attachment_id WHERE messages.conversation_id = ?`)
        .all(id) as (AttachmentInfo & { messageId: string })[]
      for (const { messageId, ...file } of files) attachments.set(messageId, file)
    }
    const { temporary, ...head } = summary
    return { ...head, ...(temporary ? { temporary: true } : {}), exchanges: messages.map((message) => ({
      id: message.id, question: message.question, run: latest.get(message.id)!,
      ...(message.attachment_id ? { attachment: attachments.get(message.id) } : {}),
    })) }
  }

  submit(sessionId: string, conversationId: string, requestId: string, question: string, model?: ModelSelection, attachmentId?: string): {
    submission: Submission; start: boolean;
  } {
    return this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM conversations WHERE id = ? AND session_id = ?').get(conversationId, sessionId)) {
        throw notFound()
      }
      const existing = this.db.prepare(`SELECT id, question, model_id, attachment_id FROM messages WHERE conversation_id = ? AND request_id = ?`)
        .get(conversationId, requestId) as (MessageRow & { model_id: string | null }) | undefined
      if (existing) {
        if (question !== existing.question || (attachmentId ?? null) !== existing.attachment_id
          || (model?.requested !== undefined && model.requested !== existing.model_id)) {
          throw new RequestError(409, 'REQUEST_CONFLICT', '这个发送编号已用于其他内容、附件或模型。')
        }
        const first = this.db.prepare('SELECT id FROM runs WHERE message_id = ? AND retry_of IS NULL').get(existing.id) as { id: string }
        return { submission: { messageId: existing.id, runId: first.id }, start: false }
      }

      this.ensureIdle(conversationId)
      const attachment = attachmentId ? this.ownedAttachment(sessionId, conversationId, attachmentId) : undefined
      const modelId = model?.resolve(model.requested, attachment?.mediaType) ?? null
      const messageId = randomUUID()
      const firstMessage = !this.db.prepare('SELECT 1 FROM messages WHERE conversation_id = ?').get(conversationId)
      this.db.prepare(`INSERT INTO messages (id, conversation_id, request_id, question, model_id, attachment_id) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(messageId, conversationId, requestId, question, modelId, attachmentId ?? null)
      if (attachmentId) this.db.prepare('UPDATE attachments SET expires_at = NULL WHERE id = ?').run(attachmentId)
      const title = Array.from((question || attachment?.name || '新对话').replace(/\s+/gu, ' ')).slice(0, 60).join('')
      this.db.prepare(`UPDATE conversations SET updated_at = ?, title = CASE WHEN ? THEN ? ELSE title END WHERE id = ?`)
        .run(new Date().toISOString(), Number(firstMessage), title, conversationId)
      return { submission: this.insertRun(conversationId, messageId), start: true }
    })
  }

  retry(sessionId: string, id: string, ensureModel?: (modelId?: string) => void): { submission: Submission; start: boolean } {
    return this.transaction(() => {
      const run = this.ownedRun(sessionId, id)
      const existing = this.db.prepare('SELECT id FROM runs WHERE retry_of = ?').get(id) as { id: string } | undefined
      if (existing) return { submission: { messageId: run.messageId, runId: existing.id }, start: false }
      if (run.status !== 'failed' || this.latestRun(run.messageId).id !== id) {
        throw new RequestError(409, 'NOT_RETRYABLE', '只有回复失败的提问可以重试。')
      }
      this.ensureIdle(run.conversationId)
      ensureModel?.(run.modelId)
      return { submission: this.insertRun(run.conversationId, run.messageId, run.id), start: true }
    })
  }

  ownedRun(sessionId: string, id: string): Run {
    const row = this.db.prepare(`${runWithModel} JOIN conversations ON conversations.id = runs.conversation_id
      WHERE runs.id = ? AND conversations.session_id = ?`).get(id, sessionId) as Row | undefined
    if (!row) throw notFound()
    return toRun(row)
  }

  hasActiveRun(id: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM runs WHERE id = ? AND status = 'running'`).get(id))
  }

  activeRunId(conversationId: string): string | undefined {
    const row = this.db.prepare("SELECT id FROM runs WHERE conversation_id = ? AND status = 'running'")
      .get(conversationId) as { id: string } | undefined
    return row?.id
  }

  runOwner(id: string, activeOnly = false) {
    const row = this.db.prepare(`SELECT conversations.session_id AS owner, conversations.temporary FROM runs
      JOIN conversations ON conversations.id = runs.conversation_id
      WHERE runs.id = ? AND (? = 0 OR runs.status = 'running')`).get(id, Number(activeOnly))
    if (!row) throw notFound()
    return { owner: String(row.owner), temporary: Boolean(row.temporary) }
  }

  agentInput(runId: string): AgentInput & { modelId?: string } {
    const run = this.run(runId)
    const message = this.db.prepare('SELECT id, question, rowid, attachment_id FROM messages WHERE id = ?').get(run.messageId) as MessageRow
    const earlier = this.db.prepare(`SELECT id, question, rowid, attachment_id FROM messages WHERE conversation_id = ? AND rowid < ?
      ORDER BY rowid DESC LIMIT 8`).all(run.conversationId, message.rowid) as MessageRow[]
    const turns = earlier.map((entry) => ({ entry, answer: this.latestRun(entry.id).answer }))
    const latest = turns.find(({ answer }) => !isSocialAnswer(answer))
    const previousId = latest && (latest.answer?.attachmentEvidence?.attachmentId ?? latest.entry.attachment_id)
    const open = (id: string) => this.db.prepare(`SELECT ${attachmentFields}, bytes FROM attachments
      WHERE id = ? AND conversation_id = ? AND expires_at IS NULL`).get(id, run.conversationId) as AttachmentInput | undefined
    return {
      runId,
      modelId: run.modelId,
      question: message.question,
      ...(message.attachment_id ? { attachment: open(message.attachment_id) }
        : previousId ? { previousAttachment: open(previousId) } : {}),
      history: turns.reverse().map(({ entry, answer }) => ({ question: entry.question, ...(answer ? { answer } : {}) })),
    }
  }

  append(id: string, text: string, deltaCount = 1, thinking = ''): number | undefined {
    const row = this.db.prepare(`UPDATE runs SET sequence = sequence + ?, text = text || ?, thinking = thinking || ?
      WHERE id = ? AND status = 'running' RETURNING sequence`).get(deltaCount, text, thinking, id) as { sequence: number } | undefined
    return row?.sequence
  }

  appendTrace(id: string, phase: TracePhase): RunTraceStep | undefined {
    const row = this.db.prepare(`UPDATE runs SET trace = json_insert(COALESCE(trace, '[]'), '$[#]',
      json_object('stepIndex', json_array_length(COALESCE(trace, '[]')) + 1, 'phase', ?, 'at', ?))
      WHERE id = ? AND status = 'running' RETURNING trace`).get(phase, new Date().toISOString(), id) as { trace: string } | undefined
    return row ? (JSON.parse(row.trace) as RunTraceStep[]).at(-1) : undefined
  }

  complete(id: string, answer: Answer, referenceIds: string[]): Run {
    return this.transaction(() => {
      const updated = this.db.prepare(`UPDATE runs SET status = 'completed', sequence = sequence + 1, answer_id = ?, answer = ?
        WHERE id = ? AND status = 'running'`).run(answer.id, JSON.stringify(answer), id)
      if (updated.changes) {
        const publish = this.db.prepare('UPDATE run_references SET published = 1 WHERE run_id = ? AND id = ?')
        for (const ref of referenceIds) publish.run(id, ref)
      }
      return this.run(id)
    })
  }

  fail(id: string, error: ApiError): Run {
    this.db.prepare(`UPDATE runs SET status = 'failed', sequence = sequence + 1, error = ?
      WHERE id = ? AND status = 'running'`).run(JSON.stringify(error), id)
    return this.run(id)
  }

  registerReference(runId: string, passage: PassageKey): string {
    const reference = this.db.prepare(`INSERT INTO run_references (id, run_id, document_id, version, passage_id)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id, document_id, version, passage_id)
      DO UPDATE SET id = run_references.id RETURNING id`)
      .get(randomUUID(), runId, passage.documentId, passage.version, passage.passageId) as { id: string }
    return reference.id
  }

  reference(runId: string, referenceId: string): ReferenceRow | undefined {
    return this.db.prepare(`SELECT id AS referenceId, document_id AS documentId, version, passage_id AS passageId
      FROM run_references WHERE run_id = ? AND id = ?`).get(runId, referenceId) as ReferenceRow | undefined
  }

  canPreview(sessionId: string, passage: PassageKey): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM run_references AS refs
      JOIN runs ON runs.id = refs.run_id JOIN conversations ON conversations.id = runs.conversation_id
      WHERE refs.published = 1 AND conversations.session_id = ? AND refs.document_id = ?
      AND refs.version = ? AND refs.passage_id = ?`).get(sessionId, passage.documentId, passage.version, passage.passageId))
  }

  saveFeedback(sessionId: string, answerId: string, reason: string): { feedbackId: string } {
    if (!this.db.prepare(`SELECT 1 FROM runs JOIN conversations ON conversations.id = runs.conversation_id
      WHERE runs.answer_id = ? AND conversations.session_id = ?`).get(answerId, sessionId)) throw notFound()
    return this.db.prepare(`INSERT INTO feedback (id, answer_id, reason, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (answer_id) DO UPDATE SET reason = excluded.reason, updated_at = excluded.updated_at RETURNING id AS feedbackId`)
      .get(randomUUID(), answerId, reason, new Date().toISOString()) as { feedbackId: string }
  }

  private ensureIdle(conversationId: string): void {
    if (this.db.prepare(`SELECT 1 FROM runs WHERE conversation_id = ? AND status = 'running'`).get(conversationId)) {
      throw new RequestError(409, 'RUN_ACTIVE', '这段对话还有一条回复正在生成。')
    }
  }

  private insertRun(conversationId: string, messageId: string, retryOf: string | null = null): Submission {
    const runId = randomUUID()
    this.db.prepare(`INSERT INTO runs (id, conversation_id, message_id, retry_of, status)
      VALUES (?, ?, ?, ?, 'running')`).run(runId, conversationId, messageId, retryOf)
    return { messageId, runId }
  }

  private run(id: string): Run {
    const row = this.db.prepare(`${runWithModel} WHERE runs.id = ?`).get(id) as Row | undefined
    if (!row) throw notFound()
    return toRun(row)
  }

  private latestRun(messageId: string): Run {
    return toRun(this.db.prepare(`${runWithModel} WHERE runs.message_id = ? ORDER BY runs.rowid DESC LIMIT 1`).get(messageId) as Row)
  }

  private transaction<T>(work: () => T): T {
    return writeTransaction(this.db, work)
  }
}
