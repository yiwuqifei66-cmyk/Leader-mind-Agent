import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { kickoffTask, reportTask } from '../agent/memory-preferences.js'
import { RequestError, type MemoryContextItem, type MemoryKind, type PersonalMemoryContext } from '../contracts.js'
import { parseMarkdown } from '../knowledge.js'
import { documentLimit } from '../personal-knowledge.js'
import { notFound } from '../workbench-store.js'
import { validateSchemaName } from './migration.js'
import { rebuildSearchIndexes } from './search.js'

export type Source = {
  kind: 'manual' | 'paste' | 'message'
  quote: string
  conversationId?: string
  messageId?: string
  jobId?: string
  sourceId?: string
}
export type Item = MemoryContextItem & {
  item_key: string
  status: 'active' | 'pending' | 'suspended'
  version: string
  updated_at: string
  confirmed_at: string | null
  sources_json: string
}
type State = { enabled: string; auto_extract: string; version: string }
type Upload = {
  id: string
  name: string
  status: 'processing' | 'ready' | 'failed'
  updatedAt: string
  passageCount: string
  error: string | null
}

const uploadFields = 'id, name, status, updated_at AS "updatedAt", passage_count AS "passageCount", error'
const invalid = (message: string) => new RequestError(400, 'INVALID_INPUT', message)
const canonical = (text: string) => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, '')

export function itemKey({ text, scope, kind }: Omit<MemoryContextItem, 'id'>) {
  if (!text.trim() || text.length > 600 || !scope.trim() || scope.length > 120 ||
      (kind !== 'preference' && kind !== 'fact')) throw invalid('请检查记忆内容、范围和类型。')
  return createHash('sha256').update(JSON.stringify([kind, canonical(scope), canonical(text)])).digest('hex')
}

function scopeRank(scope: string, query: string) {
  if (['通用', '全局', '默认', 'general', 'global', '*'].includes(canonical(scope))) return 1
  if (canonical(query).includes(canonical(scope)) || (scope === '工作汇报' && reportTask.test(query))
      || (scope === '项目启动' && kickoffTask.test(query))) return 2
  return 0
}

function describeUpload(row: Upload) {
  const { id, name, status, updatedAt, error } = row
  return {
    id, name, status, updatedAt, title: name, passageCount: Number(row.passageCount),
    visibility: 'personal' as const, category: 'policy' as const, version: '1', ...(error ? { error } : {}),
  }
}

// Validate the quoted text against the current owner's non-temporary messages in one query.
export async function validSources(client: PoolClient, owner: string, items: Item[]) {
  const sources = new Map<string, Source[]>()
  const ids = new Set<string>()
  for (const item of items) {
    const entries: Source[] = JSON.parse(item.sources_json)
    sources.set(item.id, entries)
    for (const entry of entries) {
      if (entry.kind === 'message' && entry.messageId) ids.add(entry.messageId)
    }
  }
  const messages = new Map<string, { conversation_id: string; question: string }>()
  if (ids.size) {
    const { rows } = await client.query<{ id: string; conversation_id: string; question: string }>(
      `SELECT m.id, m.conversation_id, m.question FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.session_id = $1 AND c.temporary = 0 AND m.id = ANY($2::text[])`, [owner, [...ids]])
    for (const message of rows) messages.set(message.id, message)
  }
  for (const [id, entries] of sources) {
    sources.set(id, entries.filter(source => {
      if (!source.quote?.trim()) return false
      if (source.kind === 'manual' || source.kind === 'paste') return true
      const message = messages.get(source.messageId ?? '')
      return source.kind === 'message' && message && message.conversation_id === source.conversationId &&
        message.question.includes(source.quote)
    }))
  }
  return sources
}

function describe(item: Item, sources: Source[]) {
  const { id, text, kind, scope, version, status, updated_at, confirmed_at } = item
  return {
    id, text, kind, scope, version: Number(version), status: sources.length ? status : 'suspended' as const,
    updatedAt: updated_at, ...(confirmed_at ? { confirmedAt: confirmed_at } : {}), sources,
  }
}

