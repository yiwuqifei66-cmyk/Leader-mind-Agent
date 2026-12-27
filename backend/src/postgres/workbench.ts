import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { RequestError, type AttachmentInfo, type AttachmentMediaType } from '../contracts.js';
import type { ConversationSummary, FeedbackItem, PassageKey, Run, RunTraceStep } from '../contracts.js';

import { profile } from './profile.js';

const SCHEMA_PATTERN = profile.pattern;

export type WorkbenchErrorCode =
  | 'INVALID_SCHEMA'
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'EXPIRED';

export class WorkbenchError extends Error {
  public readonly code: WorkbenchErrorCode;

  public constructor(code: WorkbenchErrorCode, message: string) {
    super(message);
    this.name = 'WorkbenchError';
    this.code = code;
  }
}

export type RunStatus = 'running' | 'completed' | 'failed';

export interface ConversationRecord {
  rowid: number;
  id: string;
  ownerId: string;
  title: string;
  updatedAt: string;
  temporary: boolean;
}

export interface AttachmentInput {
  name: string;
  mediaType: string;
  bytes: Buffer;
  expiresAt: number | null;
}

export interface SubmitResult {
  conversationId: string;
  messageId: string;
  runId: string;
  attachmentId: string | null;
  status: RunStatus;
  sequence: number;
  deduplicated: boolean;
}

export interface AppendResult {
  runId: string;
  conversationId: string;
  status: RunStatus;
  sequence: number;
  text: string;
}

export interface CompleteResult {
  runId: string;
  conversationId: string;
  status: RunStatus;
  sequence: number;
  text: string;
  answerId: string;
  answer: unknown;
}

export interface HistoryAttachmentSummary {
  id: string;
  name: string;
  mediaType: string;
  expiresAt: number | null;
}

export interface HistoryRunRecord {
  trace?: RunTraceStep[];
  thinking?: string;
  thinkingSequence?: number;
  modelId?: string;
  rowid: number;
  id: string;
  status: RunStatus;
  sequence: number;
  text: string;
  answerId: string | null;
  answer: unknown;
}

export interface HistoryItem {
  webSearch?: boolean;
  messageRowid: number;
  messageId: string;
  requestId: string;
  question: string;
  attachmentSize: number | null;
  attachment: HistoryAttachmentSummary | null;
  latestRun: HistoryRunRecord | null;
}

export interface ConversationHistory {
  conversation: ConversationRecord;
  items: HistoryItem[];
}

export interface DownloadedAttachment {
  id: string;
  conversationId: string;
  name: string;
  mediaType: string;
  bytes: Buffer;
  expiresAt: number | null;
}

interface ConversationRow {
  rowid: string | number;
  id: string;
  session_id: string;
  title: string;
  updated_at: string;
  temporary: string | number;
}

interface ExistingSubmissionRow {
  web_search: string | null;
  model_id: string | null;
  message_id: string;
  question: string;
  attachment_id: string | null;
  attachment_name: string | null;
  attachment_media_type: string | null;
  attachment_bytes: Buffer | null;
  attachment_expires_at: string | number | null;
  run_id: string;
  run_status: string;
  run_sequence: string | number;
}

interface RunLockRow {
  id: string;
  conversation_id: string;
  status: string;
  sequence: string | number;
  text: string;
}

interface CompletedRunRow {
  id: string;
  conversation_id: string;
  status: string;
  sequence: string | number;
  text: string;
  answer_id: string;
  answer: string | null;
}

interface ProgressRow {
  thinking: string | null;
  trace: string | null;
}

function progressFields(row: ProgressRow) {
  return {
    ...(row.trace ? { trace: JSON.parse(row.trace) as RunTraceStep[] } : {}),
    ...(row.thinking ? { thinking: row.thinking, thinkingSequence: row.thinking.length } : {}),
  };
}

interface HistoryRow extends ProgressRow {
  web_search: string | null;
  model_id: string | null;
  attachment_size: number | null;
  message_rowid: string | number;
  message_id: string;
  request_id: string;
  question: string;
  attachment_id: string | null;
  attachment_name: string | null;
  attachment_media_type: string | null;
  attachment_expires_at: string | number | null;
  run_rowid: string | number | null;
  run_id: string | null;
  run_status: string | null;
  run_sequence: string | number | null;
  run_text: string | null;
  run_answer_id: string | null;
  run_answer: string | null;
}

