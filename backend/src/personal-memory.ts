import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { extractPersonalMemory } from './agent/memory-extraction.js'
import { canonicalPreference, classifyPreference, kickoffTask, preferenceScope, reportTask } from './agent/memory-preferences.js'
import { RequestError, type MemoryContextItem, type MemoryKind, type PersonalMemoryContext } from './contracts.js'
import { writeTransaction } from './database.js'
import { notFound } from './workbench-store.js'

type Source = { kind: 'message' | 'paste' | 'manual'; quote: string; conversationId?: string;
  messageId?: string; jobId?: string; sourceId?: string }
type Utterance = { id: string; text: string }
type Candidate = { text: string; kind: MemoryKind; scope: string; sourceId: string; quote: string;
  confidence: 'explicit' | 'inferred' }
type Extraction = { summary: string; candidates: Candidate[] }
export type MemoryExtractor = (input: { messages: Utterance[]; signal: AbortSignal }) => Promise<Extraction>
type Job = { id: string; owner: string; conversation_id: string | null; input_json: string; automatic: number;
  status: 'queued' | 'running' | 'completed' | 'failed'; created_at: string; error: string | null;
  epoch: number; attempts: number }
type Item = { id: string; text: string; kind: MemoryKind; scope: string; status: 'active' | 'pending' | 'suspended' | 'deleted';
  version: number; updated_at: string; confirmed_at: string | null; sources_json: string }

const invalid = (message: string) => new RequestError(400, 'INVALID_INPUT', message)
const canonical = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, '')
const itemKey = (kind: MemoryKind, scope: string, text: string) => createHash('sha256')
  .update(JSON.stringify([kind, canonical(scope), canonical(text)])).digest('hex')
const longTerm = /以后|今后|长期|一直|每次|默认|通常|习惯|偏好|从来|一律/u
const oneTime = /仅这次|这一次|本次|今天|临时|只在这次/u

function describeJob(job: Job) {
  return { id: job.id, status: job.status, createdAt: job.created_at,
    ...(job.conversation_id ? { conversationId: job.conversation_id } : {}),
    ...(job.error ? { error: job.error } : {}) }
}

function scopeRank(scope: string, query: string): number {
  if (['通用', '全局', '默认', 'general', 'global', '*'].includes(canonical(scope))) return 1
  return canonical(query).includes(canonical(scope)) || (scope === '工作汇报' && reportTask.test(query))
    || (scope === '项目启动' && kickoffTask.test(query)) ? 2 : 0
}

function describeItem(item: Item, sources: Source[]) {
  const { id, text, kind, scope, status, version, updated_at, confirmed_at } = item
  return { id, text, kind, scope, status: sources.length ? status : 'suspended', version,
    updatedAt: updated_at, ...(confirmed_at ? { confirmedAt: confirmed_at } : {}), sources }
}

export class PersonalMemory {
  private task?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private active?: { job: Job; controller: AbortController }
  private stopped = false