export class PostgresPersonalStore {
  constructor(private readonly pool: Pool, private readonly schema: string) {
    validateSchemaName(schema)
  }

  private async withOwner<T>(owner: string, write: boolean, action: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!owner || owner.trim() !== owner) throw notFound()
    const client = await this.pool.connect()
    let discard = false
    try {
      await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query(`SET LOCAL search_path TO "${this.schema}"`)
      // Serialize manual edits for this owner before reading the old key or allocating a version.
      const session = await client.query(`SELECT id FROM sessions WHERE id = $1 ${write ? 'FOR UPDATE' : ''}`, [owner])
      if (!session.rowCount) throw notFound()
      const result = await action(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally {
      client.release(discard)
    }
  }

  private async state(client: PoolClient, owner: string) {
    const { rows } = await client.query<State>(
      'SELECT enabled, auto_extract, version FROM personal_memory_settings WHERE owner = $1', [owner])
    return {
      enabled: Number(rows[0]?.enabled) === 1,
      autoExtract: Number(rows[0]?.auto_extract) === 1,
      version: Number(rows[0]?.version ?? 0),
    }
  }

  settings(owner: string) {
    return this.withOwner(owner, false, async client => {
      const { enabled, autoExtract } = await this.state(client, owner)
      return { enabled, autoExtract }
    })
  }

  updateSettings(owner: string, values: { enabled?: boolean; autoExtract?: boolean }) {
    return this.withOwner(owner, true, async client => {
      const previous = await this.state(client, owner)
      const enabled = values.enabled ?? previous.enabled
      const autoExtract = values.autoExtract ?? previous.autoExtract
      await client.query(`INSERT INTO personal_memory_settings(owner, enabled, auto_extract) VALUES ($1, $2, $3)
        ON CONFLICT(owner) DO UPDATE SET enabled = excluded.enabled, auto_extract = excluded.auto_extract,
        epoch = personal_memory_settings.epoch + $4`,
        [owner, Number(enabled), Number(autoExtract), Number(previous.autoExtract && !autoExtract)])
      return { enabled, autoExtract }
    })
  }

  list(owner: string) {
    return this.withOwner(owner, false, async client => {
      const { version } = await this.state(client, owner)
      const { rows } = await client.query<Item>(`SELECT * FROM personal_memory_items
        WHERE owner = $1 AND status <> 'deleted' ORDER BY version DESC, id LIMIT 500`, [owner])
      const sources = await validSources(client, owner, rows)
      return { version, items: rows.map(row => describe(row, sources.get(row.id)!)) }
    })
  }

  private async mutate<T>(owner: string, action: (client: PoolClient, version: string) => Promise<T>) {
    return this.withOwner(owner, true, async client => {
      const { rows } = await client.query<{ version: string }>(`
        INSERT INTO personal_memory_settings(owner, version, epoch) VALUES ($1, 1, 1)
        ON CONFLICT(owner) DO UPDATE SET version = personal_memory_settings.version + 1,
          epoch = personal_memory_settings.epoch + 1 RETURNING version`, [owner])
      const version = rows[0]!.version
      const result = await action(client, version)
      const entries = await client.query(`SELECT id, scope FROM personal_memory_items
        WHERE owner = $1 AND status = 'active' ORDER BY version DESC, id LIMIT 500`, [owner])
      await client.query(`INSERT INTO personal_memory_index(owner, version, entries_json) VALUES ($1, $2, $3)
        ON CONFLICT(owner) DO UPDATE SET version = excluded.version, entries_json = excluded.entries_json`,
        [owner, version, JSON.stringify(entries.rows)])
      return result
    })
  }

  remember(owner: string, values: { text?: string; messageId?: string; kind: MemoryKind; scope: string }) {
    return this.mutate(owner, async (client, version) => {
      let text = values.text
      let source: Source
      if (values.messageId) {
        const { rows } = await client.query<{ question: string; conversation_id: string; temporary: string }>(
          `SELECT m.question, m.conversation_id, c.temporary FROM messages m JOIN conversations c ON c.id = m.conversation_id
           WHERE c.session_id = $1 AND m.id = $2 FOR SHARE`, [owner, values.messageId])
        const message = rows[0]
        if (!message) throw notFound()
        if (Number(message.temporary) || !message.question.trim()) throw invalid('无法使用临时对话或空消息作为记忆来源。')
        text ??= message.question.slice(0, 600).trim()
        source = { kind: 'message', messageId: values.messageId, conversationId: message.conversation_id, quote: message.question.slice(0, 500) }
      } else {
        source = { kind: 'manual', quote: text ?? '' }
      }
      if (!text) throw invalid('请填写要记住的内容。')
      const key = itemKey({ ...values, text })
      const existing = (await client.query<Item>(`SELECT * FROM personal_memory_items
        WHERE owner = $1 AND item_key = $2 AND status <> 'deleted' ORDER BY version DESC LIMIT 1 FOR UPDATE`, [owner, key])).rows[0]
      const sources = existing ? (await validSources(client, owner, [existing])).get(existing.id)! : []
      if (!sources.some(other => other.kind === source.kind && other.messageId === source.messageId &&
          other.quote === source.quote)) sources.push(source)
      const now = new Date().toISOString()
      const serialized = JSON.stringify(sources.slice(-20))
      const result = existing
        ? await client.query<Item>(`UPDATE personal_memory_items SET status = 'active', version = $3, updated_at = $4,
            confirmed_at = $4, sources_json = $5 WHERE owner = $1 AND id = $2 RETURNING *`,
            [owner, existing.id, version, now, serialized])
        : await client.query<Item>(`INSERT INTO personal_memory_items
            (id, owner, item_key, text, kind, scope, status, version, updated_at, confirmed_at, sources_json)
            VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8,$8,$9) RETURNING *`,
            [randomUUID(), owner, key, text, values.kind, values.scope, version, now, serialized])
      return describe(result.rows[0]!, sources.slice(-20))
    })
  }

  private async lockItem(client: PoolClient, owner: string, id: string) {
    const { rows } = await client.query<Item>(`SELECT * FROM personal_memory_items
      WHERE id = $1 AND owner = $2 AND status <> 'deleted' FOR UPDATE`, [id, owner])
    if (!rows[0]) throw notFound()
    return rows[0]
  }

  private async tombstone(client: PoolClient, owner: string, item: Item) {
    await client.query('INSERT INTO personal_memory_tombstones(owner, item_key) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [owner, item.item_key])
  }

  update(owner: string, id: string, values: { text?: string; kind?: MemoryKind; scope?: string; action?: 'confirm' }) {
    return this.mutate(owner, async (client, version) => {
      const item = await this.lockItem(client, owner, id)
      const text = values.text ?? item.text
      const kind = values.kind ?? item.kind
      const scope = values.scope ?? item.scope
      const key = itemKey({ kind, scope, text })
      if (key !== item.item_key) await this.tombstone(client, owner, item)
      const sources = (await validSources(client, owner, [item])).get(id)!
      if (text !== item.text) sources.push({ kind: 'manual', quote: text })
      const confirm = values.action === 'confirm'
      if (confirm && !sources.length) throw invalid('原始来源已失效，请重新填写要记住的内容。')
      const now = new Date().toISOString()
      const { rows } = await client.query<Item>(`UPDATE personal_memory_items SET text = $3, kind = $4, scope = $5,
        item_key = $6, status = $7, version = $8, updated_at = $9, confirmed_at = $10, sources_json = $11
        WHERE owner = $1 AND id = $2 RETURNING *`, [owner, id, text, kind, scope, key, confirm ? 'active' : item.status,
          version, now, confirm ? now : item.confirmed_at, JSON.stringify(sources.slice(-20))])
      return describe(rows[0]!, sources.slice(-20))
    })
  }

  remove(owner: string, id: string) {
    return this.mutate(owner, async (client, version) => {
      const item = await this.lockItem(client, owner, id)
      await this.tombstone(client, owner, item)
      await client.query(`UPDATE personal_memory_items SET status = 'deleted', text = '', sources_json = '[]',
        confirmed_at = NULL, updated_at = $3, version = $4 WHERE owner = $1 AND id = $2`,
        [owner, id, new Date().toISOString(), version])
      return { ok: true }
    })
  }

  context(owner: string, query: string): Promise<PersonalMemoryContext | undefined> {
    return this.withOwner(owner, false, async client => {
      const state = await this.state(client, owner)
      if (!state.enabled) return
      const { rows } = await client.query<Item>(`SELECT m.* FROM personal_memory_items m
        JOIN personal_memory_index i ON i.owner = m.owner AND i.version = $2
        CROSS JOIN LATERAL jsonb_array_elements(i.entries_json::jsonb) WITH ORDINALITY AS e(entry, position)
        WHERE m.owner = $1 AND m.status = 'active' AND m.id = e.entry->>'id'
        ORDER BY e.position LIMIT 500`, [owner, state.version])
      const sources = await validSources(client, owner, rows)
      const items = rows.map(item => ({ item, rank: scopeRank(item.scope, query) }))
        .filter(({ item, rank }) => rank && sources.get(item.id)?.length)
        .sort((a, b) => b.rank - a.rank).slice(0, 5)
        .map(({ item: { id, text, scope, kind } }) => ({ id, text, scope, kind }))
      return items.length ? { version: state.version, items } : undefined
    })
  }

  stillCurrent(owner: string, item: MemoryContextItem) {
    return this.withOwner(owner, false, async client => {
      if (!(await this.state(client, owner)).enabled) return false
      const { rows } = await client.query<Item>(`SELECT * FROM personal_memory_items
        WHERE owner = $1 AND id = $2 AND status = 'active' AND text = $3 AND kind = $4 AND scope = $5`,
        [owner, item.id, item.text, item.kind, item.scope])
      return Boolean((await validSources(client, owner, rows)).get(item.id)?.length)
    })
  }

  jobs(owner: string) {
    return this.withOwner(owner, false, async client => {
      const { rows } = await client.query(`SELECT j.id, j.status, j.created_at AS "createdAt",
          j.conversation_id AS "conversationId", j.error, e.summary
        FROM personal_memory_jobs j LEFT JOIN personal_memory_extractions e ON e.job_id = j.id
        WHERE j.owner = $1 ORDER BY j.created_at DESC, j.id LIMIT 100`, [owner])
      return rows.map(row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)))
    })
  }