interface AttachmentRow {
  id: string;
  conversation_id: string;
  name: string;
  media_type: string;
  bytes: Buffer;
  expires_at: string | number | null;
}

function assertNonEmptyString(value: string, fieldName: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new WorkbenchError('INVALID_ARGUMENT', `${fieldName} must be a non-empty string`);
  }
}

function assertNonNegativeInteger(value: number, fieldName: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new WorkbenchError('INVALID_ARGUMENT', `${fieldName} must be a non-negative safe integer`);
  }
}

function parseAnswer(raw: string | null): unknown {
  if (raw === null) {
    return null;
  }
  return JSON.parse(raw) as unknown;
}

function parseRunStatus(status: string): RunStatus {
  if (status === 'running' || status === 'completed' || status === 'failed') {
    return status;
  }
  throw new WorkbenchError('CONFLICT', `Unexpected run status: ${status}`);
}

function matchesExistingSubmission(
  existingRow: ExistingSubmissionRow,
  question: string,
  optionalAttachment?: AttachmentInput | string,
): boolean {
  if (existingRow.question !== question) {
    return false;
  }

  if (typeof optionalAttachment === 'string') return existingRow.attachment_id === optionalAttachment;
  if (optionalAttachment === undefined) {
    return existingRow.attachment_id === null;
  }

  if (
    existingRow.attachment_id === null ||
    existingRow.attachment_name === null ||
    existingRow.attachment_media_type === null ||
    existingRow.attachment_bytes === null
  ) {
    return false;
  }

  const existingExpiresAt =
    existingRow.attachment_expires_at === null
      ? null
      : Number(existingRow.attachment_expires_at);

  return (
    existingRow.attachment_name === optionalAttachment.name &&
    existingRow.attachment_media_type === optionalAttachment.mediaType &&
    existingExpiresAt === optionalAttachment.expiresAt &&
    Buffer.compare(Buffer.from(existingRow.attachment_bytes), optionalAttachment.bytes) === 0
  );
}

function isPgErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function mapConversationRow(row: ConversationRow): ConversationRecord {
  return {
    rowid: Number(row.rowid),
    id: row.id,
    ownerId: row.session_id,
    title: row.title,
    updatedAt: row.updated_at,
    temporary: Number(row.temporary) !== 0,
  };
}

export class PostgresWorkbench {
  private readonly pool: Pool;
  private readonly schema: string;

