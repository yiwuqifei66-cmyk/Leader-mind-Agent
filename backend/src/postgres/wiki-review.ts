import { wikiContext } from '../wiki-query.js'
import type { AgentContext } from '../agent/context.js'
import { profile, targetSql } from './profile.js'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { originColumns, originKeys, originSchema } from '../wiki-trace.js'
import type { Client, Pool, PoolClient } from 'pg'
import type { ModelClient } from '../agent/model-client.js'
import { RequestError } from '../contracts.js'
import { KnowledgeStore } from '../knowledge.js'
import { AutoReview } from '../wiki-auto-review.js'
import { digest } from '../wiki-auto-sources.js'
import { wikiIssues } from '../wiki-ingest.js'
import { WikiStore } from '../wiki-store.js'
import { validateSchemaName } from './migration.js'
import { rebuildSearchIndexes } from './search.js'

// Only project policy and Wiki state. Never materialize workbench sessions,
// personal documents, chats or credentials in the in-memory rule evaluator.
const tables = [
  'knowledge_documents', 'knowledge_passages', 'wiki_pages', 'wiki_page_versions',
  'wiki_sources', 'wiki_links', 'wiki_change_requests', 'wiki_issues',
  'wiki_source_assessments', 'wiki_auto_reviews', 'wiki_logs',
] as const
type Table = typeof tables[number]
type Row = Record<string, SQLOutputValue>
const shared = "d.owner_session IS NULL AND d.category = 'policy' AND d.source_conversation_id IS NULL AND d.source_message_id IS NULL"

export async function loadOriginLinks(client: Client | PoolClient, db: DatabaseSync) {
  // Workspace snapshots created before trace support have no pins yet.
  const found = await client.query("SELECT to_regclass('wiki_origin_links') AS links")
  if (!found.rows[0].links) return digest('[]')
  const columns = originColumns.join(',')
  const { rows } = await client.query<Row>('SELECT ' + columns + ' FROM wiki_origin_links ORDER BY ' + originKeys.join(','))
  const insert = db.prepare('INSERT INTO wiki_origin_links (' + columns + ') VALUES (?,?,?,?,?,?,?,?)')
  for (const row of rows) insert.run(...originColumns.map(name => {
    if (typeof row[name] !== 'string') throw new Error('Invalid Wiki origin link')
    return row[name]
  }))
  return digest(JSON.stringify(rows))
}

async function projection(client: PoolClient, activeOnly = false) {
  const policies = activeOnly ? shared + ' AND d.active = 1 AND d.withdrawn = 0' : shared
  const db = new DatabaseSync(':memory:')
  try {
    const knowledge = new KnowledgeStore(db)
    const wiki = new WikiStore(db)
    const hashes: string[] = []
    for (const table of tables) {
      // Column names originate from the fixed local schemas. PostgreSQL adds
      // synthetic rowid columns on migration, which the evaluator does not need.
      const fields = db.prepare('PRAGMA table_info(' + table + ')').all()
      const columns = fields.map(field => String(field.name))
      const integers = new Set(fields.filter(field => field.type === 'INTEGER').map(field => String(field.name)))
      const source = table === 'knowledge_documents'
        ? 'knowledge_documents d WHERE ' + policies
        : table === 'knowledge_passages'
          ? 'knowledge_passages p JOIN knowledge_documents d USING (document_id, version) WHERE ' + policies
          : table
      const prefix = table === 'knowledge_passages' ? 'p.' : ''
      const identity = table === 'knowledge_passages' ? 'p.row_id' : ['wiki_logs', 'wiki_issues'].includes(table) ? 'id' : 'rowid'
      const result = await client.query<Row>(
        'SELECT ' + columns.map(name => prefix + name).join(', ') + ' FROM ' + source + ' ORDER BY ' + identity,
      )
      hashes.push(digest(JSON.stringify(result.rows)))
      const insert = db.prepare('INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')')
      for (const row of result.rows) {
        insert.run(...columns.map(name => {
          const value = row[name]
          if (value === undefined) throw new Error('Missing projected column')
          if (value === null || !integers.has(name)) return value
          const n = Number(value)
          if (!Number.isSafeInteger(n)) throw new Error('Invalid Wiki integer')
          return n
        }))
      }
    }
    hashes.push(await loadOriginLinks(client, db))
    return { db, wiki, knowledge, hash: digest(hashes.join(':')) }
  } catch (error) {
    db.close()
    throw error
  }
}

