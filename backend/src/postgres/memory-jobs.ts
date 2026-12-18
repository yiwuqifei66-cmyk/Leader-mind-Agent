import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { canonicalPreference, classifyPreference, preferenceScope } from '../agent/memory-preferences.js'
import { RequestError } from '../contracts.js'
import type { MemoryExtractor } from '../personal-memory.js'
import { notFound } from '../workbench-store.js'
import { PostgresPersonalStore, itemKey, validSources, type Item, type Source } from './personal.js'

type Entry = Parameters<MemoryExtractor>[0]['messages'][number]
type Extraction = Awaited<ReturnType<MemoryExtractor>>
type Candidate = Extraction['candidates'][number]
type Input = { conversationId: string } | { text: string }
type Job = {
  id: string
  owner: string
  conversation_id: string | null
  input_json: string
  automatic: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  created_at: string
  error: string | null
  epoch: string
  attempts: string
}
type Claim = Job & { token: string }
const invalid = (message: string) => new RequestError(400, 'INVALID_INPUT', message)

function describe(job: Job) {
  return { id: job.id, status: job.status, createdAt: job.created_at,
    ...(job.conversation_id ? { conversationId: job.conversation_id } : {}),
    ...(job.error ? { error: job.error } : {}) }
}

function supported(result: Extraction, entries: Entry[]): Extraction {
  const summary = typeof result.summary === 'string' ? result.summary.slice(0, 1200) : ''
  const candidates = Array.isArray(result.candidates) ? result.candidates.slice(0, 12).filter(candidate => candidate
    && (candidate.kind === 'preference' || candidate.kind === 'fact')
    && (candidate.confidence === 'explicit' || candidate.confidence === 'inferred')
    && typeof candidate.text === 'string' && candidate.text.trim() && candidate.text.length <= 600
    && typeof candidate.scope === 'string' && candidate.scope.trim() && candidate.scope.length <= 120
    && typeof candidate.quote === 'string' && candidate.quote.trim() && candidate.quote.length <= 500
    && entries.some(entry => entry.id === candidate.sourceId && entry.text.includes(candidate.quote))) : []
  return { summary, candidates }
}

function lowRisk({ kind, confidence, quote, text, scope }: Candidate) {
  const format = classifyPreference(quote)
  return kind === 'preference' && confidence === 'explicit' && format && text === canonicalPreference[format]
    && scope === preferenceScope(format, quote) && /以后|今后|长期|一直|每次|默认|通常|习惯|偏好|从来|一贯/u.test(quote)
    && !/仅这次|这一次|本次|今天|临时|只在这次/u.test(quote)
    && !/审批|授权|免审|账号|密钥|密码|身份证|手机号|退款|转账|凭据/u.test(quote)
}

export class PostgresMemoryJobs {
  private readonly personal: PostgresPersonalStore
  private active?: { job: Claim; controller: AbortController }
  private task?: Promise<void>
  private requested = false
  private stopped = false
  private workerError?: unknown

  constructor(private readonly pool: Pool, private readonly schema: string, private readonly extract?: MemoryExtractor) {
    // Also validates the schema before it is used as an identifier in claim queries.
    this.personal = new PostgresPersonalStore(pool, schema)
  }

  jobs(owner: string) {
    return this.personal.jobs(owner)
  }

  private checkAvailable() {
    if (this.stopped || !this.extract) throw new RequestError(503, 'MEMORY_EXTRACTION_UNAVAILABLE', '当前未启用长期记忆提炼。')
  }