  listUploads(owner: string) {
    return this.withOwner(owner, false, async client => {
      const { rows } = await client.query<Upload>(`SELECT ${uploadFields} FROM personal_knowledge_uploads
        WHERE owner = $1 ORDER BY updated_at DESC, id`, [owner])
      return rows.map(describeUpload)
    })
  }

  personalUpload(owner: string, id: string) {
    return this.withOwner(owner, false, async client => {
      const { rows } = await client.query<{ name: string; bytes: Buffer }>(
        `SELECT name, bytes FROM personal_knowledge_uploads WHERE id = $1 AND owner = $2 AND status = 'ready'`,
        [id, owner])
      if (!rows[0]) throw notFound()
      return rows[0]
    })
  }

  upload(owner: string, name: string, bytes: Buffer) {
    return this.withOwner(owner, true, async client => {
      if (typeof name !== 'string' || name.length > 160 || /[\\/\x00-\x1f\x7f]/u.test(name) ||
          !/\.(md|markdown|txt)$/iu.test(name.trim()) || !Buffer.isBuffer(bytes) ||
          !bytes.length || bytes.length > documentLimit) throw invalid('请选择 256 KiB 以内的 Markdown 或 TXT 文件。')
      const fingerprint = createHash('sha256').update(bytes).digest('hex')
      const existing = await client.query<Upload>(`SELECT ${uploadFields} FROM personal_knowledge_uploads
        WHERE owner = $1 AND name = $2 AND fingerprint = $3`, [owner, name.trim(), fingerprint])
      if (existing.rows[0]) return describeUpload(existing.rows[0])
      const id = `personal-${randomUUID()}`
      const passages = await this.indexUpload(client, owner, id, name, bytes)
      const { rows } = await client.query<Upload>(`INSERT INTO personal_knowledge_uploads
        (id, owner, name, bytes, fingerprint, status, updated_at, error, passage_count)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${uploadFields}`,
        [id, owner, name.trim(), bytes, fingerprint, passages.length ? 'ready' : 'failed', new Date().toISOString(),
          passages.length ? null : '无法导入此文件。请确认它是 UTF-8 编码且含可读取的正文。', passages.length])
      return describeUpload(rows[0]!)
    })
  }