  constructor(private readonly db: DatabaseSync, private readonly extract: MemoryExtractor = extractPersonalMemory) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS personal_memory_settings (
        owner TEXT PRIMARY KEY REFERENCES sessions(id), enabled INTEGER NOT NULL DEFAULT 0,
        auto_extract INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS personal_memory_jobs (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES sessions(id), source_key TEXT NOT NULL,
        conversation_id TEXT, input_json TEXT NOT NULL, automatic INTEGER NOT NULL, status TEXT NOT NULL,
        created_at TEXT NOT NULL, epoch INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL, error TEXT, UNIQUE(owner, source_key)
      );
      CREATE INDEX IF NOT EXISTS personal_memory_jobs_conversation ON personal_memory_jobs(owner, conversation_id);
      CREATE TABLE IF NOT EXISTS personal_memory_extractions (
        job_id TEXT PRIMARY KEY REFERENCES personal_memory_jobs(id), summary TEXT NOT NULL, candidates_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS personal_memory_items (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES sessions(id), item_key TEXT NOT NULL,
        text TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL,
        version INTEGER NOT NULL, updated_at TEXT NOT NULL, confirmed_at TEXT, sources_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS personal_memory_items_owner ON personal_memory_items(owner, status, item_key);
      CREATE TABLE IF NOT EXISTS personal_memory_tombstones (
        owner TEXT NOT NULL REFERENCES sessions(id), item_key TEXT NOT NULL, PRIMARY KEY(owner, item_key)
      );
      CREATE TABLE IF NOT EXISTS personal_memory_index (
        owner TEXT PRIMARY KEY REFERENCES sessions(id), version INTEGER NOT NULL, entries_json TEXT NOT NULL
      );
    `)
    const columns = db.prepare('PRAGMA table_info(personal_memory_items)').all()
    if (!columns.some(({ name }) => name === 'confirmed_at')) {
      db.exec('ALTER TABLE personal_memory_items ADD COLUMN confirmed_at TEXT')
    }
  }

  settings(owner: string) {
    const row = this.state(owner)
    return { enabled: Boolean(row.enabled), autoExtract: Boolean(row.auto_extract) }
  }

  updateSettings(owner: string, values: { enabled?: boolean; autoExtract?: boolean }) {
    const previous = this.settings(owner)
    const next = { ...previous, ...values }
    this.db.prepare(`UPDATE personal_memory_settings SET enabled = ?, auto_extract = ?, epoch = epoch + ? WHERE owner = ?`)
      .run(Number(next.enabled), Number(next.autoExtract), Number(previous.autoExtract && !next.autoExtract), owner)
    return next
  }

  list(owner: string) {
    const items = this.db.prepare(`SELECT * FROM personal_memory_items WHERE owner = ? AND status <> 'deleted'
      ORDER BY version DESC, id LIMIT 500`).all(owner) as Item[]
    const sources = this.validSourcesByItem(owner, items)
    return { version: this.state(owner).version, items: items.map((item) => describeItem(item, sources.get(item.id)!)) }
  }

  remember(owner: string, values: { text?: string; messageId?: string; kind: MemoryKind; scope: string }) {
    const message = values.messageId ? this.message(owner, values.messageId) : undefined
    if (message?.temporary) throw invalid('临时对话不能提取或保存长期记忆。')
    const text = values.text ?? message?.text.slice(0, 600).trim()
    if (!text) throw invalid('请填写要记住的内容。')
    const source: Source = message ? {
      kind: 'message', messageId: values.messageId, conversationId: message.conversationId,
      quote: message.text.slice(0, 500),
    } : { kind: 'manual', quote: text }
    return this.transaction(() => {
      const version = this.nextVersion(owner, true)
      const id = this.mergeItem(owner, { text, scope: values.scope, kind: values.kind }, source, 'active', version)
      this.db.prepare('UPDATE personal_memory_items SET confirmed_at = ? WHERE owner = ? AND id = ?')
        .run(new Date().toISOString(), owner, id)
      this.refreshIndex(owner, version)
      const item = this.item(owner, id)
      return describeItem(item, this.validSources(owner, item))
    })
  }

  update(owner: string, id: string, values: { text?: string; kind?: MemoryKind; scope?: string; action?: 'confirm' }) {
    return this.transaction(() => {
      const item = this.item(owner, id)
      const text = values.text ?? item.text
      const kind = values.kind ?? item.kind
      const scope = values.scope ?? item.scope
      if (itemKey(kind, scope, text) !== itemKey(item.kind, item.scope, item.text)) this.tombstone(owner, item)
      const version = this.nextVersion(owner, true)
      const confirms = values.action === 'confirm'
      const edited = text !== item.text
      const sources = this.validSources(owner, item)
      if (confirms && !sources.length && !edited) throw invalid('原始来源已失效，请重新填写要记住的内容。')
      if (edited) sources.push({ kind: 'manual', quote: text })
      const now = new Date().toISOString()
      this.db.prepare(`UPDATE personal_memory_items SET text = ?, kind = ?, scope = ?, item_key = ?,
        status = ?, version = ?, updated_at = ?, confirmed_at = ?, sources_json = ? WHERE id = ? AND owner = ?`)
        .run(text, kind, scope, itemKey(kind, scope, text), confirms ? 'active' : item.status,
          version, now, confirms ? now : item.confirmed_at, JSON.stringify(sources.slice(-20)), id, owner)
      this.refreshIndex(owner, version)
      return describeItem(this.item(owner, id), sources)
    })
  }

  remove(owner: string, id: string) {
    return this.transaction(() => {
      const item = this.item(owner, id)
      this.tombstone(owner, item)
      const version = this.nextVersion(owner, true)
      this.db.prepare(`UPDATE personal_memory_items SET status = 'deleted', text = '', sources_json = '[]',
        version = ?, updated_at = ?, confirmed_at = NULL WHERE id = ? AND owner = ?`).run(version, new Date().toISOString(), id, owner)
      this.refreshIndex(owner, version)
      return { ok: true }
    })
  }

  context(owner: string, query: string): PersonalMemoryContext | undefined {
    if (!this.settings(owner).enabled) return undefined
    const index = this.db.prepare('SELECT version, entries_json FROM personal_memory_index WHERE owner = ?').get(owner)
    if (!index) return undefined
    const entries = (JSON.parse(String(index.entries_json)) as { id: string; scope: string }[])
      .map(({ id, scope }) => ({ id, rank: scopeRank(scope, query) })).filter(({ rank }) => rank)
      .sort((a, b) => b.rank - a.rank)
    const selected: MemoryContextItem[] = []
    const rows = this.db.prepare(`SELECT * FROM personal_memory_items WHERE owner = ? AND status = 'active'
      AND id IN (SELECT value FROM json_each(?))`).all(owner, JSON.stringify(entries.map(({ id }) => id))) as Item[]
    const items = new Map(rows.map((item) => [item.id, item]))
    const sources = this.validSourcesByItem(owner, rows)
    for (const { id } of entries) {
      const item = items.get(id)
      if (!item || !sources.get(id)?.length) continue
      selected.push({ id, text: item.text, kind: item.kind, scope: item.scope })
      if (selected.length === 5) break
    }
    return selected.length ? { version: Number(index.version), items: selected } : undefined
  }

  stillCurrent(owner: string, item: MemoryContextItem): boolean {
    if (!this.settings(owner).enabled) return false
    const stored = this.db.prepare(`SELECT * FROM personal_memory_items WHERE owner = ? AND id = ? AND status = 'active'`)
      .get(owner, item.id) as Item | undefined
    return Boolean(stored && stored.text === item.text && stored.kind === item.kind && stored.scope === item.scope
      && this.validSources(owner, stored).length > 0)
  }

  jobs(owner: string) {
    return (this.db.prepare(`SELECT j.*, e.summary FROM personal_memory_jobs j LEFT JOIN personal_memory_extractions e
      ON e.job_id = j.id WHERE j.owner = ? ORDER BY j.created_at DESC, j.id LIMIT 100`)
      .all(owner) as (Job & { summary: string | null })[])
      .map((job) => ({ ...describeJob(job), ...(job.summary ? { summary: job.summary } : {}) }))
  }

  enqueue(owner: string, input: { conversationId: string } | { text: string }, automatic = false) {
    let conversationId: string | null = null
    let entries: Utterance[]
    if ('conversationId' in input) {
      conversationId = input.conversationId
      const conversation = this.db.prepare('SELECT temporary FROM conversations WHERE id = ? AND session_id = ?')
        .get(conversationId, owner)
      if (!conversation) throw notFound()
      if (conversation.temporary) throw invalid('临时对话不能提取长期记忆。')
      entries = (this.db.prepare(`SELECT id, question AS text FROM messages WHERE conversation_id = ? AND question <> ''
        ORDER BY rowid DESC LIMIT 20`).all(conversationId) as Utterance[]).reverse()
    } else {
      entries = [{ id: 'paste-1', text: input.text }]
    }
    if (!entries.length) throw invalid('没有可提取的本人发言。')
    const inputJson = JSON.stringify(entries.map(({ id, text }) => ({ id, text: text.slice(0, 6000) })))
    const sourceKey = createHash('sha256').update(JSON.stringify([conversationId, inputJson])).digest('hex')
    const epoch = this.state(owner).epoch
    this.db.prepare(`INSERT INTO personal_memory_jobs(id, owner, source_key, conversation_id, input_json, automatic,
      status, created_at, epoch, available_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
      ON CONFLICT(owner, source_key) DO NOTHING`).run(randomUUID(), owner, sourceKey, conversationId, inputJson,
      Number(automatic), new Date().toISOString(), epoch, Date.now())
    const job = this.db.prepare('SELECT * FROM personal_memory_jobs WHERE owner = ? AND source_key = ?')
      .get(owner, sourceKey) as Job
    this.kick()
    return describeJob(job)
  }

  enqueueRecent(owner: string, excludedId: string) {
    if (!this.settings(owner).autoExtract) return
    const cutoff = new Date(Date.now() - 15 * 60_000).toISOString()
    const rows = this.db.prepare(`SELECT id FROM conversations c WHERE session_id = ? AND temporary = 0 AND id <> ?
      AND updated_at <= ? AND EXISTS (SELECT 1 FROM messages WHERE conversation_id = c.id AND question <> '')
      AND EXISTS (SELECT 1 FROM runs WHERE conversation_id = c.id AND status = 'completed')
      AND NOT EXISTS (SELECT 1 FROM runs WHERE conversation_id = c.id AND status = 'running')
      AND NOT EXISTS (
        SELECT 1 FROM personal_memory_jobs j WHERE j.owner = c.session_id AND j.conversation_id = c.id
          AND json_extract(j.input_json, '$[#-1].id') = (
            SELECT id FROM messages WHERE conversation_id = c.id AND question <> '' ORDER BY rowid DESC LIMIT 1
          )
      )
      ORDER BY updated_at DESC LIMIT 3`).all(owner, excludedId, cutoff)
    for (const row of rows) this.enqueue(owner, { conversationId: String(row.id) }, true)
  }

  retry(owner: string, id: string) {
    const row = this.db.prepare('SELECT * FROM personal_memory_jobs WHERE id = ? AND owner = ?').get(id, owner) as Job | undefined
    if (!row) throw notFound()
    if (row.status !== 'failed') return describeJob(row)
    this.db.prepare(`UPDATE personal_memory_jobs SET status = 'queued', attempts = 0, error = NULL,
      available_at = ? WHERE id = ? AND owner = ?`).run(Date.now(), id, owner)
    this.kick()
    return describeJob({ ...row, status: 'queued', error: null })
  }

  onConversationDeleted(owner: string, conversationId: string) {
    // The caller runs this hook in the conversation's write transaction.
    this.db.prepare(`DELETE FROM personal_memory_extractions WHERE job_id IN (
      SELECT id FROM personal_memory_jobs WHERE owner = ? AND conversation_id = ? AND status <> 'completed')`)
      .run(owner, conversationId)
    this.db.prepare("DELETE FROM personal_memory_jobs WHERE owner = ? AND conversation_id = ? AND status <> 'completed'")
      .run(owner, conversationId)
    const active = this.active
    if (active?.job.owner === owner && active.job.conversation_id === conversationId) active.controller.abort()
  }

  recover() {
    this.db.prepare("UPDATE personal_memory_jobs SET status = 'queued' WHERE status = 'running'").run()
    this.kick()
  }

  async stop() {
    this.stopped = true
    clearTimeout(this.timer)
    this.active?.controller.abort()
    await this.task
  }

  private kick() {
    if (this.task || this.stopped) return
    clearTimeout(this.timer)
    this.task = new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.drain()).catch(() => {}).finally(() => {
      this.task = undefined
      if (this.stopped) return
      const next = this.db.prepare("SELECT MIN(available_at) AS at FROM personal_memory_jobs WHERE status = 'queued'").get()
      if (typeof next?.at === 'number') {
        this.timer = setTimeout(() => this.kick(), Math.max(10, next.at - Date.now()))
        this.timer.unref()
      }
    })
  }

  private async drain() {
    while (!this.stopped) {
      const job = this.db.prepare(`UPDATE personal_memory_jobs SET status = 'running', attempts = attempts + 1
        WHERE id = (SELECT id FROM personal_memory_jobs WHERE status = 'queued' AND available_at <= ?
          ORDER BY available_at, created_at, id LIMIT 1) RETURNING *`).get(Date.now()) as Job | undefined
      if (!job) return
      const controller = new AbortController()
      this.active = { job, controller }
      let removeAbortListener = () => {}
      try {
        if (job.automatic && !this.settings(job.owner).autoExtract) {
          this.db.prepare("UPDATE personal_memory_jobs SET status = 'failed', error = ? WHERE id = ?")
            .run('已关闭自动提炼。', job.id)
          continue
        }
        const entries = JSON.parse(job.input_json) as Utterance[]
        let result = this.db.prepare('SELECT candidates_json FROM personal_memory_extractions WHERE job_id = ?').get(job.id)
        if (!result) {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)])
          const aborted = new Promise<never>((_resolve, reject) => {
            const onAbort = () => reject(signal.reason)
            signal.addEventListener('abort', onAbort, { once: true })
            removeAbortListener = () => signal.removeEventListener('abort', onAbort)
          })
          const extraction = await Promise.race([aborted, Promise.resolve().then(() => {
            signal.throwIfAborted()
            return this.extract({ messages: entries, signal })
          })])
          signal.throwIfAborted()
          const candidates = this.supported(extraction.candidates, entries)
          const serialized = JSON.stringify(candidates)
          this.db.prepare('INSERT INTO personal_memory_extractions(job_id, summary, candidates_json) VALUES (?, ?, ?)')
            .run(job.id, typeof extraction.summary === 'string' ? extraction.summary.slice(0, 1200) : '', serialized)
          result = { candidates_json: serialized }
        }
        this.publish(job, JSON.parse(String(result.candidates_json)) as Candidate[])
      } catch {
        const retry = this.stopped || (job.automatic && job.attempts < 3)
        this.db.prepare('UPDATE personal_memory_jobs SET status = ?, error = ?, available_at = ? WHERE id = ?')
          .run(retry ? 'queued' : 'failed', retry ? null : '提炼失败，可以重试。', Date.now() + (this.stopped ? 0 : 1500 * job.attempts), job.id)
      } finally {
        removeAbortListener()
        this.active = undefined
      }
    }
  }

  private supported(candidates: Candidate[], entries: Utterance[]): Candidate[] {
    if (!Array.isArray(candidates)) return []
    return candidates.slice(0, 12).filter((entry) => entry
      && (entry.kind === 'preference' || entry.kind === 'fact')
      && (entry.confidence === 'explicit' || entry.confidence === 'inferred')
      && typeof entry.text === 'string' && entry.text.trim() && entry.text.length <= 600
      && typeof entry.scope === 'string' && entry.scope.trim() && entry.scope.length <= 120
      && typeof entry.quote === 'string' && entry.quote.trim() && entry.quote.length <= 500
      && entries.some(({ id, text }) => id === entry.sourceId && text.includes(entry.quote)))
  }

  private publish(job: Job, candidates: Candidate[]) {
    this.transaction(() => {
      const current = this.state(job.owner)
      let publishedVersion = current.version
      if (current.epoch === job.epoch && (!job.automatic || current.auto_extract)) {
        for (const candidate of candidates) {
          const key = itemKey(candidate.kind, candidate.scope, candidate.text)
          if (this.db.prepare('SELECT 1 FROM personal_memory_tombstones WHERE owner = ? AND item_key = ?')
            .get(job.owner, key)) continue
          const source: Source = job.conversation_id ? {
            kind: 'message', conversationId: job.conversation_id, messageId: candidate.sourceId, quote: candidate.quote,
          } : { kind: 'paste', jobId: job.id, sourceId: candidate.sourceId, quote: candidate.quote }
          if (!this.validSource(job.owner, source)) continue
          const conflict = this.db.prepare(`SELECT 1 FROM personal_memory_items WHERE owner = ? AND status = 'active'
            AND kind = ? AND scope = ? AND item_key <> ?`).get(job.owner, candidate.kind, candidate.scope, key)
          const format = classifyPreference(candidate.quote)
          const lowRisk = job.automatic && candidate.confidence === 'explicit' && candidate.kind === 'preference'
            && format && candidate.text === canonicalPreference[format] && candidate.scope === preferenceScope(format, candidate.quote)
            && longTerm.test(candidate.quote) && !oneTime.test(candidate.quote)
            && !/审批|授权|免审|账号|密钥|密码|身份证|手机号|退款|转账|凭据/u.test(candidate.quote)
          publishedVersion = this.nextVersion(job.owner)
          this.mergeItem(job.owner, candidate, source, lowRisk && !conflict ? 'active' : 'pending', publishedVersion)
        }
      }
      if (publishedVersion !== current.version) this.refreshIndex(job.owner, publishedVersion)
      this.db.prepare("UPDATE personal_memory_jobs SET status = 'completed', error = NULL WHERE id = ?").run(job.id)
    })
  }

  private mergeItem(owner: string, values: Omit<MemoryContextItem, 'id'>, source: Source, status: 'active' | 'pending', version: number) {
    const { kind, scope, text } = values
    const key = itemKey(kind, scope, text)
    const existing = this.db.prepare(`SELECT * FROM personal_memory_items WHERE owner = ? AND item_key = ?
      AND status <> 'deleted' ORDER BY version DESC LIMIT 1`).get(owner, key) as Item | undefined
    if (existing) {
      const sources = this.validSources(owner, existing)
      if (!sources.some((other) => other.kind === source.kind && other.conversationId === source.conversationId
        && other.jobId === source.jobId && (other.kind !== 'manual' || other.quote === source.quote))) sources.push(source)
      this.db.prepare(`UPDATE personal_memory_items SET sources_json = ?, status = ?, version = ?, updated_at = ?
        WHERE id = ? AND owner = ?`).run(JSON.stringify(sources.slice(-20)), existing.status === 'active' ? 'active' : status,
        version, new Date().toISOString(), existing.id, owner)
      return existing.id
    }
    const id = randomUUID()
    this.db.prepare(`INSERT INTO personal_memory_items(id, owner, item_key, text, kind, scope, status, version, updated_at,
      sources_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, owner, key, text, kind, scope, status, version, new Date().toISOString(), JSON.stringify([source]))
    return id
  }

  private validSourcesByItem(owner: string, items: Item[]): Map<string, Source[]> {
    const sources = new Map(items.map((item) => [item.id, JSON.parse(item.sources_json) as Source[]]))
    const messageIds = new Set<string>()
    for (const entries of sources.values()) {
      for (const source of entries) {
        if (source.kind === 'message' && source.messageId) messageIds.add(source.messageId)
      }
    }
    if (!messageIds.size) {
      for (const [id, entries] of sources) sources.set(id, entries.filter((source) => source.kind !== 'message'))
      return sources
    }
    const rows = this.db.prepare(`SELECT m.id, m.conversation_id AS conversationId, m.question AS text
      FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.session_id = ? AND c.temporary = 0 AND m.id IN (SELECT value FROM json_each(?))`)
      .all(owner, JSON.stringify([...messageIds])) as (Utterance & { conversationId: string })[]
    const messages = new Map(rows.map((row) => [row.id, row]))
    for (const [id, entries] of sources) {
      sources.set(id, entries.filter((source) => {
        if (source.kind !== 'message') return true
        const message = messages.get(source.messageId ?? '')
        return message?.conversationId === source.conversationId && Boolean(message?.text.includes(source.quote))
      }))
    }
    return sources
  }

  private validSources(owner: string, item: Item): Source[] {
    return (JSON.parse(item.sources_json) as Source[]).filter((source) => this.validSource(owner, source))
  }

  private validSource(owner: string, source: Source): boolean {
    if (source.kind !== 'message') return true
    const row = this.db.prepare(`SELECT m.question AS text FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.id = ? AND c.id = ? AND c.session_id = ? AND c.temporary = 0`)
      .get(source.messageId ?? null, source.conversationId ?? null, owner)
    return typeof row?.text === 'string' && row.text.includes(source.quote)
  }

  private message(owner: string, id: string) {
    const row = this.db.prepare(`SELECT m.question AS text, c.id AS conversationId, c.temporary
      FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.session_id = ?`)
      .get(id, owner) as { text: string; conversationId: string; temporary: number } | undefined
    if (!row) throw notFound()
    if (!row.text.trim()) throw invalid('这条消息没有可确认的文字来源。')
    return row
  }

  private item(owner: string, id: string): Item {
    const item = this.db.prepare("SELECT * FROM personal_memory_items WHERE owner = ? AND id = ? AND status <> 'deleted'")
      .get(owner, id) as Item | undefined
    if (!item) throw notFound()
    return item
  }

  private tombstone(owner: string, item: Item) {
    this.db.prepare('INSERT OR IGNORE INTO personal_memory_tombstones(owner, item_key) VALUES (?, ?)')
      .run(owner, itemKey(item.kind, item.scope, item.text))
  }

  private state(owner: string) {
    this.db.prepare('INSERT OR IGNORE INTO personal_memory_settings(owner) VALUES (?)').run(owner)
    return this.db.prepare('SELECT enabled, auto_extract, epoch, version FROM personal_memory_settings WHERE owner = ?')
      .get(owner) as { enabled: number; auto_extract: number; epoch: number; version: number }
  }

  private nextVersion(owner: string, manual = false): number {
    this.state(owner)
    const row = this.db.prepare(`UPDATE personal_memory_settings SET version = version + 1, epoch = epoch + ?
      WHERE owner = ? RETURNING version`).get(Number(manual), owner) as { version: number }
    return row.version
  }

  private refreshIndex(owner: string, version: number) {
    const entries = this.db.prepare(`SELECT id, scope FROM personal_memory_items WHERE owner = ? AND status = 'active'
      ORDER BY version DESC, id LIMIT 500`).all(owner)
    this.db.prepare(`INSERT INTO personal_memory_index(owner, version, entries_json) VALUES (?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET version = excluded.version, entries_json = excluded.entries_json`)
      .run(owner, version, JSON.stringify(entries))
  }

  private transaction<T>(work: () => T): T {
    return writeTransaction(this.db, work)
  }
}