type Projection = Awaited<ReturnType<typeof projection>>

// The evaluator only creates versions, updates pointers and drafts, and adds
// logs. Never replace whole tables or regenerate existing IDs in PostgreSQL.
const managed = {
  wiki_origin_links: originKeys,
  wiki_pages: ['page_id'],
  wiki_page_versions: ['page_id', 'version'],
  wiki_sources: ['page_id', 'version', 'position'],
  wiki_links: ['page_id', 'version', 'position'],
  wiki_change_requests: ['id'],
  wiki_auto_reviews: ['page_id'],
  wiki_issues: ['id'],
  wiki_logs: ['id'],
} satisfies Partial<Record<Table | 'wiki_origin_links', string[]>>

async function flush(client: PoolClient, current: Projection, next: Projection) {
  let changed = false
  for (const [table, keys] of Object.entries(managed)) {
    const sql = 'SELECT * FROM ' + table
    const key = (row: Row) => JSON.stringify(keys.map(field => row[field]))
    const previous = new Map(current.db.prepare(sql).all().map(row => [key(row), row]))
    for (const row of next.db.prepare(sql).all()) {
      const old = previous.get(key(row))
      previous.delete(key(row))
      if (old && JSON.stringify(old) === JSON.stringify(row)) continue
      const names = Object.keys(row).filter(name => !((table === 'wiki_logs' || (table === 'wiki_issues' && !old)) && name === 'id'))
      const values = names.map(name => row[name])
      if (old) {
        if (!['wiki_pages', 'wiki_change_requests', 'wiki_auto_reviews', 'wiki_issues'].includes(table)) {
          throw new Error('Wiki history is immutable')
        }
        const assignments = names.map((name, i) => name + ' = $' + (i + 1))
        const where = keys.map(name => name + ' = $' + (names.indexOf(name) + 1))
        const update = await client.query('UPDATE ' + table + ' SET ' + assignments.join(', ') + ' WHERE ' + where.join(' AND '), values)
        if (update.rowCount !== 1) throw new Error('Wiki record changed')
      } else {
        const params = names.map((_, index) => '$' + (index + 1))
        await client.query('INSERT INTO ' + table + ' (' + names.join(',') + ') VALUES (' + params.join(',') + ')', values)
      }
      if (table !== 'wiki_origin_links') changed = true
    }
    for (const old of previous.values()) {
      if (table !== 'wiki_auto_reviews') throw new Error('Unexpected removal from Wiki history')
      await client.query('DELETE FROM wiki_auto_reviews WHERE page_id = $1', [old.page_id])
      changed = true
    }
  }
  if (changed) await rebuildSearchIndexes(client)
}

export class PostgresWikiReview {
  private active?: Promise<void>
  private reviewer?: AutoReview
  private stopped = false
  private pending = false
  private force = false
  private failure = ''

  constructor(private readonly pool: Pool, private readonly schema: string,
    private readonly model?: ModelClient, private readonly options: { timeout?: number; pinned?: string } = {}) {
    validateSchemaName(schema)
  }