  private async indexUpload(client: PoolClient, owner: string, id: string, name: string, bytes: Buffer) {
    let text = ''
    let passages: ReturnType<typeof parseMarkdown>['passages'] = []
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/gu, '\n')
      // Supply our own metadata so an uploaded header cannot change ownership or approval.
      if (!text.includes('\0')) passages = parseMarkdown(
        `---\nid: ${id}\nversion: 1\ntitle: ${name.trim()}\nsource: 个人上传\nstatus: sample\n---\n${text}`).passages
    } catch {
      // Keep rejected bytes under the same owner's failed upload, outside the knowledge index.
    }
    if (passages.length) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [this.schema])
      await client.query(`INSERT INTO knowledge_documents
        (document_id, version, title, source, status, markdown, owner_session, active, withdrawn, category)
        VALUES ($1,'1',$2,'个人上传','sample',$3,$4,1,0,'policy')`, [id, name.trim(), text, owner])
      for (const p of passages) {
        await client.query(`INSERT INTO knowledge_passages (document_id,version,passage_id,section,text)
          VALUES ($1,'1',$2,$3,$4)`, [id, p.passageId, p.section, p.text])
      }
      await rebuildSearchIndexes(client)
    }
    return passages
  }

  retryUpload(owner: string, id: string) {
    return this.withOwner(owner, true, async client => {
      const { rows } = await client.query<Upload & { bytes: Buffer }>(
        `SELECT ${uploadFields}, bytes FROM personal_knowledge_uploads WHERE owner=$1 AND id=$2 FOR UPDATE`,
        [owner, id])
      const upload = rows[0]
      if (!upload) throw notFound()
      if (upload.status === 'ready') return describeUpload(upload)
      const passages = await this.indexUpload(client, owner, id, upload.name, upload.bytes)
      const updated = await client.query<Upload>(`UPDATE personal_knowledge_uploads
        SET status=$3, updated_at=$4, error=$5, passage_count=$6 WHERE owner=$1 AND id=$2 RETURNING ${uploadFields}`,
      [owner, id, passages.length ? 'ready' : 'failed', new Date().toISOString(),
        passages.length ? null : '无法导入此文件。请确认它是 UTF-8 编码且含可读取的正文。', passages.length])
      return describeUpload(updated.rows[0]!)
    })
  }

  removeUpload(owner: string, id: string) {
    return this.withOwner(owner, true, async client => {
      const deleted = await client.query('DELETE FROM personal_knowledge_uploads WHERE id = $1 AND owner = $2', [id, owner])
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [this.schema])
      if (!deleted.rowCount) {
        const script = await client.query(`UPDATE knowledge_documents SET active=0, withdrawn=1
          WHERE document_id=$1 AND owner_session=$2 AND active=1 AND category='leader_script'`, [id, owner])
        if (!script.rowCount) throw notFound()
        await client.query('DELETE FROM knowledge_file_history WHERE document_id=$1 AND owner_session=$2', [id, owner])
        await client.query('DELETE FROM knowledge_files WHERE document_id=$1 AND owner_session=$2', [id, owner])
        await rebuildSearchIndexes(client)
        return { ok: true }
      }
      await client.query('DELETE FROM knowledge_file_history WHERE document_id=$1 AND owner_session=$2', [id, owner])
      await client.query('DELETE FROM knowledge_files WHERE document_id=$1 AND owner_session=$2', [id, owner])
      await client.query(`DELETE FROM knowledge_passages p USING knowledge_documents d
        WHERE p.document_id = d.document_id AND p.version = d.version AND d.document_id = $1 AND d.owner_session = $2`,
        [id, owner])
      await client.query('DELETE FROM knowledge_documents WHERE document_id = $1 AND owner_session = $2', [id, owner])
      return { ok: true }
    })
  }
}
