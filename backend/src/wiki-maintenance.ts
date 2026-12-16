import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { ModelClient, ModelRequest } from './agent/model-client.js'
import { RequestError, type KnowledgeScope } from './contracts.js'
import { writeTransaction } from './database.js'
import { decodeScope, isUsableKnowledgePassage, type KnowledgeStore } from './knowledge.js'
import {
  assembleIncrementalScenarioBody,
  parseStructuredScenarioLines,
  preserveSurvivingHumanItems,
  remapNoticeLine,
  type OldAffectedItem,
  type ScenarioConflictNotice,
} from './wiki-maintenance-body.js'
import {
  InvalidModelOutputError,
  RELATED_SUGGESTION_INSTRUCTIONS,
  RELATED_SUGGESTION_SCHEMA,
  SOURCE_REVISION_INSTRUCTIONS,
  SOURCE_REVISION_SCHEMA,
  validateRelatedSuggestionOutput,
  validateSourceRevisionOutput,
} from './wiki-maintenance-validation.js'
import {
  canonicalScopeKey,
  formatScopeLabel,
  isStructuredScenarioId,
  MAX_SCENARIO_SOURCES,
  resolveEligibleScenarioSources,
  validateStructuredScenarioPage,
  type EligibleScenarioSource,
  type StructuredScenarioItem,
} from './wiki-scenario.js'
import type { WikiPage, WikiSource, WikiStore } from './wiki-store.js'
import type { WikiBackgroundSlot } from './wiki-bg-slot.js'

export type MaintenanceTaskStatus = 'pending' | 'running' | 'done' | 'failed' | 'manual_required'
export type MaintenanceTaskKind = 'source_revision' | 'related_suggestion'

export type AffectedSourceRef = {
  documentId: string
  version: string
  passageId?: string
  oldVersion?: string
  oldPassageId?: string
  title?: string
  section?: string
  changeType: 'replaced' | 'withdrawn' | 'added'
}