  private async transaction<T>(write: boolean, work: (client: PoolClient) => Promise<T>) {
    if (process.env.NODE_ENV === 'production' && !profile.production) throw new Error('Rehearsal only')
    const client = await this.pool.connect()
    let discard = false
    try {
      await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query(`SET LOCAL search_path TO "${this.schema}"`)
      const check = await client.query(
        `SELECT 1 WHERE current_schema() = $1 AND ${targetSql}`, [this.schema],
      )
      if (!check.rowCount) throw new Error('Invalid PostgreSQL rehearsal target')
      if (write) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [this.schema])
        // Also guard direct SQL edits between the final comparison and commit.
        await client.query(originSchema)
        // Legacy runtime-created tables have the composite key but no archive identity.
        const identity = await client.query(
          "SELECT 1 FROM pg_attribute WHERE attrelid='wiki_origin_links'::regclass AND attname='rowid' AND NOT attisdropped",
        )
        if (!identity.rowCount) {
          await client.query('ALTER TABLE wiki_origin_links ADD COLUMN rowid BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE')
        }
        await client.query('LOCK TABLE wiki_origin_links, ' + tables.join(', ') + ' IN SHARE ROW EXCLUSIVE MODE')
      }
      const value = await work(client)
      await client.query('COMMIT')
      return value
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally {
      client.release(discard)
    }
  }

  private async read<T>(work: (view: Projection) => T | Promise<T>, activeOnly = false) {
    const view = await this.transaction(false, client => projection(client, activeOnly))
    try { return await work(view) } finally { view.db.close() }
  }

  private async persist(view: Projection) {
    return this.transaction(true, async client => {
      const current = await projection(client)
      try {
        if (current.hash !== view.hash) return false
        await flush(client, current, view)
        return true
      } finally { current.db.close() }
    })
  }

  private state(view: Projection) {
    const snapshot = new AutoReview(view.db, view.wiki).snapshot()
    return { ...snapshot, running: !!this.active, failure: this.failure }
  }

  lookup(context: AgentContext) {
    return this.read(({ wiki, knowledge }) => {
      const { mode, guides, passages } = wikiContext(wiki, knowledge, context)
      return { mode, guides, passages }
    }, true)
  }

  snapshot() { return this.read(view => this.state(view)) }

  dashboard() {
    return this.read(view => ({
      autoReview: this.state(view), pages: view.wiki.pages(), drafts: view.wiki.drafts(),
      issues: wikiIssues(view.db, view.wiki), logs: view.wiki.logs().slice(0, 50),
      modelAvailable: !!this.model,
      maintenance: {
        enabled: false, running: false, activeTaskId: null,
        counts: { pending: 0, running: 0, done: 0, failed: 0, manualRequired: 0 }, tasks: [],
      },
    }), true)
  }

  async drafts(write: boolean, action: (wiki: WikiStore, knowledge: KnowledgeStore, db: DatabaseSync) => unknown) {
    return this.read(async view => {
      const result = await action(view.wiki, view.knowledge, view.db)
      if (write && !await this.persist(view)) {
        throw new RequestError(409, 'WIKI_CHANGED', '页面或来源已经变化，请重新核对。')
      }
      return result
    })
  }

  history(pageId: string) { return this.read(view => view.wiki.history(pageId)) }

  async withdraw(pageId: string, version: number, actor: string) {
    await this.read(async view => {
      view.wiki.withdraw(pageId, version, actor)
      if (!await this.persist(view)) throw new RequestError(409, 'WIKI_CHANGED', '页面或来源已经变化，请重新核对。')
    })
  }

  run(retry = false): Promise<void> {
    if (this.stopped) return Promise.resolve()
    this.pending = true
    this.force ||= retry
    this.active ??= this.drain().catch(() => {
      this.failure = '自动审核未完成，请核对资料和数据库后重试。'
    }).finally(() => { this.active = undefined })
    return this.active
  }

  private async drain() {
    let conflicts = 0
    while (this.pending && !this.stopped) {
      this.pending = false
      const force = this.force
      this.force = false
      this.failure = ''
      await this.read(async view => {
        if (this.stopped) return
        // Do not hold a PG transaction or connection while waiting for a model.
        const review = new AutoReview(view.db, view.wiki, this.model, this.options)
        this.reviewer = review
        try {
          await review.run(force)
          if (this.stopped) return
          this.failure = review.snapshot().failure
          if (this.failure) return
          if (!await this.persist(view)) {
            if (++conflicts >= 3) throw new Error('Concurrent Wiki changes')
            this.pending = true
          }
        } finally {
          this.reviewer = undefined
          await review.stop()
        }
      })
    }
  }

  async stop() {
    this.stopped = true
    await this.reviewer?.stop()
    await this.active
  }
}
