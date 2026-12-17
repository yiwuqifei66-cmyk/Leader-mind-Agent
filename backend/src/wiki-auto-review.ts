import { watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ModelClient } from './agent/model-client.js'
import { writeTransaction } from './database.js'
import { reviewPolicy } from './wiki-auto-model.js'
import { candidates, type Candidate } from './wiki-auto-sources.js'
import type { WikiStore } from './wiki-store.js'

const actor = 'wiki-auto-review'
type Entry = { pageId: string; title: string; state: string; question: string; fingerprint: string }
type Options = { pinned?: string; timeout?: number }

export class AutoReview {
  private readonly stopSignal = new AbortController()
  private active?: Promise<void>
  private pending = false
  private retry = false
  private failure = ''
  private watcher?: FSWatcher
  private event = -1

  constructor(private readonly db: DatabaseSync, private readonly wiki: WikiStore,
    private readonly model?: ModelClient, private readonly options: Options = {}) {}

  snapshot() {
    const rows = this.db.prepare('SELECT page_id AS pageId,title,state,question FROM wiki_auto_reviews ORDER BY title')
      .all() as unknown as Entry[]
    return { running: !!this.active, failure: this.failure, published: rows.filter(r => r.state === 'published').length,
      exceptions: rows.filter(r => r.state === 'blocked') }
  }

  private eventId() {
    return Number(this.db.prepare('SELECT coalesce(max(id),0) AS id FROM knowledge_change_events').get()!.id)
  }

  start() {
    // The CLI importer writes to the same database from a different process.
    const file = String(this.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file ?? '')
    if (file) {
      const name = basename(file)
      try {
        this.watcher = watch(dirname(file), { persistent: false }, (_, changed) => {
          if (this.stopSignal.signal.aborted || (changed && changed !== name && changed !== name + '-wal')) return
          try {
            if (this.eventId() !== this.event) void this.run()
          } catch { this.failure = '读取变更失败，请重试。' }
        })
        this.watcher.on('error', () => { this.failure = '文件监听中断，外部导入后请重试。' })
      } catch { this.failure = '无法监听文件，外部导入后请重试。' }
    }
    void this.run()
  }

  run(retry = false): Promise<void> {
    if (this.stopSignal.signal.aborted) return Promise.resolve()
    this.pending = true
    this.retry ||= retry
    if (!this.active) {
      this.active = Promise.resolve().then(async () => {
        while (this.pending && !this.stopSignal.signal.aborted) {
          this.pending = false
          const force = this.retry
          this.retry = false
          if (force) this.failure = ''
          await this.scan(force)
        }
      }).catch(() => { this.failure = '自动审核未完成，请核对资料和数据库后重试。' })
        .finally(() => { this.active = undefined })
    }
    return this.active
  }

  async stop() {
    this.stopSignal.abort()
    this.watcher?.close()
    await this.active
  }

  private save(job: Candidate, state: 'blocked' | 'checking' | 'published', question = '') {
    this.db.prepare('INSERT OR REPLACE INTO wiki_auto_reviews(page_id,title,fingerprint,state,question,updated_at) VALUES(?,?,?,?,?,?)')
      .run(job.page.id, job.page.title, job.fingerprint, state, question, new Date().toISOString())
  }

  private lastAction(id: string) {
    return this.db.prepare("SELECT id,action,actor FROM wiki_logs WHERE page_id=? AND action IN ('propose','edit','approve','withdraw','reject') ORDER BY id DESC LIMIT 1").get(id)
  }

  private async scan(force: boolean) {
    this.event = this.eventId()
    const jobs = candidates(this.db, this.wiki, this.options.pinned)
    const ids = new Set(jobs.map(j => j.page.id))
    for (const row of this.db.prepare('SELECT page_id FROM wiki_auto_reviews').all()) {
      if (!ids.has(String(row.page_id))) this.db.prepare('DELETE FROM wiki_auto_reviews WHERE page_id=?').run(row.page_id!)
    }
    for (const job of jobs.sort((a,b) => Number(!!b.issue) - Number(!!a.issue))) {
      if (this.stopSignal.signal.aborted) return
      if (this.event !== this.eventId()) { this.pending = true; return }
      const id = job.page.id
      const last = this.lastAction(id)
      const previous = this.db.prepare('SELECT state,fingerprint FROM wiki_auto_reviews WHERE page_id=?').get(id)
      if (last?.action === 'reject' || last?.action === 'withdraw') continue
      if (job.draft && (job.draft.revision !== 1 || job.draft.baseVersion !== 0 || id.startsWith('auto-policy-'))) {
        this.save(job, 'blocked', '已有人工修订，请核对后处理。本轮保留人工修改。')
        continue
      }
      if (!job.draft && !previous && last?.action === 'approve' && last.actor !== actor
        && this.wiki.current(id)) continue
      if (previous?.fingerprint === job.fingerprint && (previous.state === 'published'
        || (previous.state === 'blocked' && !force))) continue
      if (job.issue || !this.model) {
        this.save(job, 'blocked', job.issue || '官方 Flash 不可用，请检查模型配置后重试。')
        continue
      }
      this.save(job, 'checking')
      try {
        const result = await reviewPolicy(this.model, job.page.title, job.evidence, job.comparisons,
          this.stopSignal.signal, this.options.timeout)
        if (this.stopSignal.signal.aborted) return
        writeTransaction(this.db, () => {
          if (this.eventId() !== this.event || this.lastAction(id)?.id !== last?.id) {
            this.pending = true
            return
          }
          // Verify the actual bound input again in the write transaction, even for out-of-band edits.
          const current = candidates(this.db, this.wiki, this.options.pinned).find(candidate => candidate.page.id === id)
          if (!current || current.fingerprint !== job.fingerprint || current.issue
            || current.draft?.id !== job.draft?.id || current.draft?.revision !== job.draft?.revision) {
            this.pending = true
            return
          }
          if ('question' in result) { this.save(job, 'blocked', result.question); return }
          const page = { ...job.page, body: result.body }
          const draft = job.draft
            ? this.wiki.edit(job.draft.id, job.draft.revision, page, actor)
            : this.wiki.proposeInTransaction(page, actor)
          this.wiki.approve(draft.id, draft.revision, actor)
          this.save(job, 'published')
        })
      } catch {
        if (!this.stopSignal.signal.aborted && this.lastAction(id)?.id === last?.id) {
          this.save(job, 'blocked', '模型响应或发布校验失败，请检查模型连接和引用版本后重试。')
        }
      }
    }
  }
}