export type MaintenanceTaskView = {
  id: string
  kind: MaintenanceTaskKind
  pageId: string
  pageVersion: number
  triggerDocumentId: string
  triggerVersion: string
  status: MaintenanceTaskStatus
  reason: string | null
  affectedSources: AffectedSourceRef[]
  conflicts: string[]
  draftId: string | null
  attempts: number
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export type MaintenanceSnapshot = {
  enabled: boolean
  running: boolean
  activeTaskId: string | null
  counts: {
    pending: number
    running: number
    done: number
    failed: number
    manualRequired: number
  }
  tasks: MaintenanceTaskView[]
}

export type MaintenanceScanResult = {
  enqueued: number
  coalesced: number
  skipped: number
  pendingCount: number
}

export type WikiMaintenanceOptions = {
  enabled: boolean
  pollIntervalMs?: number
  eventPollIntervalMs?: number
  modelTimeoutMs?: number
  maxBatchSize?: number
  maxEventBatchSize?: number
  maxCandidatesPerDoc?: number
  maxAttempts?: number
  slot?: WikiBackgroundSlot
}

type TaskRow = {
  id: string
  kind: MaintenanceTaskKind
  page_id: string
  page_version: number
  trigger_document_id: string
  trigger_version: string
  dedup_key: string
  status: MaintenanceTaskStatus
  reason: string | null
  affected_sources_json: string
  conflicts_json: string
  draft_id: string | null
  attempts: number
  available_at: number
  created_at: string
  updated_at: string
  finished_at: string | null
}

type DocSummaryRow = {
  documentId: string
  version: string
  title: string
  status: 'sample' | 'reviewed'
  withdrawn: number
  scopeJson: string | null
}

type DocStateRow = {
  document_id: string
  version: string
  status: string
  withdrawn: number
  scope_json: string | null
}

type PassageRow = {
  documentId: string
  version: string
  passageId: string
  title: string
  section: string
  status: 'sample' | 'reviewed'
  scopeJson: string | null
  text: string
}

type PublishedScenarioPage = WikiPage & { version: number }

type ScanCounters = {
  enqueued: number
  coalesced: number
  skipped: number
}

type InspectedRevisionSources =
  | { kind: 'done'; reason: string }
  | { kind: 'manual'; reason: string; conflicts: string[] }
  | {
      kind: 'ready'
      expectedScopeKey: string
      expectedScopeLabel: string
      unaffectedSources: Array<{ oldOrdinal: number; source: EligibleScenarioSource }>
      affectedOldSources: Array<{
        oldOrdinal: number
        source: WikiSource
        oldPassage: PassageRow | null
        newVersion: string
      }>
      affectedDocPassages: Map<string, { version: string; passages: EligibleScenarioSource[] }>
    }

const MAINTENANCE_ACTOR = 'wiki-maintenance'
const DEFAULT_POLL_INTERVAL_MS = 60_000
const DEFAULT_EVENT_POLL_INTERVAL_MS = 2_000
const DEFAULT_MODEL_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BATCH_SIZE = 5
const DEFAULT_MAX_EVENT_BATCH_SIZE = 10
const DEFAULT_MAX_CANDIDATES_PER_DOC = 20
const DEFAULT_MAX_ATTEMPTS = 2
export const MAX_CANDIDATE_PASSAGES_PER_DOC = 12
const MAX_MODEL_INPUT_CHARS = 40_000
const CHAT_DEFER_MS = 250
const RETRY_BACKOFF_MS = 500

function hashKey(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function isTimeoutReason(error: unknown, signal: AbortSignal): boolean {
  if (error instanceof Error && error.name === 'TimeoutError') return true
  if (signal.aborted && signal.reason instanceof Error && signal.reason.name === 'TimeoutError') return true
  return false
}

function sourcesSnapshotEqual(a: readonly EligibleScenarioSource[], b: readonly EligibleScenarioSource[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (
      !left || !right
      || left.documentId !== right.documentId
      || left.version !== right.version
      || left.passageId !== right.passageId
      || left.text !== right.text
      || canonicalScopeKey(left.scope) !== canonicalScopeKey(right.scope)
    ) {
      return false
    }
  }
  return true
}

function toTaskView(row: TaskRow): MaintenanceTaskView {
  return {
    id: row.id,
    kind: row.kind,
    pageId: row.page_id,
    pageVersion: row.page_version,
    triggerDocumentId: row.trigger_document_id,
    triggerVersion: row.trigger_version,
    status: row.status,
    reason: row.reason,
    affectedSources: JSON.parse(row.affected_sources_json) as AffectedSourceRef[],
    conflicts: JSON.parse(row.conflicts_json) as string[],
    draftId: row.draft_id,
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  }
}

function addOutcome(counters: ScanCounters, outcome: 'enqueued' | 'coalesced' | 'skipped'): void {
  if (outcome === 'enqueued') counters.enqueued += 1
  else if (outcome === 'coalesced') counters.coalesced += 1
  else counters.skipped += 1
}

export class WikiMaintenanceService {
  readonly enabled: boolean
  private readonly pollIntervalMs: number
  private readonly eventPollIntervalMs: number
  private readonly modelTimeoutMs: number
  private readonly maxBatchSize: number
  private readonly maxEventBatchSize: number
  private readonly maxCandidatesPerDoc: number
  private readonly maxAttempts: number
  private readonly slot?: WikiBackgroundSlot
  private unsubscribeSlotIdle?: () => void
  private waitingForSlot = false
  private taskLoop?: Promise<void>
  private wakeTimer?: ReturnType<typeof setTimeout>
  private pollTimer?: ReturnType<typeof setInterval>
  private eventPollTimer?: ReturnType<typeof setInterval>
  private activeController?: AbortController
  private activeTaskId: string | null = null
  private reconcilePending = false
  private reconcileStaleCursor: string | null = null
  private stopped = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly wiki: WikiStore,
    private readonly knowledge: KnowledgeStore,
    private readonly getModel: () => ModelClient | undefined,
    options: WikiMaintenanceOptions,
  ) {
    this.enabled = options.enabled
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.eventPollIntervalMs = options.eventPollIntervalMs
      ?? (options.pollIntervalMs === 0 ? 0 : DEFAULT_EVENT_POLL_INTERVAL_MS)
    this.modelTimeoutMs = options.modelTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE
    this.maxEventBatchSize = Math.max(1, options.maxEventBatchSize ?? DEFAULT_MAX_EVENT_BATCH_SIZE)
    this.maxCandidatesPerDoc = options.maxCandidatesPerDoc ?? DEFAULT_MAX_CANDIDATES_PER_DOC
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    this.slot = options.slot
    if (this.slot) {
      this.unsubscribeSlotIdle = this.slot.onIdle(() => {
        if (!this.stopped && this.enabled && this.waitingForSlot) {
          this.waitingForSlot = false
          this.kick()
        }
      }, 'w2-maintenance')
    }
    this.initSchema()
  }

  private initSchema(): void {
    writeTransaction(this.db, () => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wiki_maintenance_tasks (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('source_revision', 'related_suggestion')),
          page_id TEXT NOT NULL,
          page_version INTEGER NOT NULL,
          trigger_document_id TEXT NOT NULL,
          trigger_version TEXT NOT NULL,
          dedup_key TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed', 'manual_required')),
          reason TEXT,
          affected_sources_json TEXT NOT NULL,
          conflicts_json TEXT NOT NULL DEFAULT '[]',
          draft_id TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          available_at INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_wiki_maintenance_tasks_status
          ON wiki_maintenance_tasks(status, available_at, created_at);

        CREATE INDEX IF NOT EXISTS idx_wiki_maintenance_tasks_page
          ON wiki_maintenance_tasks(page_id, status);

        CREATE TABLE IF NOT EXISTS wiki_maintenance_doc_state (
          document_id TEXT PRIMARY KEY,
          version TEXT NOT NULL,
          status TEXT NOT NULL,
          withdrawn INTEGER NOT NULL,
          scope_json TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS wiki_maintenance_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `)
    })
  }

  snapshot(): MaintenanceSnapshot {
    const rows = this.db.prepare(`
      SELECT * FROM wiki_maintenance_tasks
      ORDER BY updated_at DESC, created_at DESC, id DESC
      LIMIT 50
    `).all() as unknown as TaskRow[]

    const countRows = this.db.prepare(`
      SELECT status, COUNT(*) AS count
      FROM wiki_maintenance_tasks
      GROUP BY status
    `).all() as Array<{ status: MaintenanceTaskStatus; count: number }>

    const counts = {
      pending: 0,
      running: 0,
      done: 0,
      failed: 0,
      manualRequired: 0,
    }
    for (const row of countRows) {
      const n = Number(row.count)
      if (row.status === 'pending') counts.pending = n
      else if (row.status === 'running') counts.running = n
      else if (row.status === 'done') counts.done = n
      else if (row.status === 'failed') counts.failed = n
      else if (row.status === 'manual_required') counts.manualRequired = n
    }

    return {
      enabled: this.enabled,
      running: this.enabled && !this.stopped && Boolean(
        this.taskLoop || this.activeTaskId || this.reconcilePending || this.wakeTimer || this.hasPendingEvents(),
      ),
      activeTaskId: this.activeTaskId,
      counts,
      tasks: rows.map(toTaskView),
    }
  }

  /** Immediate asynchronous notification for in-process knowledge imports/withdrawals. */
  notifyChange(): void {
    if (!this.enabled || this.stopped) return
    this.kick()
  }

  recover(): void {
    if (!this.enabled || this.stopped) return
    const now = new Date().toISOString()
    const nowMs = Date.now()
    writeTransaction(this.db, () => {
      this.db.prepare(`
        UPDATE wiki_maintenance_tasks
        SET status = 'failed',
            reason = '服务重启前任务已达到最大重试次数，请人工处理或重新触发巡检。',
            updated_at = ?,
            finished_at = ?
        WHERE status = 'running' AND attempts >= ?
      `).run(now, now, this.maxAttempts)

      this.db.prepare(`
        UPDATE wiki_maintenance_tasks
        SET status = 'pending',
            available_at = ?,
            updated_at = ?
        WHERE status = 'running' AND attempts < ?
      `).run(nowMs, now, this.maxAttempts)
    })

    // Schedule asynchronous startup reconciliation instead of synchronous full-corpus fanout.
    this.reconcilePending = true
    this.kick()

    // Lightweight read-only event polling for separate import processes.
    if (!this.eventPollTimer && this.eventPollIntervalMs > 0) {
      this.eventPollTimer = setInterval(() => {
        if (this.stopped) return
        try {
          if (this.hasPendingEvents()) this.kick()
        } catch {
          // Resilient to transient SQLite busy states.
        }
      }, this.eventPollIntervalMs)
      this.eventPollTimer.unref()
    }

    // Periodic missing-event reconciliation.
    if (!this.pollTimer && this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        if (this.stopped) return
        this.reconcilePending = true
        this.kick()
      }, this.pollIntervalMs)
      this.pollTimer.unref()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.wakeTimer) clearTimeout(this.wakeTimer)
    if (this.pollTimer) clearInterval(this.pollTimer)
    if (this.eventPollTimer) clearInterval(this.eventPollTimer)
    this.wakeTimer = undefined
    this.pollTimer = undefined
    this.eventPollTimer = undefined
    this.unsubscribeSlotIdle?.()
    this.unsubscribeSlotIdle = undefined
    this.waitingForSlot = false
    this.activeController?.abort(new Error('maintenance stopped'))
    await this.taskLoop
    this.slot?.release('w2-maintenance')
  }

  scan(): MaintenanceScanResult {
    if (!this.enabled) {
      throw new RequestError(409, 'WIKI_MAINTENANCE_DISABLED', 'Wiki 自动维护未启用。')
    }
    const counters: ScanCounters = { enqueued: 0, coalesced: 0, skipped: 0 }
    if (this.hasActiveChatRuns()) {
      this.reconcilePending = true
      this.kick()
      return { ...counters, pendingCount: this.countPendingTasks() }
    }

    let hasMoreWork = false
    if (this.hasPendingEvents()) {
      const batch = this.consumeEventBatch(this.maxEventBatchSize)
      counters.enqueued += batch.enqueued
      counters.coalesced += batch.coalesced
      counters.skipped += batch.skipped
      if (this.hasPendingEvents()) {
        hasMoreWork = true
      }
    }

    if (!hasMoreWork) {
      const reconciled = this.reconcileMissingEvents(this.maxEventBatchSize)
      counters.enqueued += reconciled.enqueued
      counters.coalesced += reconciled.coalesced
      counters.skipped += reconciled.skipped
      hasMoreWork = reconciled.hasMore
    }

    this.reconcilePending = hasMoreWork
    this.kick()

    return { ...counters, pendingCount: this.countPendingTasks() }
  }

  private countPendingTasks(): number {
    const pendingRow = this.db.prepare(`
      SELECT COUNT(*) AS count FROM wiki_maintenance_tasks WHERE status = 'pending'
    `).get() as { count: number }
    return Number(pendingRow.count)
  }

  private lastEventId(): number {
    const row = this.db.prepare(`
      SELECT value FROM wiki_maintenance_meta WHERE key = 'last_event_id'
    `).get() as { value: string } | undefined
    return row ? Number(row.value) : 0
  }

  private hasPendingEvents(): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS ok FROM knowledge_change_events WHERE id > ? LIMIT 1
    `).get(this.lastEventId())
    return row !== undefined
  }

  /** Fast event path: consume a bounded batch of change events using small per-doc transactions. */
  private consumeEventBatch(limit: number): ScanCounters & { eventsRead: number } {
    const counters: ScanCounters = { enqueued: 0, coalesced: 0, skipped: 0 }
    const lastId = this.lastEventId()
    const eventRows = this.db.prepare(`
      SELECT id, document_id AS documentId, version, event_type AS eventType
      FROM knowledge_change_events
      WHERE id > ?
      ORDER BY id ASC
      LIMIT ?
    `).all(lastId, limit) as Array<{ id: number; documentId: string; version: string; eventType: string }>

    if (!eventRows.length) return { ...counters, eventsRead: 0 }

    const changedDocIds = new Set<string>()
    let maxEventId = lastId
    for (const ev of eventRows) {
      if (ev.id > maxEventId) maxEventId = ev.id
      changedDocIds.add(ev.documentId)
    }

    const now = new Date().toISOString()
    const nowMs = Date.now()
    for (const docId of changedDocIds) {
      this.processChangedDocument(docId, now, nowMs, counters)
    }

    writeTransaction(this.db, () => {
      this.db.prepare(`
        INSERT INTO wiki_maintenance_meta (key, value) VALUES ('last_event_id', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(maxEventId))
    })

    return { ...counters, eventsRead: eventRows.length }
  }

  /** Periodic / startup missing-event recovery bounded per turn without one corpus-wide write transaction. */
  private reconcileMissingEvents(limit: number): ScanCounters & { hasMore: boolean } {
    const counters: ScanCounters = { enqueued: 0, coalesced: 0, skipped: 0 }
    const now = new Date().toISOString()
    const nowMs = Date.now()
    const budget = Math.max(1, limit)

    const currentDocs = this.loadCurrentSharedPolicyDocs()
    const prevStateRows = this.db.prepare(`
      SELECT document_id, version, status, withdrawn, scope_json
      FROM wiki_maintenance_doc_state
    `).all() as unknown as DocStateRow[]
    const prevState = new Map(prevStateRows.map(row => [row.document_id, row]))

    const changedDocIds: string[] = []
    for (const [docId, doc] of currentDocs) {
      const prev = prevState.get(docId)
      if (
        !prev
        || prev.version !== doc.version
        || prev.status !== doc.status
        || prev.withdrawn !== doc.withdrawn
        || (prev.scope_json ?? null) !== (doc.scopeJson ?? null)
      ) {
        changedDocIds.push(docId)
      }
    }
    changedDocIds.sort()

    const docsBatch = changedDocIds.slice(0, budget)
    for (const docId of docsBatch) {
      this.processChangedDocument(docId, now, nowMs, counters)
    }
    if (changedDocIds.length > docsBatch.length) {
      return { ...counters, hasMore: true }
    }

    // Catch any stale published structured scenario pages whose events were missed before W2 or via direct SQL.
    const remainingBudget = budget - docsBatch.length
    if (remainingBudget <= 0) {
      const moreStale = this.findStaleStructuredScenarioIds(this.reconcileStaleCursor, 1)
      if (moreStale.length > 0) {
        return { ...counters, hasMore: true }
      }
      this.reconcileStaleCursor = null
      return { ...counters, hasMore: false }
    }

    const stalePageIds = this.findStaleStructuredScenarioIds(this.reconcileStaleCursor, remainingBudget + 1)
    const staleBatch = stalePageIds.slice(0, remainingBudget)
    for (const pageId of staleBatch) {
      this.enqueueSourceRevisionForPage(pageId, now, nowMs, counters)
    }
    if (stalePageIds.length > staleBatch.length) {
      this.reconcileStaleCursor = staleBatch[staleBatch.length - 1] ?? null
      return { ...counters, hasMore: true }
    }
    this.reconcileStaleCursor = null
    return { ...counters, hasMore: false }
  }

  private processChangedDocument(
    docId: string,
    now: string,
    nowMs: number,
    counters: ScanCounters,
  ): void {
    // 1. Indexed reverse dependency lookup via wiki_sources JOIN wiki_pages(current_version).
    const impactedPageIds = this.findStructuredScenariosCitingDocument(docId)
    for (const pageId of impactedPageIds) {
      this.enqueueSourceRevisionForPage(pageId, now, nowMs, counters)
    }

    // 2. Semantic relevance discovery for active reviewed shared policy docs with explicit scope.
    const doc = this.loadCurrentSharedPolicyDoc(docId)
    if (doc && doc.withdrawn === 0 && doc.status === 'reviewed') {
      this.enqueueRelatedSuggestionsForDoc(doc, now, nowMs, counters)
    }

    // 3. Persist state ONLY for this changed document.
    if (doc) {
      writeTransaction(this.db, () => {
        this.db.prepare(`
          INSERT INTO wiki_maintenance_doc_state (document_id, version, status, withdrawn, scope_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(document_id) DO UPDATE SET
            version = excluded.version,
            status = excluded.status,
            withdrawn = excluded.withdrawn,
            scope_json = excluded.scope_json,
            updated_at = excluded.updated_at
        `).run(doc.documentId, doc.version, doc.status, doc.withdrawn, doc.scopeJson, now)
      })
    }
  }

  private enqueueSourceRevisionForPage(
    pageId: string,
    now: string,
    nowMs: number,
    counters: ScanCounters,
  ): void {
    const page = this.loadPublishedScenarioById(pageId)
    if (!page) return

    const affected: AffectedSourceRef[] = []
    for (const source of page.sources) {
      if (this.isSourceCurrentReviewedPolicy(source)) continue
      const latestDoc = this.loadCurrentSharedPolicyDoc(source.documentId)
      if (latestDoc && latestDoc.withdrawn === 0) {
        affected.push({
          documentId: source.documentId,
          version: latestDoc.version,
          oldVersion: source.version,
          oldPassageId: source.passageId,
          title: latestDoc.title,
          changeType: 'replaced',
        })
      } else {
        affected.push({
          documentId: source.documentId,
          version: source.version,
          oldVersion: source.version,
          oldPassageId: source.passageId,
          changeType: 'withdrawn',
        })
      }
    }
    if (!affected.length) return

    const primaryTrigger = affected[0]!
    const dedupKey = hashKey({
      kind: 'source_revision',
      pageId: page.id,
      pageVersion: page.version,
      affected: affected.map(a => ({
        documentId: a.documentId,
        version: a.version,
        oldVersion: a.oldVersion,
        oldPassageId: a.oldPassageId,
        changeType: a.changeType,
      })),
    })

    const outcome = writeTransaction(this.db, () => this.upsertTask({
      kind: 'source_revision',
      pageId: page.id,
      pageVersion: page.version,
      triggerDocumentId: primaryTrigger.documentId,
      triggerVersion: primaryTrigger.version,
      dedupKey,
      affectedSources: affected,
      now,
      nowMs,
    }))
    addOutcome(counters, outcome)
  }

  private enqueueRelatedSuggestionsForDoc(
    doc: DocSummaryRow,
    now: string,
    nowMs: number,
    counters: ScanCounters,
  ): void {
    const docScope = doc.scopeJson ? decodeScope(doc.scopeJson) : undefined
    const docScopeKey = canonicalScopeKey(docScope)
    if (!docScopeKey) return

    const passages = this.loadUsableDocumentPassages(doc.documentId, doc.version)
    if (!passages.length) return

    const affected: AffectedSourceRef[] = passages.slice(0, MAX_SCENARIO_SOURCES).map(p => ({
      documentId: p.documentId,
      version: p.version,
      passageId: p.passageId,
      title: p.title,
      section: p.section,
      changeType: 'added',
    }))

    const matchingPages = this.findCandidateScenariosForRelatedDoc(doc.documentId, docScopeKey)
    if (!matchingPages.length) return

    const toEnqueue = matchingPages.slice(0, this.maxCandidatesPerDoc)
    const overflow = matchingPages.slice(this.maxCandidatesPerDoc)

    writeTransaction(this.db, () => {
      for (const page of toEnqueue) {
        const dedupKey = hashKey({
          kind: 'related_suggestion',
          pageId: page.id,
          pageVersion: page.version,
          documentId: doc.documentId,
          version: doc.version,
        })
        const outcome = this.upsertTask({
          kind: 'related_suggestion',
          pageId: page.id,
          pageVersion: page.version,
          triggerDocumentId: doc.documentId,
          triggerVersion: doc.version,
          dedupKey,
          affectedSources: affected,
          now,
          nowMs,
        })
        addOutcome(counters, outcome)
      }

      if (overflow.length > 0) {
        const firstOverflow = overflow[0]!
        const overflowDedupKey = hashKey({
          kind: 'related_suggestion_overflow',
          documentId: doc.documentId,
          version: doc.version,
          overflowPageIds: overflow.map(p => `${p.id}@${p.version}`),
        })
        const existing = this.db.prepare(`
          SELECT id FROM wiki_maintenance_tasks WHERE dedup_key = ? LIMIT 1
        `).get(overflowDedupKey) as { id: string } | undefined
        if (!existing) {
          const reason = `同范围新增资料匹配的场景页共 ${matchingPages.length} 页，超过单次自动关联上限（已自动排入 ${this.maxCandidatesPerDoc} 页，其余 ${overflow.length} 页未自动检查），请人工核对。`
          const conflicts = overflow.slice(0, 20).map(p => `未自动检查的场景页：${p.title}（${p.id}）`)
          this.db.prepare(`
            INSERT INTO wiki_maintenance_tasks (
              id, kind, page_id, page_version, trigger_document_id, trigger_version,
              dedup_key, status, reason, affected_sources_json, conflicts_json,
              attempts, available_at, created_at, updated_at, finished_at
            ) VALUES (?, 'related_suggestion', ?, ?, ?, ?, ?, 'manual_required', ?, ?, ?, 0, ?, ?, ?, ?)
          `).run(
            randomUUID(),
            firstOverflow.id,
            firstOverflow.version,
            doc.documentId,
            doc.version,
            overflowDedupKey,
            reason,
            JSON.stringify(affected),
            JSON.stringify(conflicts),
            nowMs,
            now,
            now,
            now,
          )
        }
      }
    })
  }

  private upsertTask(input: {
    kind: MaintenanceTaskKind
    pageId: string
    pageVersion: number
    triggerDocumentId: string
    triggerVersion: string
    dedupKey: string
    affectedSources: AffectedSourceRef[]
    now: string
    nowMs: number
  }): 'enqueued' | 'coalesced' | 'skipped' {
    const existingByKey = this.db.prepare(`
      SELECT id FROM wiki_maintenance_tasks WHERE dedup_key = ? LIMIT 1
    `).get(input.dedupKey) as { id: string } | undefined
    if (existingByKey) return 'skipped'

    const existingPending = input.kind === 'source_revision'
      ? (this.db.prepare(`
          SELECT id FROM wiki_maintenance_tasks
          WHERE page_id = ? AND kind = 'source_revision' AND status = 'pending'
          LIMIT 1
        `).get(input.pageId) as { id: string } | undefined)
      : (this.db.prepare(`
          SELECT id FROM wiki_maintenance_tasks
          WHERE page_id = ? AND kind = 'related_suggestion' AND trigger_document_id = ? AND status = 'pending'
          LIMIT 1
        `).get(input.pageId, input.triggerDocumentId) as { id: string } | undefined)

    if (existingPending) {
      this.db.prepare(`
        UPDATE wiki_maintenance_tasks
        SET page_version = ?,
            trigger_document_id = ?,
            trigger_version = ?,
            dedup_key = ?,
            affected_sources_json = ?,
            conflicts_json = '[]',
            reason = NULL,
            available_at = ?,
            updated_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(
        input.pageVersion,
        input.triggerDocumentId,
        input.triggerVersion,
        input.dedupKey,
        JSON.stringify(input.affectedSources),
        input.nowMs,
        input.now,
        existingPending.id,
      )
      return 'coalesced'
    }

    this.db.prepare(`
      INSERT INTO wiki_maintenance_tasks (
        id, kind, page_id, page_version, trigger_document_id, trigger_version,
        dedup_key, status, affected_sources_json, conflicts_json,
        attempts, available_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, '[]', 0, ?, ?, ?)
    `).run(
      randomUUID(),
      input.kind,
      input.pageId,
      input.pageVersion,
      input.triggerDocumentId,
      input.triggerVersion,
      input.dedupKey,
      JSON.stringify(input.affectedSources),
      input.nowMs,
      input.now,
      input.now,
    )
    return 'enqueued'
  }

  private kick(): void {
    if (!this.enabled || this.stopped || this.taskLoop) return
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = undefined
    }
    this.taskLoop = new Promise<void>(resolve => setImmediate(resolve))
      .then(() => this.drain())
      .catch(() => undefined)
      .finally(() => {
        this.taskLoop = undefined
        if (this.stopped) return
        this.scheduleNextWake()
      })
  }

  private scheduleNextWake(minDelayMs = 10): void {
    if (this.stopped || this.wakeTimer) return
    if (this.reconcilePending || this.hasPendingEvents()) {
      this.wakeTimer = setTimeout(() => {
        this.wakeTimer = undefined
        this.kick()
      }, minDelayMs)
      this.wakeTimer.unref()
      return
    }
    const next = this.db.prepare(`
      SELECT MIN(available_at) AS at FROM wiki_maintenance_tasks WHERE status = 'pending'
    `).get() as { at: number | null } | undefined
    if (typeof next?.at !== 'number') return
    const delay = Math.max(minDelayMs, next.at - Date.now())
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined
      this.kick()
    }, delay)
    this.wakeTimer.unref()
  }

  private hasActiveChatRuns(): boolean {
    try {
      const row = this.db.prepare(`SELECT 1 AS ok FROM runs WHERE status = 'running' LIMIT 1`).get()
      return row !== undefined
    } catch {
      return false
    }
  }

  private async drain(): Promise<void> {
    if (this.stopped) return
    if (this.hasActiveChatRuns()) {
      this.scheduleNextWake(CHAT_DEFER_MS)
      return
    }

    // Consume at most one small event batch per drain turn so chat and event loop stay responsive.
    if (this.hasPendingEvents()) {
      this.consumeEventBatch(this.maxEventBatchSize)
      if (this.stopped) return
      if (this.hasPendingEvents() || this.reconcilePending || this.hasActiveChatRuns()) {
        this.scheduleNextWake(this.hasActiveChatRuns() ? CHAT_DEFER_MS : 10)
        return
      }
    }

    if (this.reconcilePending) {
      const reconciled = this.reconcileMissingEvents(this.maxEventBatchSize)
      this.reconcilePending = reconciled.hasMore
      if (this.stopped) return
      if (this.reconcilePending || this.hasPendingEvents() || this.hasActiveChatRuns()) {
        this.scheduleNextWake(this.hasActiveChatRuns() ? CHAT_DEFER_MS : 10)
        return
      }
    }

    let processedInBatch = 0
    while (!this.stopped && processedInBatch < this.maxBatchSize) {
      if (this.hasActiveChatRuns()) {
        this.scheduleNextWake(CHAT_DEFER_MS)
        return
      }
      if (this.slot && !this.slot.tryAcquire('w2-maintenance')) {
        this.waitingForSlot = true
        this.scheduleNextWake(CHAT_DEFER_MS)
        return
      }
      this.waitingForSlot = false

      try {
        const now = new Date().toISOString()
        const task = this.db.prepare(`
          UPDATE wiki_maintenance_tasks
          SET status = 'running', attempts = attempts + 1, updated_at = ?
          WHERE id = (
            SELECT id FROM wiki_maintenance_tasks
            WHERE status = 'pending' AND available_at <= ?
            ORDER BY available_at ASC, created_at ASC, id ASC
            LIMIT 1
          )
          RETURNING *
        `).get(now, Date.now()) as unknown as TaskRow | undefined

        if (!task) {
          return
        }

        processedInBatch += 1
        const controller = new AbortController()
        this.activeController = controller
        this.activeTaskId = task.id
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.modelTimeoutMs)])
        try {
          if (task.kind === 'source_revision') {
            await this.processSourceRevision(task, signal)
          } else {
            await this.processRelatedSuggestion(task, signal)
          }
        } catch (error) {
          if (this.stopped) {
            this.requeueTask(task.id, Date.now(), '服务停止，任务已放回队列待重启恢复。')
            return
          }
          if (error instanceof InvalidModelOutputError) {
            this.finishTask(task.id, 'failed', error.message)
          } else if (task.attempts < this.maxAttempts) {
            this.requeueTask(task.id, Date.now() + RETRY_BACKOFF_MS, '模型调用超时或临时失败，准备重试。')
          } else {
            const message = isTimeoutReason(error, signal)
              ? '模型调用超时，未写入草稿，请重试巡检或人工处理。'
              : '模型调用失败，未写入草稿，请重试巡检或人工处理。'
            this.finishTask(task.id, 'failed', message)
          }
        } finally {
          this.activeController = undefined
          this.activeTaskId = null
        }
      } finally {
        this.slot?.release('w2-maintenance')
      }
    }
  }

  /** Bound waiting on ModelClient even if the client ignores AbortSignal. */
  private callModelBounded(model: ModelClient, request: ModelRequest, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted || this.stopped) {
      return Promise.reject(signal.reason ?? new Error('maintenance aborted'))
    }
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new Error('maintenance aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      model.generate(request, signal).then(
        value => {
          signal.removeEventListener('abort', onAbort)
          if (signal.aborted || this.stopped) {
            reject(signal.reason ?? new Error('maintenance aborted'))
            return
          }
          resolve(value)
        },
        err => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
  }

  private requeueTask(id: string, availableAt: number, reason: string): void {
    const now = new Date().toISOString()
    this.db.prepare(`
      UPDATE wiki_maintenance_tasks
      SET status = 'pending', available_at = ?, reason = ?, updated_at = ?
      WHERE id = ? AND status = 'running'
    `).run(availableAt, reason, now, id)
  }

  private finishTask(
    id: string,
    status: 'done' | 'failed' | 'manual_required',
    reason: string,
    extra?: { draftId?: string | null; conflicts?: string[]; affectedSources?: AffectedSourceRef[] },
  ): void {
    const now = new Date().toISOString()
    this.db.prepare(`
      UPDATE wiki_maintenance_tasks
      SET status = ?,
          reason = ?,
          draft_id = COALESCE(?, draft_id),
          conflicts_json = COALESCE(?, conflicts_json),
          affected_sources_json = COALESCE(?, affected_sources_json),
          updated_at = ?,
          finished_at = ?
      WHERE id = ?
    `).run(
      status,
      reason,
      extra?.draftId ?? null,
      extra?.conflicts ? JSON.stringify(extra.conflicts) : null,
      extra?.affectedSources ? JSON.stringify(extra.affectedSources) : null,
      now,
      now,
      id,
    )
  }

  private inspectSourceRevisionSources(page: PublishedScenarioPage): InspectedRevisionSources {
    const unaffectedSources: Array<{ oldOrdinal: number; source: EligibleScenarioSource }> = []
    const affectedOldSources: Array<{
      oldOrdinal: number
      source: WikiSource
      oldPassage: PassageRow | null
      newVersion: string
    }> = []
    const affectedDocPassages = new Map<string, { version: string; passages: EligibleScenarioSource[] }>()
    const manualReasons: string[] = []
    const manualConflicts: string[] = []
    const addManual = (reason: string, conflict?: string) => {
      if (!manualReasons.includes(reason)) manualReasons.push(reason)
      if (conflict && !manualConflicts.includes(conflict)) manualConflicts.push(conflict)
    }

    let expectedScopeKey: string | null = null
    let expectedScopeLabel: string | null = null

    for (let index = 0; index < page.sources.length; index += 1) {
      const source = page.sources[index]!
      const oldOrdinal = index + 1
      const currentPassage = this.loadActiveReviewedPassage(source)
      if (currentPassage) {
        const key = canonicalScopeKey(currentPassage.scope)
        if (!key) {
          addManual(`未受影响来源 ${source.documentId} 缺少明确适用范围，需人工处理。`)
          continue
        }
        if (expectedScopeKey === null) {
          expectedScopeKey = key
          expectedScopeLabel = formatScopeLabel(currentPassage.scope)
        } else if (expectedScopeKey !== key) {
          addManual('页面原有来源适用范围不一致，需人工处理。')
          continue
        }
        unaffectedSources.push({ oldOrdinal, source: currentPassage })
        continue
      }

      const oldPassage = this.loadHistoricalPassage(source)
      if (expectedScopeKey === null && oldPassage?.scopeJson) {
        const oldScope = decodeScope(oldPassage.scopeJson)
        expectedScopeKey = canonicalScopeKey(oldScope)
        expectedScopeLabel = formatScopeLabel(oldScope)
      }

      const activeDoc = this.loadCurrentSharedPolicyDoc(source.documentId)
      if (!activeDoc || activeDoc.withdrawn !== 0) {
        addManual(
          '来源文档已撤回，此页已暂停用于问答，请人工核对并处理。',
          `来源文档 ${source.documentId}（原版本 ${source.version}）已撤回。`,
        )
        continue
      }
      if (activeDoc.status !== 'reviewed') {
        addManual(
          `来源文档 ${source.documentId}@${activeDoc.version} 当前非已审核状态，无法自动更新场景页，请人工处理。`,
          `来源文档 ${source.documentId}@${activeDoc.version} 为待核样例，不可作为正式场景依据。`,
        )
        continue
      }

      const newScope = activeDoc.scopeJson ? decodeScope(activeDoc.scopeJson) : undefined
      const newScopeKey = canonicalScopeKey(newScope)
      if (!newScopeKey || (expectedScopeKey !== null && newScopeKey !== expectedScopeKey)) {
        addManual(
          '来源文档适用范围已变更或缺失，与当前场景范围不一致，请人工处理。',
          `来源文档 ${source.documentId}@${activeDoc.version} 适用范围与场景不一致。`,
        )
        continue
      }
      if (expectedScopeKey === null) {
        expectedScopeKey = newScopeKey
        expectedScopeLabel = formatScopeLabel(newScope)
      }

      if (!affectedDocPassages.has(source.documentId)) {
        const usable = this.loadUsableDocumentPassages(source.documentId, activeDoc.version)
        if (!usable.length) {
          addManual(`新版来源文档 ${source.documentId}@${activeDoc.version} 缺少可用实质正文，请人工处理。`)
          continue
        }
        if (usable.length > MAX_CANDIDATE_PASSAGES_PER_DOC) {
          addManual(
            `新版来源文档 ${source.documentId}@${activeDoc.version} 包含 ${usable.length} 段可用正文，超过自动维护单次最多检查 ${MAX_CANDIDATE_PASSAGES_PER_DOC} 段的上限，请人工核对修订。`,
            `来源文档 ${source.documentId}@${activeDoc.version} 正文共 ${usable.length} 段，需人工选择对应片段。`,
          )
          continue
        }
        affectedDocPassages.set(source.documentId, { version: activeDoc.version, passages: usable })
      }
      affectedOldSources.push({ oldOrdinal, source, oldPassage, newVersion: activeDoc.version })
    }

    if (manualReasons.length > 0) {
      return { kind: 'manual', reason: manualReasons.join('；'), conflicts: manualConflicts }
    }
    if (!affectedOldSources.length) {
      return { kind: 'done', reason: '来源均已为现行有效版本，无需修订。' }
    }
    if (!expectedScopeKey || !expectedScopeLabel) {
      return { kind: 'manual', reason: '无法确定场景页的明确适用范围，请人工处理。', conflicts: [] }
    }
    if (unaffectedSources.length + affectedDocPassages.size > MAX_SCENARIO_SOURCES) {
      return {
        kind: 'manual',
        reason: `更新后的来源片段数超过 ${MAX_SCENARIO_SOURCES} 段上限，请人工拆分或精简。`,
        conflicts: [],
      }
    }

    return {
      kind: 'ready',
      expectedScopeKey,
      expectedScopeLabel,
      unaffectedSources,
      affectedOldSources,
      affectedDocPassages,
    }
  }

  private async processSourceRevision(task: TaskRow, signal: AbortSignal): Promise<void> {
    const page = this.loadPublishedScenarioById(task.page_id)
    if (!page || page.version !== task.page_version) {
      this.finishTask(task.id, 'done', '页面已更新或撤回，跳过旧版维护任务。')
      return
    }

    if (this.wiki.findDraftOrHistoryState(page.id).kind === 'pending') {
      this.finishTask(
        task.id,
        'manual_required',
        '该页面已有待审核草稿，已跳过自动生成以免覆盖人工修改，请先处理现有草稿。',
      )
      return
    }

    let parsedBody: ReturnType<typeof parseStructuredScenarioLines>
    try {
      parsedBody = parseStructuredScenarioLines(page.body)
    } catch {
      this.finishTask(task.id, 'manual_required', '当前页面正文不符合结构化场景格式，需人工修订。')
      return
    }

    const inspected = this.inspectSourceRevisionSources(page)
    if (inspected.kind === 'done') {
      this.finishTask(task.id, 'done', inspected.reason)
      return
    }
    if (inspected.kind === 'manual') {
      this.finishTask(task.id, 'manual_required', inspected.reason, { conflicts: inspected.conflicts })
      return
    }

    const model = this.getModel()
    if (!model) {
      this.finishTask(task.id, 'manual_required', '未配置模型，无法自动生成维护建议，请人工处理。')
      return
    }

    const { expectedScopeLabel, unaffectedSources, affectedOldSources, affectedDocPassages } = inspected
    const unaffectedOrdinals = new Set(unaffectedSources.map(u => u.oldOrdinal))
    const affectedOrdinals = new Set(affectedOldSources.map(a => a.oldOrdinal))
    const ordinalToDocId = new Map<number, string>(page.sources.map((src, idx) => [idx + 1, src.documentId]))

    const retainedVerifiedOld = parsedBody.verifiedItems.filter(item => unaffectedOrdinals.has(item.ordinal))
    const retainedExceptionsOld = parsedBody.exceptions.filter(item => unaffectedOrdinals.has(item.ordinal))
    const affectedVerifiedOld = parsedBody.verifiedItems.filter(item => affectedOrdinals.has(item.ordinal))
    const affectedExceptionsOld = parsedBody.exceptions.filter(item => affectedOrdinals.has(item.ordinal))

    const candidateMap = new Map<string, EligibleScenarioSource>()
    const replacementCandidates: Array<{
      candidateId: string
      documentId: string
      version: string
      passageId: string
      title: string
      section: string
      text: string
    }> = []
    let candidateSeq = 0
    for (const { passages } of affectedDocPassages.values()) {
      for (const passage of passages) {
        candidateSeq += 1
        const candidateId = `C${candidateSeq}`
        candidateMap.set(candidateId, passage)
        replacementCandidates.push({
          candidateId,
          documentId: passage.documentId,
          version: passage.version,
          passageId: passage.passageId,
          title: passage.title,
          section: passage.section,
          text: passage.text,
        })
      }
    }

    const modelInput = JSON.stringify({
      task: 'incremental_source_revision',
      pageId: page.id,
      pageTitle: page.title,
      scope: expectedScopeLabel,
      unaffectedSources: unaffectedSources.map((entry, idx) => ({
        refId: `U${idx + 1}`,
        oldOrdinal: `S${entry.oldOrdinal}`,
        title: entry.source.title,
        section: entry.source.section,
        text: entry.source.text,
      })),
      affectedOldSources: affectedOldSources.map(entry => ({
        oldOrdinal: `S${entry.oldOrdinal}`,
        documentId: entry.source.documentId,
        oldVersion: entry.source.version,
        oldPassageId: entry.source.passageId,
        newVersion: entry.newVersion,
        oldSection: entry.oldPassage?.section ?? '',
        oldText: entry.oldPassage?.text ?? '',
        oldVerifiedItems: affectedVerifiedOld
          .filter(item => item.ordinal === entry.oldOrdinal)
          .map(item => ({ statement: item.statement, quote: item.quote })),
        oldExceptions: affectedExceptionsOld
          .filter(item => item.ordinal === entry.oldOrdinal)
          .map(item => ({ statement: item.statement, quote: item.quote })),
      })),
      replacementCandidates,
    })

    if (modelInput.length > MAX_MODEL_INPUT_CHARS) {
      this.finishTask(task.id, 'manual_required', '新版来源内容过长，超出自动维护上下文限制，请人工修订。')
      return
    }

    const raw = await this.callModelBounded(model, {
      instructions: SOURCE_REVISION_INSTRUCTIONS,
      schema: SOURCE_REVISION_SCHEMA,
      input: modelInput,
      reasoningEffort: 'medium',
    }, signal)

    const parsed = validateSourceRevisionOutput(raw, candidateMap, unaffectedSources.length)
    if (parsed.needsManual) {
      this.finishTask(
        task.id,
        'manual_required',
        parsed.manualReason || '模型建议人工核对此次原文变更。',
        { conflicts: [...parsed.conflicts.map(c => c.description), ...parsed.unknowns] },
      )
      return
    }

    const selectedByDoc = new Map<string, Array<{ candidateId: string; source: EligibleScenarioSource }>>()
    for (const candidateId of parsed.selectedCandidates) {
      const candidate = candidateMap.get(candidateId)!
      const list = selectedByDoc.get(candidate.documentId) ?? []
      list.push({ candidateId, source: candidate })
      selectedByDoc.set(candidate.documentId, list)
    }
    for (const docId of affectedDocPassages.keys()) {
      if (!selectedByDoc.get(docId)?.length) {
        throw new InvalidModelOutputError(`模型未为受影响文档 ${docId} 选择新版原文片段，未写入草稿。`)
      }
    }

    const newSources: EligibleScenarioSource[] = []
    const oldToNewOrdinal = new Map<number, number>()
    const refToNewOrdinal = new Map<string, number>()
    const pushSource = (source: EligibleScenarioSource): number => {
      const key = `${source.documentId}\0${source.version}\0${source.passageId}`
      const existingIndex = newSources.findIndex(
        item => `${item.documentId}\0${item.version}\0${item.passageId}` === key,
      )
      if (existingIndex >= 0) return existingIndex + 1
      newSources.push(source)
      return newSources.length
    }

    const insertedAffectedDocs = new Set<string>()
    let unaffectedCounter = 0
    for (let index = 0; index < page.sources.length; index += 1) {
      const oldOrdinal = index + 1
      const unaffected = unaffectedSources.find(entry => entry.oldOrdinal === oldOrdinal)
      if (unaffected) {
        unaffectedCounter += 1
        const nextOrd = pushSource(unaffected.source)
        oldToNewOrdinal.set(oldOrdinal, nextOrd)
        refToNewOrdinal.set(`U${unaffectedCounter}`, nextOrd)
      } else {
        const docId = page.sources[index]!.documentId
        if (!insertedAffectedDocs.has(docId)) {
          insertedAffectedDocs.add(docId)
          for (const chosen of selectedByDoc.get(docId) ?? []) {
            const nextOrd = pushSource(chosen.source)
            refToNewOrdinal.set(chosen.candidateId, nextOrd)
          }
        }
      }
    }

    if (!newSources.length || newSources.length > MAX_SCENARIO_SOURCES) {
      this.finishTask(
        task.id,
        'manual_required',
        `更新后的来源片段数（${newSources.length} 段）不符合 1 至 ${MAX_SCENARIO_SOURCES} 段要求，请人工处理。`,
      )
      return
    }

    const retainedVerified: StructuredScenarioItem[] = retainedVerifiedOld.map(item => ({
      ordinal: oldToNewOrdinal.get(item.ordinal)!,
      statement: item.statement,
      quote: item.quote,
    }))
    const retainedExceptions: StructuredScenarioItem[] = retainedExceptionsOld.map(item => ({
      ordinal: oldToNewOrdinal.get(item.ordinal)!,
      statement: item.statement,
      quote: item.quote,
    }))
    const toOldAffected = (items: readonly StructuredScenarioItem[]): OldAffectedItem[] =>
      items.map(item => ({
        documentId: ordinalToDocId.get(item.ordinal)!,
        statement: item.statement,
        quote: item.quote,
      }))

    const addedVerified = preserveSurvivingHumanItems({
      oldItems: toOldAffected(affectedVerifiedOld),
      selectedByDoc,
      refToNewOrdinal,
      modelItems: parsed.updatedVerifiedItems.map(item => ({
        ordinal: refToNewOrdinal.get(item.candidateId)!,
        statement: item.statement,
        quote: item.quote,
      })),
    })
    const addedExceptions = preserveSurvivingHumanItems({
      oldItems: toOldAffected(affectedExceptionsOld),
      selectedByDoc,
      refToNewOrdinal,
      modelItems: parsed.updatedExceptions.map(item => ({
        ordinal: refToNewOrdinal.get(item.candidateId)!,
        statement: item.statement,
        quote: item.quote,
      })),
    })

    // Preserve ALL existing notices; flag any notice that referenced a changed source for manual review.
    const retainedNotices: string[] = []
    const unresolvedNotices: string[] = []
    for (const line of parsedBody.conflictsAndUnknowns) {
      const remapped = remapNoticeLine(line, oldToNewOrdinal, affectedOrdinals)
      retainedNotices.push(remapped.text)
      if (remapped.unresolved) unresolvedNotices.push(remapped.text)
    }

    const addedConflicts: ScenarioConflictNotice[] = parsed.conflicts.map(conflict => ({
      description: conflict.description,
      ordinals: conflict.sources
        .map(ref => refToNewOrdinal.get(ref))
        .filter((ord): ord is number => ord !== undefined),
    }))

    const nextPage: WikiPage = {
      id: page.id,
      kind: 'scenario',
      title: page.title,
      body: assembleIncrementalScenarioBody({
        scopeLabel: expectedScopeLabel,
        retainedVerified,
        addedVerified,
        retainedExceptions,
        addedExceptions,
        retainedNotices,
        addedConflicts,
        addedUnknowns: parsed.unknowns,
      }),
      aliases: [...page.aliases],
      links: [...page.links],
      sources: newSources.map(({ documentId, version, passageId }) => ({ documentId, version, passageId })),
    }

    const updatedAffected: AffectedSourceRef[] = affectedOldSources.map(old => {
      const firstChosen = selectedByDoc.get(old.source.documentId)?.[0]?.source
      return {
        documentId: old.source.documentId,
        version: firstChosen?.version ?? old.newVersion,
        passageId: firstChosen?.passageId,
        oldVersion: old.source.version,
        oldPassageId: old.source.passageId,
        title: firstChosen?.title,
        section: firstChosen?.section,
        changeType: 'replaced',
      }
    })

    this.verifyAndProposeDraft({
      task,
      page,
      nextPage,
      expectedSources: newSources,
      expectedDocVersions: new Map([...affectedDocPassages].map(([docId, info]) => [docId, info.version])),
      requireNonStale: false,
      signal,
      doneReason: '已生成增量修订草稿，保留了未受影响的人工编辑，等待人工审核。',
      conflicts: [...unresolvedNotices, ...parsed.conflicts.map(c => c.description), ...parsed.unknowns],
      affectedSources: updatedAffected,
    })
  }

  private async processRelatedSuggestion(task: TaskRow, signal: AbortSignal): Promise<void> {
    const page = this.loadPublishedScenarioById(task.page_id)
    if (!page || page.version !== task.page_version) {
      this.finishTask(task.id, 'done', '页面已更新或失效，跳过新增资料关联建议。')
      return
    }
    if (page.sources.some(s => s.documentId === task.trigger_document_id)) {
      this.finishTask(task.id, 'done', '该资料已在页面现有引用中，无需重复建议。')
      return
    }
    if (this.wiki.findDraftOrHistoryState(page.id).kind === 'pending') {
      this.finishTask(
        task.id,
        'manual_required',
        '发现同范围新增资料，但该页面已有待审核草稿，已跳过自动生成以免覆盖，请先处理现有草稿。',
      )
      return
    }

    let existingResolved: { resolved: EligibleScenarioSource[]; scopeKey: string; scopeLabel: string }
    try {
      existingResolved = resolveEligibleScenarioSources(this.db, page.sources)
    } catch {
      this.finishTask(task.id, 'done', '页面现有来源已失效，跳过新增资料关联建议。')
      return
    }

    const activeDoc = this.loadCurrentSharedPolicyDoc(task.trigger_document_id)
    if (!activeDoc || activeDoc.withdrawn !== 0 || activeDoc.status !== 'reviewed' || activeDoc.version !== task.trigger_version) {
      this.finishTask(task.id, 'done', '新增资料已更新或撤回，跳过旧版本关联建议。')
      if (activeDoc && activeDoc.withdrawn === 0 && activeDoc.version !== task.trigger_version) {
        this.reconcilePending = true
      }
      return
    }

    const docScopeKey = canonicalScopeKey(activeDoc.scopeJson ? decodeScope(activeDoc.scopeJson) : undefined)
    if (!docScopeKey || docScopeKey !== existingResolved.scopeKey) {
      this.finishTask(task.id, 'done', '新增资料适用范围与当前场景不一致，跳过关联建议。')
      return
    }

    const docPassages = this.loadUsableDocumentPassages(activeDoc.documentId, activeDoc.version)
    if (!docPassages.length) {
      this.finishTask(task.id, 'done', '新增资料缺少可用实质正文，跳过关联建议。')
      return
    }
    if (docPassages.length > MAX_CANDIDATE_PASSAGES_PER_DOC) {
      this.finishTask(
        task.id,
        'manual_required',
        `新增资料 ${activeDoc.documentId}@${activeDoc.version} 包含 ${docPassages.length} 段可用正文，超过自动关联单次最多检查 ${MAX_CANDIDATE_PASSAGES_PER_DOC} 段的上限，请人工评估关联。`,
        { conflicts: [`长文档 ${activeDoc.title}（${activeDoc.documentId}@${activeDoc.version}）共 ${docPassages.length} 段，需人工核对。`] },
      )
      return
    }

    let parsedBody: ReturnType<typeof parseStructuredScenarioLines>
    try {
      parsedBody = parseStructuredScenarioLines(page.body)
    } catch {
      this.finishTask(task.id, 'manual_required', '当前页面正文不符合结构化场景格式，需人工评估新增资料关联。')
      return
    }

    const model = this.getModel()
    if (!model) {
      this.finishTask(task.id, 'manual_required', '未配置模型，无法自动判断新增资料语义关联，请人工评估。')
      return
    }

    const candidateMap = new Map<string, EligibleScenarioSource>()
    const newDocumentPassages = docPassages.map((passage, idx) => {
      const candidateId = `C${idx + 1}`
      candidateMap.set(candidateId, passage)
      return {
        candidateId,
        documentId: passage.documentId,
        version: passage.version,
        passageId: passage.passageId,
        title: passage.title,
        section: passage.section,
        text: passage.text,
      }
    })

    const modelInput = JSON.stringify({
      task: 'related_document_suggestion',
      pageId: page.id,
      pageTitle: page.title,
      aliases: page.aliases,
      scope: existingResolved.scopeLabel,
      currentBody: page.body,
      existingSources: existingResolved.resolved.map((source, idx) => ({
        refId: `U${idx + 1}`,
        ordinal: `S${idx + 1}`,
        title: source.title,
        section: source.section,
        text: source.text,
      })),
      newDocument: {
        documentId: activeDoc.documentId,
        version: activeDoc.version,
        title: activeDoc.title,
      },
      newDocumentPassages,
    })

    if (modelInput.length > MAX_MODEL_INPUT_CHARS) {
      this.finishTask(task.id, 'manual_required', '新增资料内容过长，超出语义关联检查限制，请人工评估。')
      return
    }

    const raw = await this.callModelBounded(model, {
      instructions: RELATED_SUGGESTION_INSTRUCTIONS,
      schema: RELATED_SUGGESTION_SCHEMA,
      input: modelInput,
      reasoningEffort: 'medium',
    }, signal)

    const parsed = validateRelatedSuggestionOutput(raw, candidateMap, existingResolved.resolved.length)
    if (!parsed.relevant) {
      this.finishTask(task.id, 'done', parsed.reason || '模型判断新增资料与当前场景无直接语义关联。')
      return
    }
    if (parsed.manualConflictOnly) {
      if (signal.aborted || this.stopped) {
        throw signal.reason ?? new Error('maintenance aborted')
      }
      const latestPage = this.loadPublishedScenarioById(page.id)
      if (!latestPage || latestPage.version !== page.version) {
        this.finishTask(task.id, 'done', '生成期间页面已发布新版本或撤回，已跳过冲突提醒。')
        return
      }
      if (latestPage.sources.some(s => s.documentId === activeDoc.documentId)) {
        this.finishTask(task.id, 'done', '生成期间该资料已纳入页面现有引用，已跳过冲突提醒。')
        return
      }
      if (latestPage.sources.some(s => !this.isSourceCurrentReviewedPolicy(s))) {
        this.finishTask(task.id, 'done', '生成期间页面已失效，已跳过新增资料冲突提醒。')
        return
      }
      if (this.wiki.findDraftOrHistoryState(page.id).kind === 'pending') {
        this.finishTask(task.id, 'manual_required', '生成期间该页面出现了待审核草稿，已取消自动处理以免覆盖。')
        return
      }
      let verifiedExisting: { resolved: EligibleScenarioSource[]; scopeKey: string; scopeLabel: string }
      try {
        verifiedExisting = resolveEligibleScenarioSources(this.db, latestPage.sources)
      } catch {
        this.finishTask(task.id, 'done', '生成期间页面现有来源已失效，已跳过新增资料冲突提醒。')
        return
      }
      if (
        verifiedExisting.scopeKey !== existingResolved.scopeKey
        || !sourcesSnapshotEqual(existingResolved.resolved, verifiedExisting.resolved)
      ) {
        this.finishTask(task.id, 'done', '生成期间页面现有来源内容或范围已变更，已跳过新增资料冲突提醒。')
        return
      }
      const currentDoc = this.loadCurrentSharedPolicyDoc(activeDoc.documentId)
      if (
        !currentDoc
        || currentDoc.withdrawn !== 0
        || currentDoc.status !== 'reviewed'
        || currentDoc.version !== activeDoc.version
      ) {
        this.finishTask(task.id, 'done', '生成期间新增资料已更新或撤回，已跳过旧版本冲突提醒。')
        if (currentDoc && currentDoc.withdrawn === 0 && currentDoc.version !== activeDoc.version) {
          this.reconcilePending = true
        }
        return
      }
      const currentDocScopeKey = canonicalScopeKey(currentDoc.scopeJson ? decodeScope(currentDoc.scopeJson) : undefined)
      if (!currentDocScopeKey || currentDocScopeKey !== verifiedExisting.scopeKey) {
        this.finishTask(task.id, 'done', '生成期间新增资料适用范围已变更，已跳过冲突提醒。')
        return
      }
      const referencedCandidateIds = [...new Set(
        parsed.conflicts.flatMap(conflict => conflict.sources.filter(ref => candidateMap.has(ref))),
      )]
      const referencedCandidates = referencedCandidateIds.map(id => candidateMap.get(id)!)
      if (!referencedCandidates.length) {
        throw new InvalidModelOutputError('模型返回的冲突未引用有效的新增候选片段，未写入草稿。')
      }
      const currentDocPassages = this.loadUsableDocumentPassages(activeDoc.documentId, activeDoc.version)
      const currentCandidateByPassage = new Map(currentDocPassages.map(p => [p.passageId, p]))
      const verifiedCandidates: EligibleScenarioSource[] = []
      for (const candidate of referencedCandidates) {
        const latestCandidate = currentCandidateByPassage.get(candidate.passageId)
        if (!latestCandidate || canonicalScopeKey(latestCandidate.scope) !== verifiedExisting.scopeKey) {
          this.finishTask(task.id, 'done', '生成期间新增资料候选片段已失效或范围变更，已跳过冲突提醒。')
          return
        }
        verifiedCandidates.push(latestCandidate)
      }
      if (!sourcesSnapshotEqual(referencedCandidates, verifiedCandidates)) {
        this.finishTask(task.id, 'done', '生成期间新增资料候选片段内容已变更，已跳过冲突提醒。')
        return
      }

      const manualConflicts = [
        ...parsed.conflicts.map(conflict => {
          const refLabels = conflict.sources.map(ref => {
            const cand = candidateMap.get(ref)
            if (cand) return `${ref}（${cand.documentId}@${cand.version}#${cand.passageId}）`
            const match = /^U([1-9]\d*)$/u.exec(ref)
            const existing = match ? verifiedExisting.resolved[Number(match[1]) - 1] : undefined
            if (existing) return `${ref}（${existing.documentId}@${existing.version}#${existing.passageId}）`
            return ref
          })
          return `【模型提示·未核验冲突】${conflict.description}（涉及：${refLabels.join('、')}）`
        }),
        ...parsed.unknowns.map(unknown => `【模型提示·未核验待确认】${unknown}`),
      ]
      this.finishTask(
        task.id,
        'manual_required',
        parsed.reason || '模型提示新增资料与现有场景页可能存在冲突（未生成草稿），请人工核对。',
        {
          conflicts: manualConflicts,
          affectedSources: verifiedCandidates.map(src => ({
            documentId: src.documentId,
            version: src.version,
            passageId: src.passageId,
            title: src.title,
            section: src.section,
            changeType: 'added',
          })),
        },
      )
      return
    }
    if (
      !parsed.selectedCandidates.length
      || (!parsed.addedVerifiedItems.length && !parsed.addedExceptions.length && !parsed.conflicts.length)
    ) {
      this.finishTask(
        task.id,
        'manual_required',
        parsed.reason || '模型判断新增资料存在语义关联，但未给出可核验摘句，请人工核对。',
      )
      return
    }

    const chosenSources = parsed.selectedCandidates.map(id => candidateMap.get(id)!)
    if (existingResolved.resolved.length + chosenSources.length > MAX_SCENARIO_SOURCES) {
      this.finishTask(
        task.id,
        'manual_required',
        `发现同范围语义关联新资料，但合并后来源片段超过 ${MAX_SCENARIO_SOURCES} 段上限，请人工评估是否替换或拆分。`,
        { conflicts: [parsed.reason || `关联文档 ${activeDoc.title}（${activeDoc.documentId}@${activeDoc.version}）`] },
      )
      return
    }

    const refToNewOrdinal = new Map<string, number>()
    existingResolved.resolved.forEach((_src, idx) => {
      refToNewOrdinal.set(`U${idx + 1}`, idx + 1)
    })
    const allSources: EligibleScenarioSource[] = [...existingResolved.resolved]
    for (const candidateId of parsed.selectedCandidates) {
      const candidate = candidateMap.get(candidateId)!
      allSources.push(candidate)
      refToNewOrdinal.set(candidateId, allSources.length)
    }

    const nextPage: WikiPage = {
      id: page.id,
      kind: 'scenario',
      title: page.title,
      body: assembleIncrementalScenarioBody({
        scopeLabel: existingResolved.scopeLabel,
        retainedVerified: parsedBody.verifiedItems,
        addedVerified: parsed.addedVerifiedItems.map(item => ({
          ordinal: refToNewOrdinal.get(item.candidateId)!,
          statement: item.statement,
          quote: item.quote,
        })),
        retainedExceptions: parsedBody.exceptions,
        addedExceptions: parsed.addedExceptions.map(item => ({
          ordinal: refToNewOrdinal.get(item.candidateId)!,
          statement: item.statement,
          quote: item.quote,
        })),
        retainedNotices: parsedBody.conflictsAndUnknowns,
        addedConflicts: parsed.conflicts.map(conflict => ({
          description: conflict.description,
          ordinals: conflict.sources
            .map(ref => refToNewOrdinal.get(ref))
            .filter((ord): ord is number => ord !== undefined),
        })),
        addedUnknowns: parsed.unknowns,
      }),
      aliases: [...page.aliases],
      links: [...page.links],
      sources: allSources.map(({ documentId, version, passageId }) => ({ documentId, version, passageId })),
    }

    this.verifyAndProposeDraft({
      task,
      page,
      nextPage,
      expectedSources: allSources,
      expectedDocVersions: new Map([[activeDoc.documentId, activeDoc.version]]),
      requireNonStale: true,
      signal,
      doneReason: parsed.reason || '发现同范围语义关联新资料，已生成增量建议草稿等待人工审核。',
      conflicts: [...parsed.conflicts.map(c => c.description), ...parsed.unknowns],
      affectedSources: chosenSources.map(src => ({
        documentId: src.documentId,
        version: src.version,
        passageId: src.passageId,
        title: src.title,
        section: src.section,
        changeType: 'added',
      })),
    })
  }

  private verifyAndProposeDraft(input: {
    task: TaskRow
    page: PublishedScenarioPage
    nextPage: WikiPage
    expectedSources: EligibleScenarioSource[]
    expectedDocVersions: ReadonlyMap<string, string>
    requireNonStale: boolean
    signal: AbortSignal
    doneReason: string
    conflicts: string[]
    affectedSources: AffectedSourceRef[]
  }): void {
    if (input.signal.aborted || this.stopped) {
      throw input.signal.reason ?? new Error('maintenance aborted')
    }

    const latestPage = this.loadPublishedScenarioById(input.page.id)
    if (!latestPage || latestPage.version !== input.page.version) {
      this.finishTask(input.task.id, 'done', '生成期间页面已发布新版本或撤回，已取消写入。')
      return
    }
    if (input.requireNonStale && latestPage.sources.some(s => !this.isSourceCurrentReviewedPolicy(s))) {
      this.finishTask(input.task.id, 'done', '生成期间页面已失效，已取消写入关联建议草稿。')
      return
    }
    if (this.wiki.findDraftOrHistoryState(input.page.id).kind === 'pending') {
      this.finishTask(input.task.id, 'manual_required', '生成期间该页面出现了待审核草稿，已取消自动写入以免覆盖。')
      return
    }

    let verifiedSources: { resolved: EligibleScenarioSource[]; scopeKey: string; scopeLabel: string }
    try {
      verifiedSources = resolveEligibleScenarioSources(this.db, input.nextPage.sources)
    } catch {
      this.finishTask(input.task.id, 'failed', '生成期间原文再次变更或撤回，已取消写入旧版本草稿并重新触发巡检。')
      this.reconcilePending = true
      return
    }
    if (!sourcesSnapshotEqual(input.expectedSources, verifiedSources.resolved)) {
      this.finishTask(input.task.id, 'failed', '生成期间原文内容或范围再次变更，已取消写入旧版本草稿并重新触发巡检。')
      this.reconcilePending = true
      return
    }

    for (const [docId, expectedVersion] of input.expectedDocVersions) {
      const currentDoc = this.loadCurrentSharedPolicyDoc(docId)
      if (!currentDoc || currentDoc.withdrawn !== 0 || currentDoc.version !== expectedVersion) {
        this.finishTask(input.task.id, 'failed', '生成期间原文再次换版，已取消写入旧版本草稿并重新触发巡检。')
        this.reconcilePending = true
        return
      }
    }

    try {
      validateStructuredScenarioPage(this.db, input.nextPage)
    } catch (error) {
      const msg = error instanceof Error ? error.message : '维护草稿未通过结构化校验。'
      this.finishTask(input.task.id, 'failed', msg)
      return
    }

    const draft = this.wiki.propose(input.nextPage, MAINTENANCE_ACTOR)
    this.finishTask(input.task.id, 'done', input.doneReason, {
      draftId: draft.id,
      conflicts: input.conflicts,
      affectedSources: input.affectedSources,
    })
  }

  /** Indexed reverse dependency lookup via wiki_sources(document_id) JOIN wiki_pages(current_version). */
  private findStructuredScenariosCitingDocument(documentId: string): string[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT s.page_id AS pageId
      FROM wiki_sources s
      JOIN wiki_pages p
        ON p.page_id = s.page_id
       AND p.current_version = s.version
      JOIN wiki_page_versions v
        ON v.page_id = p.page_id
       AND v.version = p.current_version
      WHERE s.document_id = ?
        AND p.current_version IS NOT NULL
        AND v.kind = 'scenario'
        AND s.page_id LIKE 'scenario-src-%'
      ORDER BY s.page_id ASC
    `).all(documentId) as Array<{ pageId: string }>
    return rows.map(row => row.pageId)
  }

  /** SQL stale structured scenario discovery for periodic missing-event reconciliation. */
  private findStaleStructuredScenarioIds(afterPageId: string | null = null, limit?: number): string[] {
    const baseSql = `
      SELECT DISTINCT s.page_id AS pageId
      FROM wiki_pages p
      JOIN wiki_page_versions v
        ON v.page_id = p.page_id
       AND v.version = p.current_version
      JOIN wiki_sources s
        ON s.page_id = p.page_id
       AND s.version = p.current_version
      LEFT JOIN knowledge_documents d
        ON d.document_id = s.document_id
       AND d.version = s.source_version
       AND d.active = 1
       AND COALESCE(d.withdrawn, 0) = 0
       AND d.owner_session IS NULL
       AND d.category = 'policy'
       AND d.status = 'reviewed'
      WHERE p.current_version IS NOT NULL
        AND v.kind = 'scenario'
        AND p.page_id LIKE 'scenario-src-%'
        AND d.document_id IS NULL`
    let rows: Array<{ pageId: string }>
    if (afterPageId && limit !== undefined) {
      rows = this.db.prepare(`${baseSql} AND s.page_id > ? ORDER BY s.page_id ASC LIMIT ?`).all(afterPageId, limit) as Array<{ pageId: string }>
    } else if (afterPageId) {
      rows = this.db.prepare(`${baseSql} AND s.page_id > ? ORDER BY s.page_id ASC`).all(afterPageId) as Array<{ pageId: string }>
    } else if (limit !== undefined) {
      rows = this.db.prepare(`${baseSql} ORDER BY s.page_id ASC LIMIT ?`).all(limit) as Array<{ pageId: string }>
    } else {
      rows = this.db.prepare(`${baseSql} ORDER BY s.page_id ASC`).all() as Array<{ pageId: string }>
    }
    return rows.map(row => row.pageId)
  }

  private findCandidateScenariosForRelatedDoc(documentId: string, docScopeKey: string): PublishedScenarioPage[] {
    const rows = this.db.prepare(`
      SELECT p.page_id AS pageId
      FROM wiki_pages p
      JOIN wiki_page_versions v
        ON v.page_id = p.page_id
       AND v.version = p.current_version
      WHERE p.current_version IS NOT NULL
        AND v.kind = 'scenario'
        AND p.page_id LIKE 'scenario-src-%'
        AND NOT EXISTS (
          SELECT 1 FROM wiki_sources s
          WHERE s.page_id = p.page_id
            AND s.version = p.current_version
            AND s.document_id = ?
        )
      ORDER BY p.page_id ASC
    `).all(documentId) as Array<{ pageId: string }>

    const matches: PublishedScenarioPage[] = []
    for (const { pageId } of rows) {
      const page = this.loadPublishedScenarioById(pageId)
      if (!page) continue
      if (page.sources.some(s => !this.isSourceCurrentReviewedPolicy(s))) continue
      if (this.pageUniformScopeKey(page) !== docScopeKey) continue
      matches.push(page)
    }
    return matches
  }

  private loadPublishedScenarioById(pageId: string): PublishedScenarioPage | null {
    if (!isStructuredScenarioId(pageId)) return null
    const row = this.db.prepare(`
      SELECT v.page_id AS pageId, v.version, v.title, v.kind, v.body, v.aliases_json AS aliasesJson
      FROM wiki_pages p
      JOIN wiki_page_versions v
        ON v.page_id = p.page_id
       AND v.version = p.current_version
      WHERE p.page_id = ?
        AND p.current_version IS NOT NULL
        AND v.kind = 'scenario'
      LIMIT 1
    `).get(pageId) as {
      pageId: string
      version: number
      title: string
      kind: WikiPage['kind']
      body: string
      aliasesJson: string
    } | undefined

    if (!row) return null

    const sources = this.db.prepare(`
      SELECT document_id AS documentId, source_version AS version, passage_id AS passageId
      FROM wiki_sources
      WHERE page_id = ? AND version = ?
      ORDER BY position ASC
    `).all(row.pageId, row.version) as unknown as WikiSource[]

    const links = (this.db.prepare(`
      SELECT target_page_id AS targetPageId
      FROM wiki_links
      WHERE page_id = ? AND version = ?
      ORDER BY position ASC
    `).all(row.pageId, row.version) as Array<{ targetPageId: string }>).map(l => l.targetPageId)

    return {
      id: row.pageId,
      version: row.version,
      title: row.title,
      kind: row.kind,
      body: row.body,
      aliases: JSON.parse(row.aliasesJson) as string[],
      links,
      sources,
    }
  }

  private isSourceCurrentReviewedPolicy(source: WikiSource): boolean {
    if (!this.knowledge.isCurrent(source.documentId, source.version)) return false
    const hit = this.knowledge.preview(source.documentId, source.version, source.passageId)
    return Boolean(
      hit
      && hit.status === 'reviewed'
      && hit.category === 'policy'
      && hit.visibility !== 'personal'
      && isUsableKnowledgePassage(hit.text),
    )
  }

  private pageUniformScopeKey(page: WikiPage): string | null {
    let scopeKey: string | null = null
    for (const source of page.sources) {
      const hit = this.knowledge.preview(source.documentId, source.version, source.passageId)
      if (!hit) return null
      const key = canonicalScopeKey(hit.scope)
      if (!key) return null
      if (scopeKey === null) scopeKey = key
      else if (scopeKey !== key) return null
    }
    return scopeKey
  }

  private loadCurrentSharedPolicyDoc(documentId: string): DocSummaryRow | null {
    const active = this.db.prepare(`
      SELECT document_id AS documentId, version, title, status, withdrawn, scope_json AS scopeJson
      FROM knowledge_documents
      WHERE document_id = ? AND active = 1 AND owner_session IS NULL AND category = 'policy'
      LIMIT 1
    `).get(documentId) as unknown as DocSummaryRow | undefined
    if (active) return active

    const withdrawn = this.db.prepare(`
      SELECT document_id AS documentId, version, title, status, withdrawn, scope_json AS scopeJson
      FROM knowledge_documents
      WHERE document_id = ? AND withdrawn = 1 AND owner_session IS NULL AND category = 'policy'
      ORDER BY rowid DESC
      LIMIT 1
    `).get(documentId) as unknown as DocSummaryRow | undefined
    return withdrawn ?? null
  }

  private loadCurrentSharedPolicyDocs(): Map<string, DocSummaryRow> {
    const docs = new Map<string, DocSummaryRow>()
    const activeRows = this.db.prepare(`
      SELECT document_id AS documentId, version, title, status, withdrawn, scope_json AS scopeJson
      FROM knowledge_documents
      WHERE active = 1 AND owner_session IS NULL AND category = 'policy'
    `).all() as unknown as DocSummaryRow[]
    for (const row of activeRows) {
      docs.set(row.documentId, row)
    }

    const withdrawnRows = this.db.prepare(`
      SELECT document_id AS documentId, version, title, status, withdrawn, scope_json AS scopeJson
      FROM knowledge_documents
      WHERE withdrawn = 1 AND owner_session IS NULL AND category = 'policy'
      ORDER BY rowid DESC
    `).all() as unknown as DocSummaryRow[]
    for (const row of withdrawnRows) {
      if (!docs.has(row.documentId)) {
        docs.set(row.documentId, row)
      }
    }
    return docs
  }

  private loadActiveReviewedPassage(source: WikiSource): EligibleScenarioSource | null {
    const row = this.db.prepare(`
      SELECT d.document_id AS documentId, d.version, p.passage_id AS passageId,
             d.title, p.section, d.status, d.scope_json AS scopeJson, p.text
      FROM knowledge_passages p
      JOIN knowledge_documents d
        ON d.document_id = p.document_id AND d.version = p.version
      WHERE p.document_id = ?
        AND p.version = ?
        AND p.passage_id = ?
        AND d.active = 1
        AND COALESCE(d.withdrawn, 0) = 0
        AND d.owner_session IS NULL
        AND d.category = 'policy'
        AND d.status = 'reviewed'
      LIMIT 1
    `).get(source.documentId, source.version, source.passageId) as Record<string, SQLOutputValue> | undefined
    if (!row || !isUsableKnowledgePassage(String(row.text))) return null
    return {
      documentId: String(row.documentId),
      version: String(row.version),
      passageId: String(row.passageId),
      title: String(row.title),
      section: String(row.section),
      status: 'reviewed',
      ...(typeof row.scopeJson === 'string' ? { scope: decodeScope(row.scopeJson) as KnowledgeScope } : {}),
      text: String(row.text),
    }
  }

  private loadHistoricalPassage(source: WikiSource): PassageRow | null {
    const row = this.db.prepare(`
      SELECT d.document_id AS documentId, d.version, p.passage_id AS passageId,
             d.title, p.section, d.status, d.scope_json AS scopeJson, p.text
      FROM knowledge_passages p
      JOIN knowledge_documents d
        ON d.document_id = p.document_id AND d.version = p.version
      WHERE p.document_id = ?
        AND p.version = ?
        AND p.passage_id = ?
        AND d.owner_session IS NULL
        AND d.category = 'policy'
      LIMIT 1
    `).get(source.documentId, source.version, source.passageId) as unknown as PassageRow | undefined
    return row ?? null
  }

  private loadUsableDocumentPassages(documentId: string, version: string): EligibleScenarioSource[] {
    const rows = this.db.prepare(`
      SELECT d.document_id AS documentId, d.version, p.passage_id AS passageId,
             d.title, p.section, d.scope_json AS scopeJson, p.text
      FROM knowledge_passages p
      JOIN knowledge_documents d
        ON d.document_id = p.document_id AND d.version = p.version
      WHERE d.document_id = ?
        AND d.version = ?
        AND d.active = 1
        AND COALESCE(d.withdrawn, 0) = 0
        AND d.owner_session IS NULL
        AND d.category = 'policy'
        AND d.status = 'reviewed'
      ORDER BY p.row_id ASC
    `).all(documentId, version) as Record<string, SQLOutputValue>[]

    return rows
      .filter(row => isUsableKnowledgePassage(String(row.text)))
      .map(row => ({
        documentId: String(row.documentId),
        version: String(row.version),
        passageId: String(row.passageId),
        title: String(row.title),
        section: String(row.section),
        status: 'reviewed' as const,
        ...(typeof row.scopeJson === 'string' ? { scope: decodeScope(row.scopeJson) } : {}),
        text: String(row.text),
      }))
  }
}