  public constructor(pool: Pool, schema: string) {
    if (!SCHEMA_PATTERN.test(schema)) {
      throw new WorkbenchError(
        'INVALID_SCHEMA',
        `Schema must match ${SCHEMA_PATTERN.source}: received "${schema}"`,
      );
    }
    this.pool = pool;
    this.schema = schema;
  }

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let began = false;
    let discard = false;
    try {
      await client.query('BEGIN');
      began = true;
      await client.query(`SET LOCAL search_path TO "${this.schema}"`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (began) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async listConversations(ownerId: string): Promise<ConversationSummary[]> {
    return this.withTransaction(async client => {
      const result = await client.query<ConversationSummary & { temporary: boolean }>(
        `SELECT c.id, c.title, c.updated_at AS "updatedAt", c.temporary <> 0 AS temporary
           FROM conversations c WHERE c.session_id = $1
           AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
           ORDER BY c.updated_at DESC, c.rowid DESC`, [ownerId],
      );
      return result.rows.map(({ temporary, ...item }) => temporary ? { ...item, temporary } : item);
    });
  }

  private readFeedback(ownerId: string | null): Promise<FeedbackItem[]> {
    return this.withTransaction(async client => {
      const result = await client.query<{ item: FeedbackItem }>(
        `SELECT json_strip_nulls(json_build_object(
          'id', id, 'category', category, 'content', reason, 'authorUsername', author_username,
          'createdAt', created_at, 'updatedAt', updated_at, 'authorAccountId', author_account_id,
          'conversationId', conversation_id, 'messageId', message_id, 'answerId', answer_id,
          'sourceDeleted', CASE WHEN conversation_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM conversations c WHERE c.id = feedback.conversation_id AND c.session_id = feedback.session_id
          ) THEN TRUE END
        )) AS item FROM feedback WHERE ($1::text IS NULL OR session_id = $1)
        ORDER BY created_at DESC, rowid DESC`, [ownerId],
      );
      return result.rows.map(({ item }) => item);
    });
  }

  async listFeedback(ownerId: string) {
    assertNonEmptyString(ownerId, 'ownerId');
    return this.readFeedback(ownerId);
  }

  // Only the local administrator export command calls this method.
  listAllFeedback() {
    return this.readFeedback(null);
  }

  async ensureConversation(ownerId: string, id: string, temporary?: boolean) {
    await this.withTransaction(async client => {
      await client.query(
        `INSERT INTO conversations (id, session_id, title, updated_at, temporary)
           VALUES ($1, $2, '新对话', $3, $4) ON CONFLICT (id) DO NOTHING`,
        [id, ownerId, new Date().toISOString(), Number(temporary === true)],
      );
      const result = await client.query<{ temporary: boolean }>(
        'SELECT temporary <> 0 AS temporary FROM conversations WHERE id = $1 AND session_id = $2',
        [id, ownerId],
      );
      if (!result.rows[0]) throw new WorkbenchError('NOT_FOUND', 'Conversation not found');
      if (temporary !== undefined && result.rows[0].temporary !== temporary) {
        throw new WorkbenchError('CONFLICT', 'Cannot change conversation mode');
      }
    });
  }

  public async createConversation(ownerId: string, title: string): Promise<ConversationRecord> {
    assertNonEmptyString(ownerId, 'ownerId');
    if (typeof title !== 'string') {
      throw new WorkbenchError('INVALID_ARGUMENT', 'title must be a string');
    }

    return this.withTransaction(async (client) => {
      await client.query(
        'INSERT INTO sessions (id) VALUES ($1) ON CONFLICT (id) DO NOTHING',
        [ownerId],
      );

      const conversationId = randomUUID();
      const updatedAt = new Date().toISOString();

      const inserted = await client.query<ConversationRow>(
        `INSERT INTO conversations (id, session_id, title, updated_at, temporary)
         VALUES ($1, $2, $3, $4, 0)
         RETURNING rowid, id, session_id, title, updated_at, temporary`,
        [conversationId, ownerId, title, updatedAt],
      );

      const row = inserted.rows[0];
      if (!row) {
        throw new WorkbenchError('CONFLICT', 'Failed to create conversation');
      }

      return mapConversationRow(row);
    });
  }

  async saveAttachment(
    ownerId: string, conversationId: string, name: string, mediaType: AttachmentMediaType, bytes: Buffer,
  ): Promise<AttachmentInfo> {
    return this.withTransaction(async client => {
      // Serialize all uploads by this owner, including uploads to separate conversations.
      const owner = await client.query(
        `SELECT s.id FROM sessions s JOIN conversations c ON c.session_id = s.id
         WHERE s.id = $1 AND c.id = $2 FOR NO KEY UPDATE OF s FOR KEY SHARE OF c`,
        [ownerId, conversationId],
      );
      if (!owner.rowCount) throw new WorkbenchError('NOT_FOUND', 'Conversation not found');
      const now = Date.now();
      await client.query(
        `DELETE FROM attachments a USING conversations c
         WHERE a.conversation_id = c.id AND c.session_id = $1 AND a.expires_at <= $2
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.attachment_id = a.id)`, [ownerId, now],
      );
      const usage = await client.query<{ count: string; size: string }>(
        `SELECT count(*) FILTER (WHERE c.id = $2) AS count, COALESCE(sum(length(a.bytes)), 0) AS size
         FROM attachments a JOIN conversations c ON a.conversation_id = c.id
         WHERE c.session_id = $1`, [ownerId, conversationId],
      );
      const { count, size } = usage.rows[0]!;
      if (Number(count) >= 30) {
        throw new RequestError(400, 'ATTACHMENT_QUOTA_EXCEEDED', '每段对话最多可上传 30 个附件。请在新对话中上传。');
      }
      if (Number(size) + bytes.byteLength > 100 * 1024 * 1024) {
        throw new RequestError(400, 'ATTACHMENT_QUOTA_EXCEEDED', '附件总容量已达上限。请改用更小的文件，或等未提交的附件过期后再上传。');
      }
      const attachmentId = randomUUID();
      await client.query(
        `INSERT INTO attachments (id, conversation_id, name, media_type, bytes, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [attachmentId, conversationId, name, mediaType, bytes, now + 24 * 60 * 60 * 1000],
      );
      return { attachmentId, name, mediaType, size: bytes.byteLength };
    });
  }

  public async submit(
    ownerId: string,
    conversationId: string,
    requestId: string,
    question: string,
    optionalAttachment?: AttachmentInput | string,
    modelId?: string,
    webSearch = false,
    supportsImage = true,
  ): Promise<SubmitResult> {
    assertNonEmptyString(ownerId, 'ownerId');
    assertNonEmptyString(conversationId, 'conversationId');
    assertNonEmptyString(requestId, 'requestId');
    if (typeof question !== 'string') {
      throw new WorkbenchError('INVALID_ARGUMENT', 'question must be a string');
    }
    if (optionalAttachment !== undefined && typeof optionalAttachment !== 'string') {
      assertNonEmptyString(optionalAttachment.name, 'optionalAttachment.name');
      assertNonEmptyString(optionalAttachment.mediaType, 'optionalAttachment.mediaType');
      if (!Buffer.isBuffer(optionalAttachment.bytes)) {
        throw new WorkbenchError('INVALID_ARGUMENT', 'optionalAttachment.bytes must be a Buffer');
      }
      if (
        optionalAttachment.expiresAt !== null &&
        !Number.isSafeInteger(optionalAttachment.expiresAt)
      ) {
        throw new WorkbenchError(
          'INVALID_ARGUMENT',
          'optionalAttachment.expiresAt must be a safe integer or null',
        );
      }
    }

    return this.withTransaction(async (client) => {
      const lockedConversation = await client.query<{ id: string }>(
        `SELECT id
         FROM conversations
         WHERE id = $1 AND session_id = $2
         FOR UPDATE`,
        [conversationId, ownerId],
      );

      if (lockedConversation.rows.length === 0) {
        throw new WorkbenchError('NOT_FOUND', 'Conversation not found');
      }

      const existing = await client.query<ExistingSubmissionRow>(
        `SELECT m.id AS message_id,
                m.question,
                to_jsonb(m)->>'web_search' AS web_search,
                to_jsonb(m)->>'model_id' AS model_id,
                m.attachment_id,
                a.name AS attachment_name,
                a.media_type AS attachment_media_type,
                a.bytes AS attachment_bytes,
                a.expires_at AS attachment_expires_at,
                r.id AS run_id,
                r.status AS run_status,
                r.sequence AS run_sequence
         FROM messages m
         LEFT JOIN attachments a
           ON a.id = m.attachment_id
          AND a.conversation_id = m.conversation_id
         JOIN runs r
           ON r.message_id = m.id
          AND r.conversation_id = m.conversation_id
         WHERE m.conversation_id = $1 AND m.request_id = $2
         ORDER BY r.rowid DESC
         LIMIT 1`,
        [conversationId, requestId],
      );

      const existingRow = existing.rows[0];
      if (existingRow) {
        if (!matchesExistingSubmission(existingRow, question, optionalAttachment) ||
            Boolean(Number(existingRow.web_search)) !== webSearch ||
            (modelId !== undefined && (existingRow.model_id ?? 'local-rules') !== modelId)) {
          throw new WorkbenchError(
            'CONFLICT',
            'Request ID already exists with a different question or attachment',
          );
        }
        return {
          conversationId,
          messageId: existingRow.message_id,
          runId: existingRow.run_id,
          attachmentId: existingRow.attachment_id,
          status: parseRunStatus(existingRow.run_status),
          sequence: Number(existingRow.run_sequence),
          deduplicated: true,
        };
      }

      const activeRun = await client.query<{ id: string }>(
        `SELECT id
         FROM runs
         WHERE conversation_id = $1 AND status = 'running'
         LIMIT 1`,
        [conversationId],
      );

      if (activeRun.rows.length > 0) {
        throw new WorkbenchError('CONFLICT', 'Conversation already has a running run');
      }

      let attachmentId: string | null = null;
      let attachmentName: string | undefined;
      if (typeof optionalAttachment === 'string') {
        const bound = await client.query<{ name: string; media_type: string }>(
          `UPDATE attachments SET expires_at = NULL
           WHERE id = $1 AND conversation_id = $2 AND (expires_at IS NULL OR expires_at > $3)
           RETURNING name, media_type`,
          [optionalAttachment, conversationId, Date.now()],
        );
        if (!bound.rowCount) throw new WorkbenchError('NOT_FOUND', 'Attachment not found');
        if (!supportsImage && bound.rows[0]!.media_type.startsWith('image/')) {
          throw new RequestError(409, 'MODEL_IMAGE_UNSUPPORTED', '当前模型不能识别图片，请选择支持图片的模型后发送。');
        }
        attachmentName = bound.rows[0]!.name;
        attachmentId = optionalAttachment;
      } else if (optionalAttachment !== undefined) {
        attachmentName = optionalAttachment.name;
        attachmentId = randomUUID();
        await client.query(
          `INSERT INTO attachments (id, conversation_id, name, media_type, bytes, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            attachmentId,
            conversationId,
            optionalAttachment.name,
            optionalAttachment.mediaType,
            optionalAttachment.bytes,
            optionalAttachment.expiresAt,
          ],
        );
      }

      const messageId = randomUUID();
      const fields = await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'model_id'
        ) AS exists`
      );
      if (fields.rows[0]?.exists) {
        await client.query(
          `INSERT INTO messages (id, conversation_id, request_id, question, attachment_id, model_id)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [messageId, conversationId, requestId, question, attachmentId, modelId ?? null],
        );
      } else {
        if (modelId && modelId !== 'local-rules') {
          throw new RequestError(409, 'MODEL_UNAVAILABLE', '旧版消息表不支持指定模型。');
        }
        await client.query(
          `INSERT INTO messages (id, conversation_id, request_id, question, attachment_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [messageId, conversationId, requestId, question, attachmentId],
        );
      }

      if (webSearch) {
        await client.query('UPDATE messages SET web_search=1 WHERE id=$1', [messageId]);
      }
      const runId = randomUUID();
      await client.query(
        `INSERT INTO runs (id, conversation_id, message_id, status, sequence, text, answer_id, answer)
         VALUES ($1, $2, $3, 'running', 0, '', NULL, NULL)`,
        [runId, conversationId, messageId],
      );

      const title = Array.from((question || attachmentName || '新对话').replace(/\s+/gu, ' ')).slice(0, 60).join('');
      await client.query(
        `UPDATE conversations SET updated_at=$1, title=CASE WHEN title='新对话' AND NOT EXISTS
           (SELECT 1 FROM messages WHERE conversation_id=$2 AND id<>$3) THEN $4 ELSE title END WHERE id=$2`,
        [new Date().toISOString(), conversationId, messageId, title],
      );

      return {
        conversationId,
        messageId,
        runId,
        attachmentId,
        status: 'running',
        sequence: 0,
        deduplicated: false,
      };
    });
  }

  async failPendingRun(ownerId: string, runId: string, sequence: number, code = 'LOCAL_RUN_FAILED') {
    return this.withTransaction(async client => {
      const defaultMessages: Record<string, string> = {
        WIKI_CHANGED: '请核对适用制度和原文版本。',
        AGENT_TIMEOUT: '回复超时，请重试。',
        MODEL_QUOTA_EXCEEDED: '模型服务余额不足或配额已用尽，请联系管理员充值或切换其他模型后再试。',
        MODEL_AUTH_FAILED: '模型服务鉴权失败，请联系管理员检查 API Key 或权限配置。',
        MODEL_RATE_LIMITED: '模型服务当前请求过于频繁，请稍后重试。',
        MODEL_UPSTREAM_ERROR: '模型服务暂时异常，请稍后重试或切换模型。',
        MODEL_CONNECTION_FAILED: '无法连接模型服务，请检查网络或稍后重试。',
        INVALID_AGENT_RESULT: '回复格式暂时无法校验，请重试。',
      };
      const error = { code, message: Object.hasOwn(defaultMessages, code) ? defaultMessages[code] : '本地回复未完成，请核实资料后重试。' };
      await client.query(
        `UPDATE runs r SET status = 'failed', sequence = sequence + 1, error = $4
         FROM conversations c WHERE c.id = r.conversation_id AND c.session_id = $1
           AND r.id = $2 AND r.status = 'running' AND r.sequence = $3`,
        [ownerId, runId, sequence, JSON.stringify(error)],
      );
    });
  }

  async saveProgress(ownerId: string, runId: string, sequence: number, trace: RunTraceStep[], thinking: string) {
    return this.withTransaction(async client => {
      const result = await client.query(
        `UPDATE runs r SET trace=$4, thinking=$5 FROM conversations c
         WHERE c.id=r.conversation_id AND c.session_id=$1 AND r.id=$2
           AND r.sequence=$3 AND r.status='running'`,
        [ownerId, runId, sequence, JSON.stringify(trace), thinking],
      );
      if (result.rowCount !== 1) throw new WorkbenchError('CONFLICT', 'Run no longer active');
    });
  }

  async ownedRun(ownerId: string, runId: string, onRetry?: (id: string) => void): Promise<Run> {
    return this.withTransaction(async client => {
      const { rows } = await client.query<ProgressRow & {
        id: string; conversation_id: string; message_id: string; status: string;
        retry_of: string | null; sequence: string; text: string; answer: string | null; error: string | null; model_id: string | null;
      }>(
        `SELECT r.id, r.retry_of, r.conversation_id, r.message_id, r.status, r.sequence, r.text, r.answer, r.error,
                to_jsonb(r)->>'thinking' AS thinking, to_jsonb(r)->>'trace' AS trace, to_jsonb(m)->>'model_id' AS model_id
         FROM runs r JOIN conversations c ON r.conversation_id = c.id JOIN messages m ON m.id = r.message_id
         WHERE c.session_id = $1 AND r.id = $2`, [ownerId, runId],
      );
      const row = rows[0];
      if (!row) throw new WorkbenchError('NOT_FOUND', 'Run not found');
      if (row.retry_of) onRetry?.(row.retry_of);
      return {
        id: row.id, conversationId: row.conversation_id, messageId: row.message_id,
        status: parseRunStatus(row.status), sequence: Number(row.sequence), text: row.text,
        ...progressFields(row),
        ...(row.model_id ? { modelId: row.model_id } : {}),
        ...(row.status === 'completed' && row.answer ? { answer: JSON.parse(row.answer) } : {}),
        ...(row.status === 'failed' && row.error ? { error: JSON.parse(row.error) } : {}),
      };
    });
  }

  async latestPublishedRun(ownerId: string, key: PassageKey): Promise<string> {
    return this.withTransaction(async client => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT r.id FROM runs r JOIN conversations c ON c.id = r.conversation_id
         JOIN run_references ref ON ref.run_id = r.id
         WHERE c.session_id = $1 AND r.status = 'completed' AND ref.published = 1
           AND ref.document_id = $2 AND ref.version = $3 AND ref.passage_id = $4
         ORDER BY r.rowid DESC LIMIT 1`, [ownerId, key.documentId, key.version, key.passageId],
      );
      if (!rows[0]) throw new WorkbenchError('NOT_FOUND', 'Reference not found');
      return rows[0].id;
    });
  }

  public async append(
    ownerId: string,
    runId: string,
    expectedSequence: number,
    chunk: string,
  ): Promise<AppendResult> {
    assertNonEmptyString(ownerId, 'ownerId');
    assertNonEmptyString(runId, 'runId');
    assertNonNegativeInteger(expectedSequence, 'expectedSequence');
    if (typeof chunk !== 'string') {
      throw new WorkbenchError('INVALID_ARGUMENT', 'chunk must be a string');
    }

    return this.withTransaction(async (client) => {
      const lockedRun = await client.query<RunLockRow>(
        `SELECT r.id, r.conversation_id, r.status, r.sequence, r.text
         FROM runs r
         JOIN conversations c ON c.id = r.conversation_id
         WHERE r.id = $1 AND c.session_id = $2
         FOR UPDATE OF r`,
        [runId, ownerId],
      );

      const run = lockedRun.rows[0];
      if (!run) {
        throw new WorkbenchError('NOT_FOUND', 'Run not found');
      }

      if (run.status !== 'running') {
        throw new WorkbenchError('CONFLICT', `Run is not running (status=${run.status})`);
      }

      const currentSequence = Number(run.sequence);
      if (currentSequence !== expectedSequence) {
        throw new WorkbenchError(
          'CONFLICT',
          `Sequence mismatch: expected ${expectedSequence}, actual ${currentSequence}`,
        );
      }

      const updated = await client.query<RunLockRow>(
        `UPDATE runs
         SET text = text || $1,
             sequence = sequence + 1
         WHERE id = $2
         RETURNING id, conversation_id, status, sequence, text`,
        [chunk, runId],
      );

      const updatedRun = updated.rows[0];
      if (!updatedRun) {
        throw new WorkbenchError('NOT_FOUND', 'Run not found');
      }

      await client.query(
        'UPDATE conversations SET updated_at = $1 WHERE id = $2',
        [new Date().toISOString(), updatedRun.conversation_id],
      );

      return {
        runId: updatedRun.id,
        conversationId: updatedRun.conversation_id,
        status: updatedRun.status as RunStatus,
        sequence: Number(updatedRun.sequence),
        text: updatedRun.text,
      };
    });
  }

  public async complete(
    ownerId: string,
    runId: string,
    expectedSequence: number,
    answerId: string,
    answer: unknown,
  ): Promise<CompleteResult> {
    assertNonEmptyString(ownerId, 'ownerId');
    assertNonEmptyString(runId, 'runId');
    assertNonNegativeInteger(expectedSequence, 'expectedSequence');
    assertNonEmptyString(answerId, 'answerId');

    return this.withTransaction(async (client) => {
      const lockedRun = await client.query<RunLockRow>(
        `SELECT r.id, r.conversation_id, r.status, r.sequence, r.text
         FROM runs r
         JOIN conversations c ON c.id = r.conversation_id
         WHERE r.id = $1 AND c.session_id = $2
         FOR UPDATE OF r`,
        [runId, ownerId],
      );

      const run = lockedRun.rows[0];
      if (!run) {
        throw new WorkbenchError('NOT_FOUND', 'Run not found');
      }

      if (run.status !== 'running') {
        throw new WorkbenchError('CONFLICT', `Run is not running (status=${run.status})`);
      }

      const currentSequence = Number(run.sequence);
      if (currentSequence !== expectedSequence) {
        throw new WorkbenchError(
          'CONFLICT',
          `Sequence mismatch: expected ${expectedSequence}, actual ${currentSequence}`,
        );
      }

      const serializedAnswer = answer === undefined ? null : JSON.stringify(answer);

      let updatedRun: CompletedRunRow | undefined;
      try {
        const updated = await client.query<CompletedRunRow>(
          `UPDATE runs
           SET status = 'completed',
               sequence = sequence + 1,
               answer_id = $1,
               answer = $2
           WHERE id = $3
           RETURNING id, conversation_id, status, sequence, text, answer_id, answer`,
          [answerId, serializedAnswer, runId],
        );
        updatedRun = updated.rows[0];
      } catch (error) {
        if (isPgErrorWithCode(error, '23505')) {
          throw new WorkbenchError('CONFLICT', 'Answer ID already exists');
        }
        throw error;
      }

      if (!updatedRun) {
        throw new WorkbenchError('NOT_FOUND', 'Run not found');
      }

      await client.query(
        'UPDATE conversations SET updated_at = $1 WHERE id = $2',
        [new Date().toISOString(), updatedRun.conversation_id],
      );

      return {
        runId: updatedRun.id,
        conversationId: updatedRun.conversation_id,
        status: updatedRun.status as RunStatus,
        sequence: Number(updatedRun.sequence),
        text: updatedRun.text,
        answerId: updatedRun.answer_id,
        answer: parseAnswer(updatedRun.answer),
      };
    });
  }

  public async history(ownerId: string, conversationId: string): Promise<ConversationHistory> {
    assertNonEmptyString(ownerId, 'ownerId');
    assertNonEmptyString(conversationId, 'conversationId');

    return this.withTransaction(async (client) => {
      const conversationResult = await client.query<ConversationRow>(
        `SELECT rowid, id, session_id, title, updated_at, temporary
         FROM conversations
         WHERE id = $1 AND session_id = $2`,
        [conversationId, ownerId],
      );

      const conversationRow = conversationResult.rows[0];
      if (!conversationRow) {
        throw new WorkbenchError('NOT_FOUND', 'Conversation not found');
      }

      const rowsResult = await client.query<HistoryRow>(
        `SELECT m.rowid AS message_rowid,
                m.id AS message_id,
                m.request_id,
                m.question,
                to_jsonb(m)->>'web_search' AS web_search,
                to_jsonb(m)->>'model_id' AS model_id,
                m.attachment_id,
                a.name AS attachment_name,
                a.media_type AS attachment_media_type,
                a.expires_at AS attachment_expires_at,
                length(a.bytes) AS attachment_size,
                r.rowid AS run_rowid,
                r.id AS run_id,
                r.status AS run_status,
                r.sequence AS run_sequence,
                r.text AS run_text,
                r.thinking, r.trace,
                r.answer_id AS run_answer_id,
                r.answer AS run_answer
         FROM messages m
         LEFT JOIN attachments a
           ON a.id = m.attachment_id
          AND a.conversation_id = m.conversation_id
         LEFT JOIN LATERAL (
           SELECT rowid, id, status, sequence, text, answer_id, answer,
                  to_jsonb(runs)->>'thinking' AS thinking, to_jsonb(runs)->>'trace' AS trace
           FROM runs
           WHERE message_id = m.id
             AND conversation_id = m.conversation_id
           ORDER BY rowid DESC
           LIMIT 1
         ) r ON TRUE
         WHERE m.conversation_id = $1
         ORDER BY m.rowid ASC`,
        [conversationId],
      );

      const items: HistoryItem[] = rowsResult.rows.map((row) => ({
        messageRowid: Number(row.message_rowid),
        messageId: row.message_id,
        requestId: row.request_id,
        question: row.question,
        ...(Number(row.web_search) ? { webSearch: true } : {}),
        attachmentSize: row.attachment_size,
        attachment:
          row.attachment_id !== null &&
          row.attachment_name !== null &&
          row.attachment_media_type !== null
            ? {
                id: row.attachment_id,
                name: row.attachment_name,
                mediaType: row.attachment_media_type,
                expiresAt:
                  row.attachment_expires_at === null
                    ? null
                    : Number(row.attachment_expires_at),
              }
            : null,
        latestRun:
          row.run_id !== null &&
          row.run_rowid !== null &&
          row.run_status !== null &&
          row.run_sequence !== null &&
          row.run_text !== null
            ? {
                rowid: Number(row.run_rowid),
                ...progressFields(row),
                ...(row.model_id ? { modelId: row.model_id } : {}),
                id: row.run_id,
                status: parseRunStatus(row.run_status),
                sequence: Number(row.run_sequence),
                text: row.run_text,
                answerId: row.run_answer_id,
                answer: parseAnswer(row.run_answer),
              }
            : null,
      }));

      return {
        conversation: mapConversationRow(conversationRow),
        items,
      };
    });
  }

  public async download(ownerId: string, attachmentId: string, conversationId?: string): Promise<DownloadedAttachment> {
    assertNonEmptyString(ownerId, 'ownerId');
    assertNonEmptyString(attachmentId, 'attachmentId');

    return this.withTransaction(async (client) => {
      const result = await client.query<AttachmentRow>(
        `SELECT a.id, a.conversation_id, a.name, a.media_type, a.bytes, a.expires_at
         FROM attachments a
         JOIN conversations c ON c.id = a.conversation_id
         WHERE a.id = $1 AND c.session_id = $2 AND ($3::text IS NULL OR c.id = $3)`,
        [attachmentId, ownerId, conversationId ?? null],
      );

      const row = result.rows[0];
      if (!row) {
        throw new WorkbenchError('NOT_FOUND', 'Attachment not found');
      }

      const expiresAt = row.expires_at === null ? null : Number(row.expires_at);
      if (expiresAt !== null && expiresAt <= Date.now()) {
        throw new WorkbenchError('EXPIRED', 'Attachment has expired');
      }

      return {
        id: row.id,
        conversationId: row.conversation_id,
        name: row.name,
        mediaType: row.media_type,
        bytes: Buffer.from(row.bytes),
        expiresAt,
      };
    });
  }
}