  private async transaction<T>(owner: string, action: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect()
    let discard = false
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL search_path TO "${this.schema}"`)
      // Follow the same lock order as manual edits in PostgresPersonalStore.
      const session = await client.query('SELECT id FROM sessions WHERE id = $1 FOR UPDATE', [owner])
      if (!session.rowCount) throw notFound()
      await client.query('INSERT INTO personal_memory_settings(owner) VALUES ($1) ON CONFLICT DO NOTHING', [owner])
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

  async enqueue(owner: string, input: Input, automatic = false) {
    this.checkAvailable()
    const result = await this.transaction(owner, client => this.insert(client, owner, input, automatic))
    this.kick()
    return result
  }

  private async insert(client: PoolClient, owner: string, input: Input, automatic: boolean) {
    let conversationId: string | null = null
    let entries: Entry[]
    if ('conversationId' in input) {
      conversationId = input.conversationId
      const { rows } = await client.query('SELECT temporary FROM conversations WHERE id = $1 AND session_id = $2 FOR SHARE',
        [conversationId, owner])
      if (!rows[0]) throw notFound()
      if (Number(rows[0].temporary)) throw invalid('临时对话不能提取长期记忆。')
      const messages = await client.query<Entry>(`SELECT id, question AS text FROM messages
        WHERE conversation_id = $1 AND question <> '' ORDER BY rowid DESC LIMIT 20`, [conversationId])
      entries = messages.rows.reverse()
    } else {
      if (!input.text?.trim()) throw invalid('请填写要提炼的本人发言。')
      entries = [{ id: 'paste-1', text: input.text }]
    }
    if (!entries.length) throw invalid('没有可提取的本人发言。')
    const inputJson = JSON.stringify(entries.map(({ id, text }) => ({ id, text: text.slice(0, 6000) })))
    const key = createHash('sha256').update(JSON.stringify([conversationId, inputJson])).digest('hex')
    await client.query(`INSERT INTO personal_memory_jobs
        (id, owner, source_key, conversation_id, input_json, automatic, status, created_at, epoch, available_at)
      SELECT $1, owner, $3, $4, $5, $6, 'queued', $7, epoch, $8 FROM personal_memory_settings WHERE owner = $2
      ON CONFLICT(owner, source_key) DO NOTHING`,
      [randomUUID(), owner, key, conversationId, inputJson, Number(automatic), new Date().toISOString(), Date.now()])
    const { rows } = await client.query<Job>('SELECT * FROM personal_memory_jobs WHERE owner = $1 AND source_key = $2',
      [owner, key])
    return describe(rows[0]!)
  }

  async enqueueRecent(owner: string, excludedId: string) {
    if (!this.extract || this.stopped) return
    await this.transaction(owner, async client => {
      const cutoff = new Date(Date.now() - 15 * 60_000).toISOString()
      const { rows } = await client.query<{ id: string }>(`SELECT c.id FROM conversations c
        JOIN personal_memory_settings s ON s.owner = c.session_id AND s.auto_extract = 1
        JOIN LATERAL (SELECT id FROM messages WHERE conversation_id = c.id AND question <> ''
          ORDER BY rowid DESC LIMIT 1) latest ON TRUE
        WHERE c.session_id = $1 AND c.temporary = 0 AND c.id <> $2 AND c.updated_at <= $3
          AND EXISTS (SELECT 1 FROM runs WHERE conversation_id = c.id AND status = 'completed')
          AND NOT EXISTS (SELECT 1 FROM runs WHERE conversation_id = c.id AND status = 'running')
          AND NOT EXISTS (SELECT 1 FROM personal_memory_jobs j WHERE j.owner = c.session_id
            AND j.conversation_id = c.id AND j.input_json::jsonb -> -1 ->> 'id' = latest.id)
        ORDER BY c.updated_at DESC, c.id LIMIT 3 FOR SHARE OF c`, [owner, excludedId, cutoff])
      for (const row of rows) await this.insert(client, owner, { conversationId: row.id }, true)
    })
    this.kick()
  }

  async retry(owner: string, id: string) {
    this.checkAvailable()
    const result = await this.transaction(owner, async client => {
      const { rows } = await client.query<Job>('SELECT * FROM personal_memory_jobs WHERE owner = $1 AND id = $2 FOR UPDATE',
        [owner, id])
      const job = rows[0]
      if (!job) throw notFound()
      if (job.status !== 'failed') return describe(job)
      await client.query(`UPDATE personal_memory_jobs SET status = 'queued', attempts = 0, error = NULL,
        available_at = $3 WHERE owner = $1 AND id = $2`, [owner, id, Date.now()])
      return describe({ ...job, status: 'queued', error: null })
    })
    this.kick()
    return result
  }

  // The conversation deletion transaction removes unfinished jobs before this notification.
  onConversationDeleted(owner: string, conversationId: string) {
    const active = this.active
    if (active?.job.owner === owner && active.job.conversation_id === conversationId) active.controller.abort()
  }

  async recover() {
    this.kick()
  }

  async stop() {
    this.stopped = true
    this.active?.controller.abort()
    await this.waitForIdle()
  }

  async waitForIdle() {
    while (this.task) await this.task
    if (this.workerError) throw this.workerError
  }

  private kick() {
    if (!this.extract || this.stopped) return
    this.requested = true
    if (this.task) return
    this.workerError = undefined
    this.task = this.drain(this.extract).catch(error => { this.workerError = error }).finally(() => {
      this.task = undefined
      if (this.requested) this.kick()
    })
  }

  private async drain(extract: MemoryExtractor) {
    while (!this.stopped) {
      this.requested = false
      // Reclaim expired leases on demand. xmin fences late results even after retry resets attempts.
      const now = Date.now()
      const { rows } = await this.pool.query<Claim>(`UPDATE "${this.schema}".personal_memory_jobs
        SET status = 'running', attempts = attempts + 1, available_at = $2
        WHERE id = (SELECT id FROM "${this.schema}".personal_memory_jobs
          WHERE status IN ('queued', 'running') AND available_at <= $1
          ORDER BY available_at, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING *, xmin::text AS token`, [now, now + 60_000])
      const job = rows[0]
      if (!job) return
      const controller = new AbortController()
      this.active = { job, controller }
      try {
        if (this.stopped) throw new Error('Stopped')
        const entries: Entry[] = JSON.parse(job.input_json)
        const ready = await this.transaction(job.owner, async client => {
          if (!await this.current(client, job, entries)) return
          const cache = await client.query(`SELECT summary, candidates_json FROM personal_memory_extractions
            WHERE job_id = $1`, [job.id])
          return { cache: cache.rows[0] }
        })
        if (!ready) continue
        // No DB connection or owner lock while the extractor runs.
        controller.signal.throwIfAborted()
        const result: Extraction = ready.cache
          ? { summary: ready.cache.summary, candidates: JSON.parse(ready.cache.candidates_json) }
          : await this.runExtractor(extract, entries, controller.signal)
        controller.signal.throwIfAborted()
        await this.transaction(job.owner, async client => {
          if (!await this.current(client, job, entries)) return
          controller.signal.throwIfAborted()
          await this.publish(client, job, supported(result, entries))
          controller.signal.throwIfAborted()
        })
      } catch {
        const retry = this.stopped || (Number(job.automatic) === 1 && Number(job.attempts) < 3)
        await this.pool.query(`UPDATE "${this.schema}".personal_memory_jobs SET status = $4, error = $5, available_at = $6
          WHERE owner = $1 AND id = $2 AND status = 'running' AND xmin::text = $3`,
          [job.owner, job.id, job.token, retry ? 'queued' : 'failed', retry ? null : '提炼失败，可以重试。', Date.now()])
      } finally {
        this.active = undefined
      }
    }
  }

  private async runExtractor(extract: MemoryExtractor, messages: Entry[], signal: AbortSignal) {
    let onAbort = () => {}
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      signal.throwIfAborted()
      return await Promise.race([aborted, extract({ messages: structuredClone(messages), signal })])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private async current(client: PoolClient, job: Claim, entries: Entry[]) {
    const { rows } = await client.query(`SELECT s.auto_extract, s.epoch FROM personal_memory_jobs j
      JOIN personal_memory_settings s ON s.owner = j.owner
      WHERE j.owner = $1 AND j.id = $2 AND j.status = 'running' AND j.xmin::text = $3
      FOR UPDATE OF j, s`, [job.owner, job.id, job.token])
    const state = rows[0]
    if (!state) return false
    let error: string | null = null
    if (Number(job.automatic) && !Number(state.auto_extract)) error = '已关闭自动提炼。'
    if (!error && job.conversation_id !== null) {
      const messages = await client.query<Entry>(`SELECT m.id, m.question AS text FROM messages m
        JOIN conversations c ON c.id = m.conversation_id WHERE c.session_id = $1 AND c.id = $2
        AND c.temporary = 0 AND m.id = ANY($3::text[]) FOR SHARE OF m, c`,
        [job.owner, job.conversation_id, entries.map(entry => entry.id)])
      const byId = new Map(messages.rows.map(message => [message.id, message.text.slice(0, 6000)]))
      if (!entries.length || entries.some(entry => byId.get(entry.id) !== entry.text)) error = '原始来源已失效。'
    }
    if (!error && state.epoch === job.epoch) return true
    // A manual edit supersedes this extraction even when its quoted source still exists.
    await client.query('DELETE FROM personal_memory_extractions WHERE job_id = $1', [job.id])
    await client.query('UPDATE personal_memory_jobs SET status = $3, error = $4 WHERE owner = $1 AND id = $2',
      [job.owner, job.id, error ? 'failed' : 'completed', error])
    return false
  }

  private async publish(client: PoolClient, job: Claim, result: Extraction) {
    await client.query(`INSERT INTO personal_memory_extractions(job_id, summary, candidates_json)
      VALUES ($1, $2, $3) ON CONFLICT(job_id) DO NOTHING`, [job.id, result.summary, JSON.stringify(result.candidates)])
    let version: string | undefined
    for (const candidate of result.candidates) {
      const { kind, text, scope, quote, sourceId } = candidate
      const key = itemKey(candidate)
      const deleted = await client.query('SELECT 1 FROM personal_memory_tombstones WHERE owner = $1 AND item_key = $2',
        [job.owner, key])
      if (deleted.rowCount) continue
      let status = 'pending'
      if (Number(job.automatic) && lowRisk(candidate)) {
        const conflict = await client.query(`SELECT 1 FROM personal_memory_items WHERE owner = $1 AND status = 'active'
          AND kind = $2 AND scope = $3 AND item_key <> $4 LIMIT 1`, [job.owner, kind, scope, key])
        if (!conflict.rowCount) status = 'active'
      }
      const source: Source = job.conversation_id
        ? { kind: 'message', conversationId: job.conversation_id, messageId: sourceId, quote }
        : { kind: 'paste', jobId: job.id, sourceId, quote }
      const nextVersion = await client.query<{ version: string }>(`UPDATE personal_memory_settings
        SET version = version + 1 WHERE owner = $1 RETURNING version`, [job.owner])
      version = nextVersion.rows[0]!.version
      const { rows } = await client.query<Item>(`SELECT * FROM personal_memory_items
        WHERE owner = $1 AND item_key = $2 AND status <> 'deleted' ORDER BY version DESC LIMIT 1 FOR UPDATE`,
        [job.owner, key])
      const existing = rows[0]
      const now = new Date().toISOString()
      if (existing) {
        const sources = (await validSources(client, job.owner, [existing])).get(existing.id)!
        if (!sources.some(other => other.kind === source.kind && other.conversationId === source.conversationId
          && other.jobId === source.jobId)) sources.push(source)
        await client.query(`UPDATE personal_memory_items SET sources_json = $3, version = $4, updated_at = $5,
          status = CASE WHEN status = 'active' THEN status ELSE $6 END WHERE owner = $1 AND id = $2`,
          [job.owner, existing.id, JSON.stringify(sources.slice(-20)), version, now, status])
      } else {
        await client.query(`INSERT INTO personal_memory_items
          (id, owner, item_key, text, kind, scope, status, version, updated_at, sources_json)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [randomUUID(), job.owner, key, text, kind, scope, status, version, now, JSON.stringify([source])])
      }
    }
    if (version !== undefined) {
      const entries = await client.query(`SELECT id, scope FROM personal_memory_items
        WHERE owner = $1 AND status = 'active' ORDER BY version DESC, id LIMIT 500`, [job.owner])
      await client.query(`INSERT INTO personal_memory_index(owner, version, entries_json) VALUES ($1,$2,$3)
        ON CONFLICT(owner) DO UPDATE SET version = excluded.version, entries_json = excluded.entries_json`,
        [job.owner, version, JSON.stringify(entries.rows)])
    }
    await client.query(`UPDATE personal_memory_jobs SET status = 'completed', error = NULL WHERE owner = $1 AND id = $2`,
      [job.owner, job.id])
  }
}
