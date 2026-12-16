import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { RequestError, type KnowledgeScope } from './contracts.js'
import { writeTransaction } from './database.js'
import { decodeScope, isUsableKnowledgePassage } from './knowledge.js'
import {
  canonicalScopeKey,
  formatScopeLabel,
  formatStructuredScenarioBody,
  isStructuredScenarioId,
  MAX_SCENARIO_SOURCES,
  normalizeQuoteText,
  parseAndValidateStructuredScenarioBody,
  resolveEligibleScenarioSources,
  scenarioPageIdFor,
  type EligibleScenarioSource,
  type StructuredScenarioItem,
} from './wiki-scenario.js'
import type { WikiPage, WikiSource, WikiStore } from './wiki-store.js'

export type CatalogNodeKind = 'directory' | 'topic'
export type CatalogMemberKind = 'wiki_page' | 'source_doc'
export type CatalogLinkEndpointKind = 'node' | 'page'
export type CatalogLinkRelation = 'navigation' | 'basis' | 'prerequisite' | 'supersedes' | 'conflict'
export type CatalogLinkOrigin = 'auto' | 'reviewer'
export type CatalogProposalKind =
  | 'create_topic'
  | 'attach_member'
  | 'create_page_draft'
  | 'link_relation'
  | 'merge_pages'
  | 'update_summary'
export type CatalogProposalStatus = 'pending' | 'approved' | 'rejected' | 'obsolete'
export type CatalogJobMode = 'incremental' | 'weekly_summary'
export type CatalogJobStatus = 'pending' | 'running' | 'done' | 'failed'

export type CatalogNodeView = {
  id: string
  parentId: string | null
  kind: CatalogNodeKind
  title: string
  summary: string
  candidateSummary?: string
  departmentTag?: string
  scopeLabel?: string
  revision: number
  childCount: number
  memberCount: number
}

export type CatalogMemberView = {
  id: string
  nodeId: string
  memberKind: CatalogMemberKind
  pageId?: string
  documentId?: string
  documentVersion?: string
  passageId?: string
  title: string
  purpose: string
  departmentTag?: string
  scopeLabel?: string
}

export type CatalogLinkView = {
  id: string
  sourceKind: CatalogLinkEndpointKind
  sourceId: string
  targetKind: CatalogLinkEndpointKind
  targetId: string
  targetTitle: string
  relationType: CatalogLinkRelation
  origin: CatalogLinkOrigin
  reason: string
  revision: number
  status: 'active' | 'revoked'
  suppressed: boolean
}

export type CatalogLayerView = {
  id: string | null
  parentId: string | null
  title: string
  summary: string
  revision: number
  departmentTag?: string
  children: CatalogNodeView[]
  members: CatalogMemberView[]
  links: CatalogLinkView[]
  nextCursor: string | null
}

export type ProposalEntrySpec = {
  purpose: string
  pageTitle: string
  action: 'attach_existing' | 'create_draft'
  existingPageId?: string
  sources: WikiSource[]
  summary: string
  quotes?: Array<{ sourceIndex: number; statement: string; quote: string }>
}

export type CatalogProposalPayload = {
  parentId?: string | null
  targetNodeId?: string
  existingPageId?: string
  sources?: WikiSource[]
  entries?: ProposalEntrySpec[]
  quotes?: Array<{ sourceIndex: number; statement: string; quote: string }>
  sourceKind?: CatalogLinkEndpointKind
  sourceId?: string
  sourceVersion?: number
  targetKind?: CatalogLinkEndpointKind
  targetId?: string
  targetVersion?: number
  relationType?: CatalogLinkRelation
  sourcePageId?: string
  sourcePageVersion?: number
  targetPageId?: string
  targetPageVersion?: number
}

export type CatalogProposalSourcePreview = {
  documentId: string
  version: string
  passageId: string
  title: string
  section: string
  scopeLabel?: string
  quote: string
  statement?: string
}

export type CatalogProposalEndpointPreview = {
  role: 'source' | 'target' | 'existing_page' | 'target_node' | 'parent_node'
  kind: CatalogLinkEndpointKind
  id: string
  title: string
  version: number
  scopeLabel?: string
  sources: CatalogProposalSourcePreview[]
}

export type CatalogProposalItemPreview = {
  title: string
  purpose: string
  action?: 'attach_existing' | 'create_draft'
  summary?: string
  existingPageId?: string
  existingPageTitle?: string
  existingPageVersion?: number
  sources: CatalogProposalSourcePreview[]
}

export type CatalogProposalEvidence = {
  sources: CatalogProposalSourcePreview[]
  items: CatalogProposalItemPreview[]
  endpoints: CatalogProposalEndpointPreview[]
}

export type CatalogProposalView = {
  id: string
  kind: CatalogProposalKind
  status: CatalogProposalStatus
  revision: number
  nodeId: string | null
  title: string
  purpose: string
  departmentTag?: string
  scopeLabel?: string
  summary: string
  reason: string
  payload: CatalogProposalPayload
  evidence?: CatalogProposalEvidence
  draftId: string | null
  createdNodeId: string | null
  createdLinkId: string | null
  jobId: string | null
  decidedBy: string | null
  decidedAt: string | null
  createdAt: string
  updatedAt: string
}

export type CatalogJobView = {
  id: string
  mode: CatalogJobMode
  nodeId: string | null
  status: CatalogJobStatus
  reason: string | null
  counts: {
    scanned: number
    proposalsCreated: number
    linksCreated: number
    modelCalls: number
  }
  attempts: number
  hasMore: boolean
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export type CatalogProposalDecisionResult = {
  id: string
  status: 'approved' | 'rejected'
  revision: number
  nodeId?: string
  directoryNodeId?: string
  memberId?: string
  linkId?: string
  draftId?: string
  draftIds?: string[]
  pageId?: string
}

type NodeRow = {
  id: string
  parent_id: string | null
  kind: CatalogNodeKind
  title: string
  department_tag: string | null
  scope_json: string | null
  summary: string
  candidate_summary: string | null
  revision: number
  status: 'active' | 'archived'
  created_by: string
  updated_by: string
  created_at: string
  updated_at: string
}

type MemberRow = {
  id: string
  node_id: string
  member_kind: CatalogMemberKind
  page_id: string | null
  document_id: string | null
  document_version: string | null
  passage_id: string | null
  purpose: string
  scope_json: string | null
  department_tag: string | null
  status: 'active' | 'removed'
  created_by: string
  created_at: string
  updated_at: string
}

type DraftMemberRow = {
  id: string
  node_id: string
  page_id: string
  draft_id: string
  purpose: string
  scope_json: string | null
  department_tag: string | null
  created_by: string
  created_at: string
}

type LinkRow = {
  id: string
  source_kind: CatalogLinkEndpointKind
  source_id: string
  target_kind: CatalogLinkEndpointKind
  target_id: string
  relation_type: CatalogLinkRelation
  origin: CatalogLinkOrigin
  scope_json: string | null
  reason: string
  revision: number
  status: 'active' | 'revoked'
  suppressed: number
  created_by: string
  revoked_by: string | null
  revoked_at: string | null
  created_at: string
  updated_at: string
}

type ProposalRow = {
  id: string
  kind: CatalogProposalKind
  status: CatalogProposalStatus
  revision: number
  dedup_key: string
  node_id: string | null
  title: string
  purpose: string
  department_tag: string | null
  scope_json: string | null
  summary: string
  reason: string
  payload_json: string
  draft_id: string | null
  created_node_id: string | null
  created_link_id: string | null
  job_id: string | null
  decided_by: string | null
  decided_at: string | null
  created_at: string
  updated_at: string
}

export type CatalogJobRow = {
  id: string
  mode: CatalogJobMode
  node_id: string | null
  dedup_key: string
  status: CatalogJobStatus
  reason: string | null
  checkpoint_json: string
  scanned_count: number
  proposals_created: number
  links_created: number
  model_calls: number
  attempts: number
  available_at: number
  created_by: string
  created_at: string
  updated_at: string
  finished_at: string | null
}

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i
const VALID_RELATIONS = new Set<CatalogLinkRelation>(['navigation', 'basis', 'prerequisite', 'supersedes', 'conflict'])
const VALID_ENDPOINT_KINDS = new Set<CatalogLinkEndpointKind>(['node', 'page'])

export function hashCatalogKey(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function validateCatalogId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value)) {
    throw new RequestError(400, 'INVALID_INPUT', `${label}格式无效。`)
  }
  return value
}

export function validatePositiveRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RequestError(400, 'INVALID_INPUT', '请提供有效的正整数版本号 revision。')
  }
  return value
}

function optionalTrimmedString(value: unknown, label: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new RequestError(400, 'INVALID_INPUT', `${label}必须是文本。`)
  const trimmed = value.trim()
  if (trimmed.length > maxLen) throw new RequestError(400, 'INVALID_INPUT', `${label}长度不能超过 ${maxLen} 个字符。`)
  return trimmed
}

function makeNodeId(
  kind: CatalogNodeKind,
  title: string,
  parentId: string | null,
  scopeKey: string | null = null,
): string {
  const keyPayload = scopeKey
    ? { kind, title: title.normalize('NFKC').trim().toLowerCase(), parentId, scopeKey }
    : { kind, title: title.normalize('NFKC').trim().toLowerCase(), parentId }
  const digest = createHash('sha256')
    .update(JSON.stringify(keyPayload))
    .digest('hex')
    .slice(0, 12)
  return `cat-${kind === 'directory' ? 'dir' : 'topic'}-${digest}`
}

function extractVerbatimQuote(text: string): string {
  const normalized = normalizeQuoteText(text)
  const firstSentence = normalized.split(/[。！？；\n]/u).map(s => s.trim()).find(s => s.length >= 6)
  const raw = firstSentence ?? normalized
  return raw.slice(0, 80).trim()
}

function formatScopeFromJson(scopeJson: string | null): string | undefined {
  if (!scopeJson) return undefined
  try {
    return formatScopeLabel(decodeScope(scopeJson))
  } catch {
    return undefined
  }
}

function scopeKeyFromJson(scopeJson: string | null): string | null {
  if (!scopeJson) return null
  try {
    return canonicalScopeKey(decodeScope(scopeJson))
  } catch {
    return null
  }
}

export function toCatalogJobView(row: CatalogJobRow): CatalogJobView {
  let hasMore = false
  try {
    const cp = JSON.parse(row.checkpoint_json) as { hasMore?: boolean }
    hasMore = Boolean(cp.hasMore)
  } catch {
    hasMore = false
  }
  return {
    id: row.id,
    mode: row.mode,
    nodeId: row.node_id,
    status: row.status,
    reason: row.reason,
    counts: {
      scanned: row.scanned_count,
      proposalsCreated: row.proposals_created,
      linksCreated: row.links_created,
      modelCalls: row.model_calls,
    },
    attempts: row.attempts,
    hasMore,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  }
}

export class WikiCatalogStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly wiki: WikiStore,
  ) {
    this.initSchema()
  }

  private initSchema(): void {
    writeTransaction(this.db, () => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wiki_catalog_nodes (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          kind TEXT NOT NULL CHECK (kind IN ('directory', 'topic')),
          title TEXT NOT NULL,
          department_tag TEXT,
          scope_json TEXT,
          summary TEXT NOT NULL DEFAULT '',
          candidate_summary TEXT,
          revision INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_nodes_parent
          ON wiki_catalog_nodes(parent_id, id);

        CREATE TABLE IF NOT EXISTS wiki_catalog_members (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL,
          member_kind TEXT NOT NULL CHECK (member_kind IN ('wiki_page', 'source_doc')),
          page_id TEXT,
          document_id TEXT,
          document_version TEXT,
          passage_id TEXT,
          purpose TEXT NOT NULL DEFAULT '',
          scope_json TEXT,
          department_tag TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_members_node
          ON wiki_catalog_members(node_id, status);

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_members_page
          ON wiki_catalog_members(page_id, status);

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_members_doc
          ON wiki_catalog_members(document_id, status);

        CREATE TABLE IF NOT EXISTS wiki_catalog_draft_members (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL,
          page_id TEXT NOT NULL,
          draft_id TEXT NOT NULL,
          purpose TEXT NOT NULL DEFAULT '',
          scope_json TEXT,
          department_tag TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(node_id, page_id)
        );

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_draft_members_node
          ON wiki_catalog_draft_members(node_id);

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_draft_members_page
          ON wiki_catalog_draft_members(page_id);

        CREATE TABLE IF NOT EXISTS wiki_catalog_links (
          id TEXT PRIMARY KEY,
          source_kind TEXT NOT NULL CHECK (source_kind IN ('node', 'page')),
          source_id TEXT NOT NULL,
          target_kind TEXT NOT NULL CHECK (target_kind IN ('node', 'page')),
          target_id TEXT NOT NULL,
          relation_type TEXT NOT NULL CHECK (relation_type IN ('navigation', 'basis', 'prerequisite', 'supersedes', 'conflict')),
          origin TEXT NOT NULL CHECK (origin IN ('auto', 'reviewer')),
          scope_json TEXT,
          reason TEXT NOT NULL DEFAULT '',
          revision INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
          suppressed INTEGER NOT NULL DEFAULT 0 CHECK (suppressed IN (0, 1)),
          created_by TEXT NOT NULL,
          revoked_by TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_links_src
          ON wiki_catalog_links(source_kind, source_id, status);

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_links_tgt
          ON wiki_catalog_links(target_kind, target_id, status);

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_links_pair
          ON wiki_catalog_links(source_kind, source_id, target_kind, target_id, relation_type);

        CREATE TABLE IF NOT EXISTS wiki_catalog_proposals (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('create_topic', 'attach_member', 'create_page_draft', 'link_relation', 'merge_pages', 'update_summary')),
          status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'obsolete')),
          revision INTEGER NOT NULL DEFAULT 1,
          dedup_key TEXT NOT NULL,
          node_id TEXT,
          title TEXT NOT NULL,
          purpose TEXT NOT NULL DEFAULT '',
          department_tag TEXT,
          scope_json TEXT,
          summary TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT '',
          payload_json TEXT NOT NULL,
          draft_id TEXT,
          created_node_id TEXT,
          created_link_id TEXT,
          job_id TEXT,
          decided_by TEXT,
          decided_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_proposals_status
          ON wiki_catalog_proposals(status, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_proposals_dedup
          ON wiki_catalog_proposals(dedup_key, status);

        CREATE TABLE IF NOT EXISTS wiki_catalog_jobs (
          id TEXT PRIMARY KEY,
          mode TEXT NOT NULL CHECK (mode IN ('incremental', 'weekly_summary')),
          node_id TEXT,
          dedup_key TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed')),
          reason TEXT,
          checkpoint_json TEXT NOT NULL DEFAULT '{}',
          scanned_count INTEGER NOT NULL DEFAULT 0,
          proposals_created INTEGER NOT NULL DEFAULT 0,
          links_created INTEGER NOT NULL DEFAULT 0,
          model_calls INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0,
          available_at INTEGER NOT NULL,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_jobs_status
          ON wiki_catalog_jobs(status, available_at, created_at);

        CREATE INDEX IF NOT EXISTS idx_wiki_catalog_jobs_dedup
          ON wiki_catalog_jobs(dedup_key, status);

        CREATE TABLE IF NOT EXISTS wiki_catalog_doc_state (
          document_id TEXT PRIMARY KEY,
          version TEXT NOT NULL,
          status TEXT NOT NULL,
          withdrawn INTEGER NOT NULL,
          scope_json TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS wiki_catalog_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `)
    })
  }

  getNodeRow(id: string): NodeRow | undefined {
    return this.db.prepare(`
      SELECT * FROM wiki_catalog_nodes WHERE id = ? AND status = 'active' LIMIT 1
    `).get(id) as unknown as NodeRow | undefined
  }

  /** Revalidate whether a shared reviewed policy document/version is still current, active, non-withdrawn, and same-scope. */
  validateActiveSourceDoc(
    documentId: string,
    version: string,
    expectedScopeKey?: string | null,
  ): { title: string; scopeJson: string; scopeKey: string; scope: KnowledgeScope } | null {
    const row = this.db.prepare(`
      SELECT title, scope_json AS scopeJson
      FROM knowledge_documents
      WHERE document_id = ?
        AND version = ?
        AND active = 1
        AND COALESCE(withdrawn, 0) = 0
        AND owner_session IS NULL
        AND category = 'policy'
        AND status = 'reviewed'
      LIMIT 1
    `).get(documentId, version) as { title: string; scopeJson: string | null } | undefined
    if (!row || !row.scopeJson) return null
    let scope: KnowledgeScope
    try {
      scope = decodeScope(row.scopeJson)
    } catch {
      return null
    }
    const scopeKey = canonicalScopeKey(scope)
    if (!scopeKey) return null
    if (expectedScopeKey && scopeKey !== expectedScopeKey) return null
    return { title: row.title, scopeJson: row.scopeJson, scopeKey, scope }
  }

  /** Revalidate a published W1 wiki page: must be current, non-stale, and all sources active/reviewed/same-scope. */
  validatePublishedPage(pageId: string): {
    page: WikiPage & { version: number }
    scopeKey: string
    scopeJson: string
    scopeLabel: string
  } | null {
    const page = this.wiki.current(pageId)
    if (!page || !page.sources.length) return null
    try {
      const { resolved, scopeKey, scopeLabel } = resolveEligibleScenarioSources(this.db, page.sources)
      const scope = resolved[0]?.scope
      if (!scope) return null
      return { page, scopeKey, scopeJson: JSON.stringify(scope), scopeLabel }
    } catch {
      return null
    }
  }

  /** Revalidate a catalog endpoint (node or published wiki page) and return its current title and canonical scope. */
  resolveEndpoint(kind: CatalogLinkEndpointKind, id: string): {
    title: string
    scopeKey: string
    scopeJson: string
  } | null {
    if (kind === 'page') {
      const valid = this.validatePublishedPage(id)
      if (!valid) return null
      return { title: valid.page.title, scopeKey: valid.scopeKey, scopeJson: valid.scopeJson }
    }
    const node = this.getNodeRow(id)
    if (!node) return null
    const scopeKey = scopeKeyFromJson(node.scope_json)
    if (!scopeKey || !node.scope_json) return null
    if (!this.isNodeHealthy(node)) return null
    return { title: node.title, scopeKey, scopeJson: node.scope_json }
  }

  private listRawActiveMembers(nodeId: string): MemberRow[] {
    return this.db.prepare(`
      SELECT * FROM wiki_catalog_members
      WHERE node_id = ? AND status = 'active'
      ORDER BY created_at ASC, id ASC
    `).all(nodeId) as unknown as MemberRow[]
  }

  private listDraftMemberBindings(nodeId: string): DraftMemberRow[] {
    return this.db.prepare(`
      SELECT * FROM wiki_catalog_draft_members
      WHERE node_id = ?
      ORDER BY created_at ASC, id ASC
    `).all(nodeId) as unknown as DraftMemberRow[]
  }

  private hasPageBeenPublished(pageId: string): boolean {
    const row = this.db.prepare(`
      SELECT latest_version FROM wiki_pages WHERE page_id = ? LIMIT 1
    `).get(pageId) as { latest_version: number } | undefined
    return Boolean(row && row.latest_version > 0)
  }

  private recordDraftMemberBindingTx(input: {
    nodeId: string
    pageId: string
    draftId: string
    purpose: string
    scopeJson: string | null
    departmentTag?: string
    actor: string
    now: string
  }): void {
    const existing = this.db.prepare(`
      SELECT id FROM wiki_catalog_draft_members WHERE node_id = ? AND page_id = ? LIMIT 1
    `).get(input.nodeId, input.pageId) as { id: string } | undefined
    if (existing) {
      this.db.prepare(`
        UPDATE wiki_catalog_draft_members
        SET draft_id = ?, purpose = ?, scope_json = COALESCE(scope_json, ?),
            department_tag = COALESCE(?, department_tag)
        WHERE id = ?
      `).run(input.draftId, input.purpose, input.scopeJson, input.departmentTag ?? null, existing.id)
      return
    }
    this.db.prepare(`
      INSERT INTO wiki_catalog_draft_members (
        id, node_id, page_id, draft_id, purpose, scope_json, department_tag, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      input.nodeId,
      input.pageId,
      input.draftId,
      input.purpose,
      input.scopeJson,
      input.departmentTag ?? null,
      input.actor,
      input.now,
    )
  }

  private listValidMembersForNode(node: NodeRow): CatalogMemberView[] {
    const nodeScopeKey = scopeKeyFromJson(node.scope_json)
    const valid = this.filterValidMembers(this.listRawActiveMembers(node.id), nodeScopeKey)
    const seenPageIds = new Set<string>(
      valid.filter(m => m.memberKind === 'wiki_page' && m.pageId).map(m => m.pageId!),
    )

    for (const binding of this.listDraftMemberBindings(node.id)) {
      if (seenPageIds.has(binding.page_id)) continue
      // Show draft-origin specialty pages ONLY after W1 publication; pending/rejected drafts stay hidden.
      if (!this.hasPageBeenPublished(binding.page_id)) continue
      const expectedScopeKey = scopeKeyFromJson(binding.scope_json)
      if (nodeScopeKey && expectedScopeKey && expectedScopeKey !== nodeScopeKey) continue
      const requiredScopeKey = nodeScopeKey ?? expectedScopeKey
      const pageInfo = this.validatePublishedPage(binding.page_id)
      if (!pageInfo) continue
      if (requiredScopeKey && pageInfo.scopeKey !== requiredScopeKey) continue
      seenPageIds.add(binding.page_id)
      valid.push({
        id: binding.id,
        nodeId: binding.node_id,
        memberKind: 'wiki_page',
        pageId: binding.page_id,
        title: pageInfo.page.title,
        purpose: binding.purpose,
        ...(binding.department_tag ? { departmentTag: binding.department_tag } : {}),
        scopeLabel: pageInfo.scopeLabel,
      })
    }
    return valid
  }

  private filterValidMembers(rows: readonly MemberRow[], nodeScopeKey?: string | null): CatalogMemberView[] {
    const valid: CatalogMemberView[] = []
    for (const row of rows) {
      const expectedScopeKey = scopeKeyFromJson(row.scope_json)
      if (nodeScopeKey && expectedScopeKey && expectedScopeKey !== nodeScopeKey) continue
      const requiredScopeKey = nodeScopeKey ?? expectedScopeKey
      if (row.member_kind === 'wiki_page') {
        if (!row.page_id) continue
        const pageInfo = this.validatePublishedPage(row.page_id)
        if (!pageInfo) continue
        if (requiredScopeKey && pageInfo.scopeKey !== requiredScopeKey) continue
        valid.push({
          id: row.id,
          nodeId: row.node_id,
          memberKind: 'wiki_page',
          pageId: row.page_id,
          title: pageInfo.page.title,
          purpose: row.purpose,
          ...(row.department_tag ? { departmentTag: row.department_tag } : {}),
          scopeLabel: pageInfo.scopeLabel,
        })
      } else {
        if (!row.document_id || !row.document_version) continue
        const docInfo = this.validateActiveSourceDoc(row.document_id, row.document_version, requiredScopeKey)
        if (!docInfo) continue
        valid.push({
          id: row.id,
          nodeId: row.node_id,
          memberKind: 'source_doc',
          documentId: row.document_id,
          documentVersion: row.document_version,
          ...(row.passage_id ? { passageId: row.passage_id } : {}),
          title: docInfo.title,
          purpose: row.purpose,
          ...(row.department_tag ? { departmentTag: row.department_tag } : {}),
          scopeLabel: formatScopeLabel(docInfo.scope),
        })
      }
    }
    return valid
  }

  private isNodeHealthy(node: NodeRow, visited = new Set<string>()): boolean {
    if (visited.has(node.id)) return true
    visited.add(node.id)

    const nodeScopeKey = scopeKeyFromJson(node.scope_json)
    const rawMembers = this.listRawActiveMembers(node.id)
    if (rawMembers.length > 0) {
      const validMembers = this.filterValidMembers(rawMembers, nodeScopeKey)
      if (validMembers.length !== rawMembers.length) return false
    }

    // Check draft-origin specialty pages ONLY if they were actually published (pending/rejected drafts must not poison health).
    for (const binding of this.listDraftMemberBindings(node.id)) {
      if (!this.hasPageBeenPublished(binding.page_id)) continue
      const expectedScopeKey = scopeKeyFromJson(binding.scope_json)
      if (nodeScopeKey && expectedScopeKey && expectedScopeKey !== nodeScopeKey) return false
      const requiredScopeKey = nodeScopeKey ?? expectedScopeKey
      const pageInfo = this.validatePublishedPage(binding.page_id)
      if (!pageInfo || (requiredScopeKey && pageInfo.scopeKey !== requiredScopeKey)) return false
    }

    const childRows = this.db.prepare(`
      SELECT * FROM wiki_catalog_nodes
      WHERE parent_id = ? AND status = 'active'
    `).all(node.id) as unknown as NodeRow[]
    for (const child of childRows) {
      if (!this.isNodeHealthy(child, visited)) return false
    }

    return true
  }

  private isNodeSummaryValid(node: NodeRow): boolean {
    return this.isNodeHealthy(node)
  }

  private listValidLinksFor(endpointKind: CatalogLinkEndpointKind, endpointId: string): CatalogLinkView[] {
    const rows = this.db.prepare(`
      SELECT * FROM wiki_catalog_links
      WHERE status = 'active'
        AND ((source_kind = ? AND source_id = ?) OR (target_kind = ? AND target_id = ?))
      ORDER BY created_at DESC, id ASC
    `).all(endpointKind, endpointId, endpointKind, endpointId) as unknown as LinkRow[]

    const results: CatalogLinkView[] = []
    for (const row of rows) {
      const src = this.resolveEndpoint(row.source_kind, row.source_id)
      const tgt = this.resolveEndpoint(row.target_kind, row.target_id)
      if (!src || !tgt) continue
      const linkScopeKey = scopeKeyFromJson(row.scope_json)
      if (src.scopeKey !== tgt.scopeKey) continue
      if (linkScopeKey && src.scopeKey !== linkScopeKey) continue
      const isOutgoing = row.source_kind === endpointKind && row.source_id === endpointId
      results.push({
        id: row.id,
        sourceKind: row.source_kind,
        sourceId: row.source_id,
        targetKind: row.target_kind,
        targetId: row.target_id,
        targetTitle: isOutgoing ? tgt.title : src.title,
        relationType: row.relation_type,
        origin: row.origin,
        reason: row.reason,
        revision: row.revision,
        status: row.status,
        suppressed: row.suppressed === 1,
      })
    }
    return results
  }

  /** GET /api/wiki/catalog?parentId=&cursor=&limit= */
  getCatalogLayer(options: { parentId?: string; cursor?: string; limit?: number }): CatalogLayerView {
    const parentId = options.parentId?.trim() || null
    if (parentId !== null) validateCatalogId(parentId, '目录节点编号')
    const cursor = options.cursor?.trim() || null
    if (cursor !== null) validateCatalogId(cursor, '分页游标')
    const limit = options.limit ?? 20
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new RequestError(400, 'INVALID_INPUT', '每页数量需在 1 到 100 之间。')
    }

    let currentNode: NodeRow | undefined
    if (parentId !== null) {
      currentNode = this.getNodeRow(parentId)
      if (!currentNode) {
        throw new RequestError(404, 'NOT_FOUND', '找不到指定的目录节点。')
      }
    }

    const childRows = parentId === null
      ? (cursor
          ? this.db.prepare(`
              SELECT * FROM wiki_catalog_nodes
              WHERE parent_id IS NULL AND status = 'active' AND id > ?
              ORDER BY id ASC LIMIT ?
            `).all(cursor, limit + 1)
          : this.db.prepare(`
              SELECT * FROM wiki_catalog_nodes
              WHERE parent_id IS NULL AND status = 'active'
              ORDER BY id ASC LIMIT ?
            `).all(limit + 1)) as unknown as NodeRow[]
      : (cursor
          ? this.db.prepare(`
              SELECT * FROM wiki_catalog_nodes
              WHERE parent_id = ? AND status = 'active' AND id > ?
              ORDER BY id ASC LIMIT ?
            `).all(parentId, cursor, limit + 1)
          : this.db.prepare(`
              SELECT * FROM wiki_catalog_nodes
              WHERE parent_id = ? AND status = 'active'
              ORDER BY id ASC LIMIT ?
            `).all(parentId, limit + 1)) as unknown as NodeRow[]

    const hasNext = childRows.length > limit
    const pageRows = childRows.slice(0, limit)
    const nextCursor = hasNext && pageRows.length > 0 ? pageRows[pageRows.length - 1]!.id : null

    const childCountStmt = this.db.prepare(`
      SELECT COUNT(*) AS count FROM wiki_catalog_nodes WHERE parent_id = ? AND status = 'active'
    `)

    const children: CatalogNodeView[] = pageRows.map(row => {
      const validMembers = this.listValidMembersForNode(row)
      const summaryValid = this.isNodeHealthy(row)
      const cc = childCountStmt.get(row.id) as { count: number }
      return {
        id: row.id,
        parentId: row.parent_id,
        kind: row.kind,
        title: row.title,
        summary: summaryValid ? row.summary : '',
        ...(row.candidate_summary && summaryValid ? { candidateSummary: row.candidate_summary } : {}),
        ...(row.department_tag ? { departmentTag: row.department_tag } : {}),
        ...(formatScopeFromJson(row.scope_json) ? { scopeLabel: formatScopeFromJson(row.scope_json) } : {}),
        revision: row.revision,
        childCount: Number(cc.count),
        memberCount: validMembers.length,
      }
    })

    const members = currentNode ? this.listValidMembersForNode(currentNode) : []
    const links: CatalogLinkView[] = []
    const seenLinks = new Set<string>()
    if (currentNode) {
      for (const link of this.listValidLinksFor('node', currentNode.id)) {
        if (!seenLinks.has(link.id)) {
          seenLinks.add(link.id)
          links.push(link)
        }
      }
      for (const member of members) {
        if (member.memberKind === 'wiki_page' && member.pageId) {
          for (const link of this.listValidLinksFor('page', member.pageId)) {
            if (!seenLinks.has(link.id)) {
              seenLinks.add(link.id)
              links.push(link)
            }
          }
        }
      }
    } else {
      // At root layer, also expose valid active catalog links for quick reviewer visibility.
      const activeRows = this.db.prepare(`
        SELECT * FROM wiki_catalog_links WHERE status = 'active' ORDER BY created_at DESC, id ASC LIMIT 50
      `).all() as unknown as LinkRow[]
      for (const row of activeRows) {
        const src = this.resolveEndpoint(row.source_kind, row.source_id)
        const tgt = this.resolveEndpoint(row.target_kind, row.target_id)
        if (!src || !tgt) continue
        const linkScopeKey = scopeKeyFromJson(row.scope_json)
        if (src.scopeKey !== tgt.scopeKey || (linkScopeKey && src.scopeKey !== linkScopeKey)) continue
        links.push({
          id: row.id,
          sourceKind: row.source_kind,
          sourceId: row.source_id,
          targetKind: row.target_kind,
          targetId: row.target_id,
          targetTitle: `${src.title} → ${tgt.title}`,
          relationType: row.relation_type,
          origin: row.origin,
          reason: row.reason,
          revision: row.revision,
          status: row.status,
          suppressed: row.suppressed === 1,
        })
      }
    }

    const currentSummary = currentNode
      ? (this.isNodeSummaryValid(currentNode) ? currentNode.summary : '')
      : '分层组织目录（总目录 → 部门/主题 → 专题 → 原文）'

    return {
      id: currentNode?.id ?? null,
      parentId: currentNode?.parent_id ?? null,
      title: currentNode?.title ?? '组织目录',
      summary: currentSummary,
      revision: currentNode?.revision ?? 1,
      ...(currentNode?.department_tag ? { departmentTag: currentNode.department_tag } : {}),
      children,
      members,
      links,
      nextCursor,
    }
  }

  /** Detect cycle in node parent hierarchy. */
  private wouldCreateNodeCycle(nodeId: string, newParentId: string | null): boolean {
    if (!newParentId) return false
    if (newParentId === nodeId) return true
    const visited = new Set<string>([nodeId])
    let cursor: string | null = newParentId
    while (cursor) {
      if (visited.has(cursor)) return true
      visited.add(cursor)
      const row = this.db.prepare(`SELECT parent_id FROM wiki_catalog_nodes WHERE id = ? LIMIT 1`).get(cursor) as { parent_id: string | null } | undefined
      cursor = row?.parent_id ?? null
    }
    return false
  }

  /** Detect cycle in active catalog links graph. */
  wouldCreateLinkCycle(
    sourceKind: CatalogLinkEndpointKind,
    sourceId: string,
    targetKind: CatalogLinkEndpointKind,
    targetId: string,
  ): boolean {
    const startKey = `${sourceKind}:${sourceId}`
    const targetKey = `${targetKind}:${targetId}`
    if (startKey === targetKey) return true

    const queue: Array<{ kind: CatalogLinkEndpointKind; id: string }> = [{ kind: targetKind, id: targetId }]
    const visited = new Set<string>([targetKey])
    const stmt = this.db.prepare(`
      SELECT target_kind, target_id FROM wiki_catalog_links
      WHERE source_kind = ? AND source_id = ? AND status = 'active'
    `)

    while (queue.length > 0) {
      const current = queue.shift()!
      const nextRows = stmt.all(current.kind, current.id) as Array<{
        target_kind: CatalogLinkEndpointKind
        target_id: string
      }>
      for (const next of nextRows) {
        const key = `${next.target_kind}:${next.target_id}`
        if (key === startKey) return true
        if (!visited.has(key)) {
          visited.add(key)
          queue.push({ kind: next.target_kind, id: next.target_id })
        }
      }
    }
    return false
  }

  /** Check whether a link pair+relation is currently suppressed (previously revoked). */
  isLinkSuppressed(
    sourceKind: CatalogLinkEndpointKind,
    sourceId: string,
    targetKind: CatalogLinkEndpointKind,
    targetId: string,
    relationType: CatalogLinkRelation,
  ): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS ok FROM wiki_catalog_links
      WHERE source_kind = ? AND source_id = ? AND target_kind = ? AND target_id = ?
        AND relation_type = ? AND suppressed = 1
      LIMIT 1
    `).get(sourceKind, sourceId, targetKind, targetId, relationType)
    return row !== undefined
  }

  /** Check if a conflict link exists between two endpoints in either direction. */
  hasConflictLink(
    sourceKind: CatalogLinkEndpointKind,
    sourceId: string,
    targetKind: CatalogLinkEndpointKind,
    targetId: string,
  ): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS ok FROM wiki_catalog_links
      WHERE status = 'active' AND relation_type = 'conflict'
        AND (
          (source_kind = ? AND source_id = ? AND target_kind = ? AND target_id = ?)
          OR (source_kind = ? AND source_id = ? AND target_kind = ? AND target_id = ?)
        )
      LIMIT 1
    `).get(sourceKind, sourceId, targetKind, targetId, targetKind, targetId, sourceKind, sourceId)
    return row !== undefined
  }

  /** Auto-create a low-risk navigation link (W3.2) only if both ends are published, same scope, no conflict, no cycle, and not suppressed. */
  tryCreateAutoNavigationLink(input: {
    sourceKind: CatalogLinkEndpointKind
    sourceId: string
    targetKind: CatalogLinkEndpointKind
    targetId: string
    reason: string
    actor: string
  }): { created: boolean; linkId?: string } {
    const src = this.resolveEndpoint(input.sourceKind, input.sourceId)
    const tgt = this.resolveEndpoint(input.targetKind, input.targetId)
    if (!src || !tgt) return { created: false }
    if (src.scopeKey !== tgt.scopeKey) return { created: false }
    if (this.hasConflictLink(input.sourceKind, input.sourceId, input.targetKind, input.targetId)) {
      return { created: false }
    }
    if (this.isLinkSuppressed(input.sourceKind, input.sourceId, input.targetKind, input.targetId, 'navigation')) {
      return { created: false }
    }
    if (this.wouldCreateLinkCycle(input.sourceKind, input.sourceId, input.targetKind, input.targetId)) {
      return { created: false }
    }

    const existing = this.db.prepare(`
      SELECT id FROM wiki_catalog_links
      WHERE source_kind = ? AND source_id = ? AND target_kind = ? AND target_id = ?
        AND relation_type = 'navigation' AND status = 'active'
      LIMIT 1
    `).get(input.sourceKind, input.sourceId, input.targetKind, input.targetId) as { id: string } | undefined
    if (existing) return { created: false }

    const id = randomUUID()
    const now = new Date().toISOString()
    writeTransaction(this.db, () => {
      this.db.prepare(`
        INSERT INTO wiki_catalog_links (
          id, source_kind, source_id, target_kind, target_id,
          relation_type, origin, scope_json, reason, revision,
          status, suppressed, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'navigation', 'auto', ?, ?, 1, 'active', 0, ?, ?, ?)
      `).run(
        id,
        input.sourceKind,
        input.sourceId,
        input.targetKind,
        input.targetId,
        src.scopeJson,
        input.reason.slice(0, 300),
        input.actor,
        now,
        now,
      )
    })
    return { created: true, linkId: id }
  }

  /** Reviewer-initiated link creation (supports navigation & strategic relations with full validation). */
  createReviewerLink(body: unknown, actor: string): CatalogLinkView {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new RequestError(400, 'INVALID_INPUT', '请提供关联信息。')
    }
    const input = body as Record<string, unknown>
    const sourceKind = input.sourceKind as CatalogLinkEndpointKind
    const targetKind = input.targetKind as CatalogLinkEndpointKind
    const relationType = input.relationType as CatalogLinkRelation
    if (!VALID_ENDPOINT_KINDS.has(sourceKind) || !VALID_ENDPOINT_KINDS.has(targetKind)) {
      throw new RequestError(400, 'INVALID_INPUT', '关联端点类型必须是 node 或 page。')
    }
    if (!VALID_RELATIONS.has(relationType)) {
      throw new RequestError(400, 'INVALID_INPUT', '关联关系类型无效。')
    }
    const sourceId = validateCatalogId(input.sourceId, '来源对象编号')
    const targetId = validateCatalogId(input.targetId, '目标对象编号')
    const reason = optionalTrimmedString(input.reason, '关联说明', 300) ?? ''

    const src = this.resolveEndpoint(sourceKind, sourceId)
    const tgt = this.resolveEndpoint(targetKind, targetId)
    if (!src || !tgt) {
      throw new RequestError(409, 'WIKI_SOURCE_INVALID', '关联两端必须均已发布且来源有效。')
    }
    if (src.scopeKey !== tgt.scopeKey) {
      throw new RequestError(400, 'WIKI_MIXED_SCOPE', '关联两端的适用范围不一致，不能建立关联。')
    }
    if (this.wouldCreateLinkCycle(sourceKind, sourceId, targetKind, targetId)) {
      throw new RequestError(400, 'INVALID_INPUT', '关联关系不能形成循环引用。')
    }

    const now = new Date().toISOString()
    return writeTransaction(this.db, () => {
      const existing = this.db.prepare(`
        SELECT * FROM wiki_catalog_links
        WHERE source_kind = ? AND source_id = ? AND target_kind = ? AND target_id = ? AND relation_type = ?
        LIMIT 1
      `).get(sourceKind, sourceId, targetKind, targetId, relationType) as unknown as LinkRow | undefined

      if (existing) {
        const nextRev = existing.revision + 1
        this.db.prepare(`
          UPDATE wiki_catalog_links
          SET status = 'active', suppressed = 0, origin = 'reviewer', scope_json = ?,
              reason = ?, revision = ?, revoked_by = NULL, revoked_at = NULL, updated_at = ?
          WHERE id = ?
        `).run(src.scopeJson, reason, nextRev, now, existing.id)
        return {
          id: existing.id,
          sourceKind,
          sourceId,
          targetKind,
          targetId,
          targetTitle: tgt.title,
          relationType,
          origin: 'reviewer',
          reason,
          revision: nextRev,
          status: 'active',
          suppressed: false,
        }
      }

      const id = randomUUID()
      this.db.prepare(`
        INSERT INTO wiki_catalog_links (
          id, source_kind, source_id, target_kind, target_id,
          relation_type, origin, scope_json, reason, revision,
          status, suppressed, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'reviewer', ?, ?, 1, 'active', 0, ?, ?, ?)
      `).run(id, sourceKind, sourceId, targetKind, targetId, relationType, src.scopeJson, reason, actor, now, now)

      return {
        id,
        sourceKind,
        sourceId,
        targetKind,
        targetId,
        targetTitle: tgt.title,
        relationType,
        origin: 'reviewer',
        reason,
        revision: 1,
        status: 'active',
        suppressed: false,
      }
    })
  }

  /** POST /api/wiki/catalog/links/:id/revoke */
  revokeLink(id: string, body: unknown, actor: string): { id: string; status: 'revoked'; suppressed: true; revision: number } {
    validateCatalogId(id, '关联编号')
    const revision = validatePositiveRevision((body as Record<string, unknown> | undefined)?.revision)
    const now = new Date().toISOString()

    return writeTransaction(this.db, () => {
      const existing = this.db.prepare(`SELECT * FROM wiki_catalog_links WHERE id = ? LIMIT 1`).get(id) as unknown as LinkRow | undefined
      if (!existing) {
        throw new RequestError(404, 'NOT_FOUND', '找不到指定的目录关联。')
      }
      if (existing.status !== 'active' || existing.revision !== revision) {
        throw new RequestError(409, 'WIKI_CHANGED', '关联状态或版本已变化，请刷新后重试。')
      }
      const nextRevision = existing.revision + 1
      const res = this.db.prepare(`
        UPDATE wiki_catalog_links
        SET status = 'revoked', suppressed = 1, revision = ?, revoked_by = ?, revoked_at = ?, updated_at = ?
        WHERE id = ? AND status = 'active' AND revision = ?
      `).run(nextRevision, actor, now, now, id, revision)
      if (Number(res.changes) !== 1) {
        throw new RequestError(409, 'WIKI_CHANGED', '关联状态或版本已变化，请刷新后重试。')
      }
      return { id, status: 'revoked', suppressed: true, revision: nextRevision }
    })
  }

  /** POST /api/wiki/catalog/links/:id/restore — reversible suppressed navigation/link. */
  restoreLink(id: string, body: unknown, actor: string): { id: string; status: 'active'; suppressed: false; revision: number } {
    validateCatalogId(id, '关联编号')
    const revision = validatePositiveRevision((body as Record<string, unknown> | undefined)?.revision)
    const now = new Date().toISOString()

    const existing = this.db.prepare(`SELECT * FROM wiki_catalog_links WHERE id = ? LIMIT 1`).get(id) as unknown as LinkRow | undefined
    if (!existing) {
      throw new RequestError(404, 'NOT_FOUND', '找不到指定的目录关联。')
    }
    if (existing.status !== 'revoked' || existing.revision !== revision) {
      throw new RequestError(409, 'WIKI_CHANGED', '关联状态或版本已变化，请刷新后重试。')
    }
    const src = this.resolveEndpoint(existing.source_kind, existing.source_id)
    const tgt = this.resolveEndpoint(existing.target_kind, existing.target_id)
    if (!src || !tgt || src.scopeKey !== tgt.scopeKey) {
      throw new RequestError(409, 'WIKI_SOURCE_INVALID', '关联两端已失效或适用范围不一致，无法恢复。')
    }
    if (this.wouldCreateLinkCycle(existing.source_kind, existing.source_id, existing.target_kind, existing.target_id)) {
      throw new RequestError(400, 'INVALID_INPUT', '恢复该关联会形成循环引用。')
    }

    return writeTransaction(this.db, () => {
      const nextRevision = existing.revision + 1
      const res = this.db.prepare(`
        UPDATE wiki_catalog_links
        SET status = 'active', suppressed = 0, origin = 'reviewer', scope_json = ?,
            revision = ?, revoked_by = NULL, revoked_at = NULL, updated_at = ?
        WHERE id = ? AND status = 'revoked' AND revision = ?
      `).run(src.scopeJson, nextRevision, now, id, revision)
      if (Number(res.changes) !== 1) {
        throw new RequestError(409, 'WIKI_CHANGED', '关联状态或版本已变化，请刷新后重试。')
      }
      // Record actor via created_by update only if needed; keep original created_by and audit via updated_at.
      void actor
      return { id, status: 'active', suppressed: false, revision: nextRevision }
    })
  }

  private assertParentAcceptsChildScope(parent: NodeRow, childScopeKey: string | null): void {
    const parentScopeKey = scopeKeyFromJson(parent.scope_json)
    if (parentScopeKey) {
      if (!childScopeKey || parentScopeKey !== childScopeKey) {
        throw new RequestError(400, 'WIKI_MIXED_SCOPE', '父目录节点的适用范围与当前节点不一致。')
      }
      return
    }
    if (!childScopeKey) return
    for (const member of this.listRawActiveMembers(parent.id)) {
      const memberScopeKey = scopeKeyFromJson(member.scope_json)
      if (memberScopeKey && memberScopeKey !== childScopeKey) {
        throw new RequestError(400, 'WIKI_MIXED_SCOPE', '父目录节点包含其他适用范围的成员，不能挂接不同范围子节点。')
      }
    }
    const childScopes = this.db.prepare(`
      SELECT scope_json FROM wiki_catalog_nodes WHERE parent_id = ? AND status = 'active'
    `).all(parent.id) as Array<{ scope_json: string | null }>
    for (const child of childScopes) {
      const existingChildScope = scopeKeyFromJson(child.scope_json)
      if (existingChildScope && existingChildScope !== childScopeKey) {
        throw new RequestError(400, 'WIKI_MIXED_SCOPE', '父目录节点已有其他适用范围的子节点，不能混入不同范围。')
      }
    }
  }

  private matchesDepartmentDirectory(node: NodeRow, departmentTag: string, scopeKey: string | null): boolean {
    if (!scopeKey || node.kind !== 'directory') return false
    if (scopeKeyFromJson(node.scope_json) !== scopeKey) return false
    const target = departmentTag.normalize('NFKC').trim().toLowerCase()
    const titleNorm = node.title.normalize('NFKC').trim().toLowerCase()
    const tagNorm = node.department_tag ? node.department_tag.normalize('NFKC').trim().toLowerCase() : ''
    return titleNorm === target || (tagNorm !== '' && tagNorm === target)
  }

  private findReusableDepartmentDirectory(
    parentId: string | null,
    departmentTag: string,
    scopeKey: string | null,
  ): NodeRow | undefined {
    if (!scopeKey) return undefined
    const candidates = (parentId === null
      ? this.db.prepare(`
          SELECT * FROM wiki_catalog_nodes
          WHERE parent_id IS NULL AND kind = 'directory' AND status = 'active'
          ORDER BY created_at ASC, id ASC
        `).all()
      : this.db.prepare(`
          SELECT * FROM wiki_catalog_nodes
          WHERE parent_id = ? AND kind = 'directory' AND status = 'active'
          ORDER BY created_at ASC, id ASC
        `).all(parentId)) as unknown as NodeRow[]
    return candidates.find(row => this.matchesDepartmentDirectory(row, departmentTag, scopeKey))
  }

  /** Create or update a catalog node (used internally and on proposal approval). */
  ensureNode(input: {
    id?: string
    parentId: string | null
    kind: CatalogNodeKind
    title: string
    summary: string
    departmentTag?: string
    scopeJson?: string | null
    actor: string
  }): { id: string; created: boolean; revision: number } {
    const title = input.title.trim()
    if (!title) throw new RequestError(400, 'INVALID_INPUT', '目录标题不能为空。')
    const inputScopeKey = scopeKeyFromJson(input.scopeJson ?? null)
    if (input.scopeJson !== undefined && input.scopeJson !== null && input.scopeJson !== '' && !inputScopeKey) {
      throw new RequestError(400, 'INVALID_INPUT', '目录适用范围格式无效。')
    }
    if (input.parentId !== null) {
      const parent = this.getNodeRow(input.parentId)
      if (!parent) throw new RequestError(404, 'NOT_FOUND', '指定的父目录节点不存在。')
      this.assertParentAcceptsChildScope(parent, inputScopeKey)
    }
    const id = input.id ?? makeNodeId(input.kind, title, input.parentId, inputScopeKey)
    if (this.wouldCreateNodeCycle(id, input.parentId)) {
      throw new RequestError(400, 'INVALID_INPUT', '目录层级不能形成循环引用。')
    }

    const now = new Date().toISOString()
    const existing = this.getNodeRow(id)
    if (existing) {
      if (existing.parent_id !== input.parentId) {
        throw new RequestError(400, 'INVALID_INPUT', '目录节点已存在且父目录不匹配。')
      }
      if (existing.kind !== input.kind) {
        throw new RequestError(400, 'INVALID_INPUT', '目录节点已存在且节点类型不匹配。')
      }
      const existingScopeKey = scopeKeyFromJson(existing.scope_json)
      if (existingScopeKey && (!inputScopeKey || existingScopeKey !== inputScopeKey)) {
        throw new RequestError(400, 'WIKI_MIXED_SCOPE', '目录节点适用范围与已有节点不一致，不能覆盖。')
      }
      if (!existingScopeKey && inputScopeKey) {
        const rawMembers = this.listRawActiveMembers(existing.id)
        for (const member of rawMembers) {
          const memberScopeKey = scopeKeyFromJson(member.scope_json)
          if (memberScopeKey && memberScopeKey !== inputScopeKey) {
            throw new RequestError(400, 'WIKI_MIXED_SCOPE', '目录节点已有其他适用范围的成员，不能覆盖范围。')
          }
        }
        const childScopes = this.db.prepare(`
          SELECT scope_json FROM wiki_catalog_nodes WHERE parent_id = ? AND status = 'active'
        `).all(existing.id) as Array<{ scope_json: string | null }>
        for (const child of childScopes) {
          const childScopeKey = scopeKeyFromJson(child.scope_json)
          if (childScopeKey && childScopeKey !== inputScopeKey) {
            throw new RequestError(400, 'WIKI_MIXED_SCOPE', '目录节点已有其他适用范围的子节点，不能覆盖范围。')
          }
        }
      }
      const nextRev = existing.revision + 1
      const fallbackSummary = this.isNodeHealthy(existing) ? existing.summary : ''
      this.db.prepare(`
        UPDATE wiki_catalog_nodes
        SET title = ?, summary = ?, department_tag = COALESCE(?, department_tag),
            scope_json = COALESCE(scope_json, ?), revision = ?, updated_by = ?, updated_at = ?
        WHERE id = ?
      `).run(
        title,
        input.summary.trim() || fallbackSummary,
        input.departmentTag ?? null,
        input.scopeJson ?? null,
        nextRev,
        input.actor,
        now,
        id,
      )
      this.propagateAncestorSummaries(existing.parent_id, input.actor, now)
      return { id, created: false, revision: nextRev }
    }

    this.db.prepare(`
      INSERT INTO wiki_catalog_nodes (
        id, parent_id, kind, title, department_tag, scope_json,
        summary, candidate_summary, revision, status,
        created_by, updated_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, 'active', ?, ?, ?, ?)
    `).run(
      id,
      input.parentId,
      input.kind,
      title,
      input.departmentTag ?? null,
      input.scopeJson ?? null,
      input.summary.trim(),
      input.actor,
      input.actor,
      now,
      now,
    )
    this.propagateAncestorSummaries(input.parentId, input.actor, now)
    return { id, created: true, revision: 1 }
  }

  /** Recompute summary and bump revision ONLY for affected node's ancestors; unrelated nodes stay untouched. */
  private propagateAncestorSummaries(startParentId: string | null, actor: string, now: string): void {
    let cursor = startParentId
    const visited = new Set<string>()
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      const parent = this.getNodeRow(cursor)
      if (!parent) break
      const childRows = this.db.prepare(`
        SELECT * FROM wiki_catalog_nodes
        WHERE parent_id = ? AND status = 'active'
        ORDER BY id ASC
        LIMIT 20
      `).all(parent.id) as unknown as NodeRow[]
      const healthyChildren = childRows.filter(c => this.isNodeHealthy(c))
      const composed = healthyChildren
        .map(c => (c.summary ? `${c.title}（${c.summary.slice(0, 40)}）` : c.title))
        .join('；')
        .slice(0, 300)
      this.db.prepare(`
        UPDATE wiki_catalog_nodes
        SET summary = ?, candidate_summary = NULL, revision = revision + 1, updated_by = ?, updated_at = ?
        WHERE id = ?
      `).run(composed, actor, now, parent.id)
      cursor = parent.parent_id
    }
  }

  private assertNodeAcceptsScope(node: NodeRow, expectedScopeKey: string | null): void {
    if (!expectedScopeKey) return
    const nodeScopeKey = scopeKeyFromJson(node.scope_json)
    if (nodeScopeKey && nodeScopeKey !== expectedScopeKey) {
      throw new RequestError(400, 'WIKI_MIXED_SCOPE', '目标目录节点的适用范围与挂接内容不一致。')
    }
    if (!nodeScopeKey) {
      const existingMembers = this.listRawActiveMembers(node.id)
      for (const member of existingMembers) {
        const memberScopeKey = scopeKeyFromJson(member.scope_json)
        if (memberScopeKey && memberScopeKey !== expectedScopeKey) {
          throw new RequestError(400, 'WIKI_MIXED_SCOPE', '目标目录节点包含其他适用范围的成员，不能混入。')
        }
      }
    }
  }

  private attachMemberTx(input: {
    nodeId: string
    memberKind: CatalogMemberKind
    pageId?: string
    documentId?: string
    documentVersion?: string
    passageId?: string
    purpose: string
    scopeJson: string | null
    departmentTag?: string
    actor: string
    now: string
  }): string {
    const node = this.getNodeRow(input.nodeId)
    if (!node) {
      throw new RequestError(404, 'NOT_FOUND', '目标目录节点不存在。')
    }
    const inputScopeKey = scopeKeyFromJson(input.scopeJson)
    this.assertNodeAcceptsScope(node, inputScopeKey)

    const existing = input.memberKind === 'wiki_page'
      ? (this.db.prepare(`
          SELECT id, scope_json FROM wiki_catalog_members
          WHERE node_id = ? AND member_kind = 'wiki_page' AND page_id = ? AND status = 'active'
          LIMIT 1
        `).get(input.nodeId, input.pageId ?? null) as { id: string; scope_json: string | null } | undefined)
      : (this.db.prepare(`
          SELECT id, scope_json FROM wiki_catalog_members
          WHERE node_id = ? AND member_kind = 'source_doc' AND document_id = ? AND document_version = ? AND status = 'active'
          LIMIT 1
        `).get(input.nodeId, input.documentId ?? null, input.documentVersion ?? null) as { id: string; scope_json: string | null } | undefined)

    if (existing) {
      const existingScopeKey = scopeKeyFromJson(existing.scope_json)
      if (existingScopeKey && inputScopeKey && existingScopeKey !== inputScopeKey) {
        throw new RequestError(400, 'WIKI_MIXED_SCOPE', '成员适用范围与已有记录不一致，不能覆盖。')
      }
      this.db.prepare(`
        UPDATE wiki_catalog_members
        SET purpose = ?, scope_json = COALESCE(scope_json, ?),
            department_tag = COALESCE(?, department_tag), updated_at = ?
        WHERE id = ?
      `).run(input.purpose, input.scopeJson, input.departmentTag ?? null, input.now, existing.id)
      return existing.id
    }

    const id = randomUUID()
    this.db.prepare(`
      INSERT INTO wiki_catalog_members (
        id, node_id, member_kind, page_id, document_id, document_version, passage_id,
        purpose, scope_json, department_tag, status, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(
      id,
      input.nodeId,
      input.memberKind,
      input.pageId ?? null,
      input.documentId ?? null,
      input.documentVersion ?? null,
      input.passageId ?? null,
      input.purpose,
      input.scopeJson,
      input.departmentTag ?? null,
      input.actor,
      input.now,
      input.now,
    )
    return id
  }

  /** Insert a pending proposal if no matching active/pending dedup_key exists. */
  createProposal(input: {
    kind: CatalogProposalKind
    dedupKey: string
    nodeId?: string | null
    title: string
    purpose?: string
    departmentTag?: string
    scopeJson?: string | null
    summary?: string
    reason: string
    payload: CatalogProposalPayload
    jobId?: string | null
  }): { id: string; created: boolean } {
    const existing = this.db.prepare(`
      SELECT id FROM wiki_catalog_proposals
      WHERE dedup_key = ? AND status IN ('pending', 'approved')
      LIMIT 1
    `).get(input.dedupKey) as { id: string } | undefined
    if (existing) return { id: existing.id, created: false }

    const payload: CatalogProposalPayload = { ...input.payload }
    if (input.kind === 'merge_pages') {
      if (payload.sourcePageId && payload.sourcePageVersion === undefined) {
        const srcPage = this.validatePublishedPage(payload.sourcePageId)
        if (!srcPage) {
          throw new RequestError(409, 'WIKI_SOURCE_INVALID', '待合并来源页面不存在、未发布或来源已失效。')
        }
        payload.sourcePageVersion = srcPage.page.version
      }
      if (payload.targetPageId && payload.targetPageVersion === undefined) {
        const tgtPage = this.validatePublishedPage(payload.targetPageId)
        if (!tgtPage) {
          throw new RequestError(409, 'WIKI_SOURCE_INVALID', '待合并目标页面不存在、未发布或来源已失效。')
        }
        payload.targetPageVersion = tgtPage.page.version
      }
    } else if (input.kind === 'link_relation') {
      if (payload.sourceKind === 'page' && payload.sourceId && payload.sourceVersion === undefined) {
        const srcPage = this.validatePublishedPage(payload.sourceId)
        if (!srcPage) {
          throw new RequestError(409, 'WIKI_SOURCE_INVALID', '关联来源页面不存在、未发布或来源已失效。')
        }
        payload.sourceVersion = srcPage.page.version
      }
      if (payload.targetKind === 'page' && payload.targetId && payload.targetVersion === undefined) {
        const tgtPage = this.validatePublishedPage(payload.targetId)
        if (!tgtPage) {
          throw new RequestError(409, 'WIKI_SOURCE_INVALID', '关联目标页面不存在、未发布或来源已失效。')
        }
        payload.targetVersion = tgtPage.page.version
      }
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    writeTransaction(this.db, () => {
      this.db.prepare(`
        INSERT INTO wiki_catalog_proposals (
          id, kind, status, revision, dedup_key, node_id,
          title, purpose, department_tag, scope_json, summary, reason,
          payload_json, job_id, created_at, updated_at
        ) VALUES (?, ?, 'pending', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.kind,
        input.dedupKey,
        input.nodeId ?? null,
        input.title.slice(0, 200),
        (input.purpose ?? '').slice(0, 120),
        input.departmentTag ?? null,
        input.scopeJson ?? null,
        (input.summary ?? '').slice(0, 500),
        input.reason.slice(0, 500),
        JSON.stringify(payload),
        input.jobId ?? null,
        now,
        now,
      )
    })
    return { id, created: true }
  }

  private isProposalStillValid(row: ProposalRow): boolean {
    let payload: CatalogProposalPayload
    try {
      payload = JSON.parse(row.payload_json) as CatalogProposalPayload
    } catch {
      return false
    }
    const expectedScopeKey = scopeKeyFromJson(row.scope_json)

    const checkSources = (sources?: WikiSource[]): boolean => {
      if (!sources || !sources.length) return true
      try {
        const { scopeKey } = resolveEligibleScenarioSources(this.db, sources)
        if (expectedScopeKey && scopeKey !== expectedScopeKey) return false
        return true
      } catch {
        return false
      }
    }

    if (!checkSources(payload.sources)) return false
    if (payload.entries) {
      for (const entry of payload.entries) {
        if (!checkSources(entry.sources)) return false
        if (entry.existingPageId) {
          const valid = this.validatePublishedPage(entry.existingPageId)
          if (!valid || (expectedScopeKey && valid.scopeKey !== expectedScopeKey)) return false
        }
      }
    }
    if (payload.existingPageId) {
      const valid = this.validatePublishedPage(payload.existingPageId)
      if (!valid || (expectedScopeKey && valid.scopeKey !== expectedScopeKey)) return false
    }
    if (row.kind === 'link_relation') {
      if (!payload.sourceKind || !payload.sourceId || !payload.targetKind || !payload.targetId) return false
      const src = this.resolveEndpoint(payload.sourceKind, payload.sourceId)
      const tgt = this.resolveEndpoint(payload.targetKind, payload.targetId)
      if (!src || !tgt || src.scopeKey !== tgt.scopeKey) return false
      if (expectedScopeKey && src.scopeKey !== expectedScopeKey) return false
      if (payload.sourceKind === 'page') {
        const srcPage = this.validatePublishedPage(payload.sourceId)
        if (!srcPage) return false
        if (payload.sourceVersion !== undefined && srcPage.page.version !== payload.sourceVersion) return false
      }
      if (payload.targetKind === 'page') {
        const tgtPage = this.validatePublishedPage(payload.targetId)
        if (!tgtPage) return false
        if (payload.targetVersion !== undefined && tgtPage.page.version !== payload.targetVersion) return false
      }
    }
    if (row.kind === 'merge_pages') {
      if (!payload.sourcePageId || !payload.targetPageId) return false
      const p1 = this.validatePublishedPage(payload.sourcePageId)
      const p2 = this.validatePublishedPage(payload.targetPageId)
      if (!p1 || !p2 || p1.scopeKey !== p2.scopeKey) return false
      if (expectedScopeKey && p1.scopeKey !== expectedScopeKey) return false
      if (payload.sourcePageVersion !== undefined && p1.page.version !== payload.sourcePageVersion) return false
      if (payload.targetPageVersion !== undefined && p2.page.version !== payload.targetPageVersion) return false
    }
    if (row.kind === 'update_summary') {
      const targetNodeId = payload.targetNodeId ?? row.node_id
      if (!targetNodeId) return false
      const node = this.getNodeRow(targetNodeId)
      if (!node || !this.isNodeHealthy(node)) return false
      const nodeScopeKey = scopeKeyFromJson(node.scope_json)
      if (expectedScopeKey && nodeScopeKey && nodeScopeKey !== expectedScopeKey) return false
    }
    return true
  }

  private sanitizeStaleProposalPayload(row: ProposalRow, payload: CatalogProposalPayload): CatalogProposalPayload {
    const expectedScopeKey = scopeKeyFromJson(row.scope_json)
    const isSourceValid = (src: WikiSource): boolean => {
      try {
        const { scopeKey } = resolveEligibleScenarioSources(this.db, [src])
        return !expectedScopeKey || scopeKey === expectedScopeKey
      } catch {
        return false
      }
    }
    const isPageValid = (pageId: string, pinnedVersion?: number): boolean => {
      const valid = this.validatePublishedPage(pageId)
      if (!valid) return false
      if (expectedScopeKey && valid.scopeKey !== expectedScopeKey) return false
      if (pinnedVersion !== undefined && valid.page.version !== pinnedVersion) return false
      return true
    }
    const isNodeValid = (nodeId: string): boolean => {
      const node = this.getNodeRow(nodeId)
      return Boolean(node && this.isNodeHealthy(node))
    }

    const sanitized: CatalogProposalPayload = {}
    if (payload.parentId === null || (payload.parentId && isNodeValid(payload.parentId))) {
      sanitized.parentId = payload.parentId
    }
    if (payload.targetNodeId && isNodeValid(payload.targetNodeId)) {
      sanitized.targetNodeId = payload.targetNodeId
    }
    if (payload.existingPageId && isPageValid(payload.existingPageId)) {
      sanitized.existingPageId = payload.existingPageId
    }
    if (payload.sources) {
      const validSources = payload.sources.filter(isSourceValid)
      if (validSources.length > 0) {
        sanitized.sources = validSources
        if (payload.quotes && validSources.length === payload.sources.length) {
          sanitized.quotes = payload.quotes
        }
      }
    }
    if (payload.entries) {
      const validEntries = payload.entries.filter(entry => {
        if (entry.existingPageId && !isPageValid(entry.existingPageId)) return false
        if (entry.sources.length > 0 && !entry.sources.every(isSourceValid)) return false
        return true
      })
      if (validEntries.length > 0) {
        sanitized.entries = validEntries
      }
    }
    if (payload.sourceKind && payload.sourceId && payload.targetKind && payload.targetId) {
      const src = this.resolveEndpoint(payload.sourceKind, payload.sourceId)
      const tgt = this.resolveEndpoint(payload.targetKind, payload.targetId)
      const srcOk = Boolean(
        src
        && (payload.sourceKind !== 'page' || isPageValid(payload.sourceId, payload.sourceVersion)),
      )
      const tgtOk = Boolean(
        tgt
        && (payload.targetKind !== 'page' || isPageValid(payload.targetId, payload.targetVersion)),
      )
      if (srcOk && tgtOk && src!.scopeKey === tgt!.scopeKey && (!expectedScopeKey || src!.scopeKey === expectedScopeKey)) {
        sanitized.sourceKind = payload.sourceKind
        sanitized.sourceId = payload.sourceId
        if (payload.sourceVersion !== undefined) sanitized.sourceVersion = payload.sourceVersion
        sanitized.targetKind = payload.targetKind
        sanitized.targetId = payload.targetId
        if (payload.targetVersion !== undefined) sanitized.targetVersion = payload.targetVersion
        if (payload.relationType) sanitized.relationType = payload.relationType
      }
    }
    if (payload.sourcePageId && payload.targetPageId) {
      if (
        isPageValid(payload.sourcePageId, payload.sourcePageVersion)
        && isPageValid(payload.targetPageId, payload.targetPageVersion)
      ) {
        sanitized.sourcePageId = payload.sourcePageId
        if (payload.sourcePageVersion !== undefined) sanitized.sourcePageVersion = payload.sourcePageVersion
        sanitized.targetPageId = payload.targetPageId
        if (payload.targetPageVersion !== undefined) sanitized.targetPageVersion = payload.targetPageVersion
      }
    }
    return sanitized
  }

  /** Mark any pending proposals whose underlying sources/pages became withdrawn, superseded, or cross-scope as obsolete. */
  invalidateStaleProposals(): number {
    const pendingRows = this.db.prepare(`
      SELECT * FROM wiki_catalog_proposals WHERE status = 'pending'
    `).all() as unknown as ProposalRow[]

    const obsoleteIds: string[] = []
    for (const row of pendingRows) {
      if (!this.isProposalStillValid(row)) {
        obsoleteIds.push(row.id)
      }
    }
    if (!obsoleteIds.length) return 0

    const now = new Date().toISOString()
    writeTransaction(this.db, () => {
      const stmt = this.db.prepare(`
        UPDATE wiki_catalog_proposals
        SET status = 'obsolete', revision = revision + 1, updated_at = ?
        WHERE id = ? AND status = 'pending'
      `)
      for (const id of obsoleteIds) {
        stmt.run(now, id)
      }
    })
    return obsoleteIds.length
  }

  private resolveValidatedSourcePreviews(
    sources: readonly WikiSource[] | undefined,
    expectedScopeKey: string | null,
    quotes?: ReadonlyArray<{ sourceIndex: number; statement: string; quote: string }>,
  ): CatalogProposalSourcePreview[] {
    if (!sources || !sources.length) return []
    const previews: CatalogProposalSourcePreview[] = []
    const seen = new Set<string>()
    for (let idx = 0; idx < sources.length; idx += 1) {
      const src = sources[idx]!
      const key = `${src.documentId}\0${src.version}\0${src.passageId}`
      if (seen.has(key)) continue
      try {
        const { resolved, scopeKey, scopeLabel } = resolveEligibleScenarioSources(this.db, [src])
        if (expectedScopeKey && scopeKey !== expectedScopeKey) continue
        const eligible = resolved[0]
        if (!eligible) continue
        seen.add(key)
        const normText = normalizeQuoteText(eligible.text)
        let quote = ''
        let statement: string | undefined
        if (quotes) {
          const matchedQuote = quotes.find(q => {
            if (q.sourceIndex !== idx) return false
            const cleanQuote = q.quote.replace(/[\r\n]+/gu, ' ').trim()
            return cleanQuote.length >= 2 && cleanQuote.length <= 160 && normText.includes(normalizeQuoteText(cleanQuote))
          })
          if (matchedQuote) {
            quote = matchedQuote.quote.replace(/[\r\n]+/gu, ' ').trim()
            const cleanStmt = matchedQuote.statement.replace(/[\r\n]+/gu, ' ').trim()
            if (cleanStmt) statement = cleanStmt.slice(0, 280)
          }
        }
        if (!quote) {
          quote = extractVerbatimQuote(eligible.text)
        }
        previews.push({
          documentId: eligible.documentId,
          version: eligible.version,
          passageId: eligible.passageId,
          title: eligible.title,
          section: eligible.section,
          scopeLabel,
          quote,
          ...(statement ? { statement } : {}),
        })
      } catch {
        // Skip invalid/withdrawn/unreviewed/cross-scope source
      }
    }
    return previews
  }

  private resolveValidatedPagePreview(
    pageId: string,
    role: CatalogProposalEndpointPreview['role'],
    expectedScopeKey: string | null,
    pinnedVersion?: number,
  ): CatalogProposalEndpointPreview | null {
    const valid = this.validatePublishedPage(pageId)
    if (!valid) return null
    if (expectedScopeKey && valid.scopeKey !== expectedScopeKey) return null
    if (pinnedVersion !== undefined && valid.page.version !== pinnedVersion) return null
    const sources = this.resolveValidatedSourcePreviews(valid.page.sources, valid.scopeKey)
    return {
      role,
      kind: 'page',
      id: valid.page.id,
      title: valid.page.title,
      version: valid.page.version,
      scopeLabel: valid.scopeLabel,
      sources,
    }
  }

  private resolveValidatedNodePreview(
    nodeId: string,
    role: CatalogProposalEndpointPreview['role'],
    expectedScopeKey: string | null,
    includeMemberSources = false,
  ): CatalogProposalEndpointPreview | null {
    const node = this.getNodeRow(nodeId)
    if (!node || !this.isNodeHealthy(node)) return null
    const nodeScopeKey = scopeKeyFromJson(node.scope_json)
    if (expectedScopeKey && nodeScopeKey && nodeScopeKey !== expectedScopeKey) return null
    let sources: CatalogProposalSourcePreview[] = []
    if (includeMemberSources) {
      const collected: WikiSource[] = []
      const seenKeys = new Set<string>()
      for (const member of this.listValidMembersForNode(node)) {
        if (member.memberKind === 'source_doc' && member.documentId && member.documentVersion && member.passageId) {
          const k = `${member.documentId}\0${member.documentVersion}\0${member.passageId}`
          if (!seenKeys.has(k)) {
            seenKeys.add(k)
            collected.push({
              documentId: member.documentId,
              version: member.documentVersion,
              passageId: member.passageId,
            })
          }
        } else if (member.memberKind === 'wiki_page' && member.pageId) {
          const pageInfo = this.validatePublishedPage(member.pageId)
          if (pageInfo) {
            for (const src of pageInfo.page.sources) {
              const k = `${src.documentId}\0${src.version}\0${src.passageId}`
              if (!seenKeys.has(k)) {
                seenKeys.add(k)
                collected.push(src)
              }
            }
          }
        }
        if (collected.length >= MAX_SCENARIO_SOURCES) break
      }
      sources = this.resolveValidatedSourcePreviews(collected.slice(0, MAX_SCENARIO_SOURCES), nodeScopeKey ?? expectedScopeKey)
    }
    return {
      role,
      kind: 'node',
      id: node.id,
      title: node.title,
      version: node.revision,
      ...(formatScopeFromJson(node.scope_json) ? { scopeLabel: formatScopeFromJson(node.scope_json) } : {}),
      sources,
    }
  }

  private buildProposalEvidence(
    row: ProposalRow,
    payload: CatalogProposalPayload,
    valid: boolean,
  ): CatalogProposalEvidence {
    const expectedScopeKey = scopeKeyFromJson(row.scope_json)
    const allSources: CatalogProposalSourcePreview[] = []
    const seenSources = new Set<string>()
    const addSources = (list: readonly CatalogProposalSourcePreview[]) => {
      for (const item of list) {
        const k = `${item.documentId}\0${item.version}\0${item.passageId}`
        if (!seenSources.has(k)) {
          seenSources.add(k)
          allSources.push(item)
        }
      }
    }
    const items: CatalogProposalItemPreview[] = []
    const endpoints: CatalogProposalEndpointPreview[] = []

    if (row.kind === 'create_topic') {
      if (payload.parentId) {
        const parentEp = this.resolveValidatedNodePreview(payload.parentId, 'parent_node', expectedScopeKey)
        if (parentEp) endpoints.push(parentEp)
      }
      if (payload.entries && payload.entries.length > 0) {
        for (const entry of payload.entries) {
          let entrySources = this.resolveValidatedSourcePreviews(entry.sources, expectedScopeKey, entry.quotes)
          let existingPageTitle: string | undefined
          let existingPageVersion: number | undefined
          if (entry.existingPageId) {
            const pageEp = this.resolveValidatedPagePreview(entry.existingPageId, 'existing_page', expectedScopeKey)
            if (pageEp) {
              existingPageTitle = pageEp.title
              existingPageVersion = pageEp.version
              endpoints.push(pageEp)
              if (!entrySources.length) entrySources = pageEp.sources
            }
          }
          addSources(entrySources)
          items.push({
            title: entry.pageTitle,
            purpose: entry.purpose,
            action: entry.action,
            summary: entry.summary,
            ...(entry.existingPageId ? { existingPageId: entry.existingPageId } : {}),
            ...(existingPageTitle ? { existingPageTitle } : {}),
            ...(existingPageVersion !== undefined ? { existingPageVersion } : {}),
            sources: entrySources,
          })
        }
      } else if (payload.sources && payload.sources.length > 0) {
        const topSources = this.resolveValidatedSourcePreviews(payload.sources, expectedScopeKey, payload.quotes)
        addSources(topSources)
        if (topSources.length > 0) {
          items.push({
            title: row.title,
            purpose: row.purpose,
            summary: valid ? row.summary : '',
            sources: topSources,
          })
        }
      }
    } else if (row.kind === 'attach_member') {
      const targetNodeId = payload.targetNodeId ?? row.node_id
      if (targetNodeId) {
        const nodeEp = this.resolveValidatedNodePreview(targetNodeId, 'target_node', expectedScopeKey)
        if (nodeEp) endpoints.push(nodeEp)
      }
      if (payload.existingPageId) {
        const pageEp = this.resolveValidatedPagePreview(payload.existingPageId, 'existing_page', expectedScopeKey)
        if (pageEp) {
          endpoints.push(pageEp)
          addSources(pageEp.sources)
          items.push({
            title: pageEp.title,
            purpose: row.purpose,
            action: 'attach_existing',
            summary: valid ? row.summary : '',
            existingPageId: pageEp.id,
            existingPageTitle: pageEp.title,
            existingPageVersion: pageEp.version,
            sources: pageEp.sources,
          })
        }
      } else if (payload.sources && payload.sources.length > 0) {
        const topSources = this.resolveValidatedSourcePreviews(payload.sources, expectedScopeKey, payload.quotes)
        addSources(topSources)
        if (topSources.length > 0) {
          items.push({
            title: row.title,
            purpose: row.purpose,
            summary: valid ? row.summary : '',
            sources: topSources,
          })
        }
      }
    } else if (row.kind === 'create_page_draft') {
      const targetNodeId = payload.targetNodeId ?? row.node_id
      if (targetNodeId) {
        const nodeEp = this.resolveValidatedNodePreview(targetNodeId, 'target_node', expectedScopeKey)
        if (nodeEp) endpoints.push(nodeEp)
      }
      const topSources = this.resolveValidatedSourcePreviews(payload.sources, expectedScopeKey, payload.quotes)
      addSources(topSources)
      if (topSources.length > 0) {
        items.push({
          title: row.title,
          purpose: row.purpose,
          action: 'create_draft',
          summary: valid ? row.summary : '',
          sources: topSources,
        })
      }
    } else if (row.kind === 'link_relation') {
      if (payload.sourceKind && payload.sourceId) {
        const srcEp = payload.sourceKind === 'page'
          ? this.resolveValidatedPagePreview(payload.sourceId, 'source', expectedScopeKey, payload.sourceVersion)
          : this.resolveValidatedNodePreview(payload.sourceId, 'source', expectedScopeKey)
        if (srcEp) {
          endpoints.push(srcEp)
          addSources(srcEp.sources)
        }
      }
      if (payload.targetKind && payload.targetId) {
        const tgtEp = payload.targetKind === 'page'
          ? this.resolveValidatedPagePreview(payload.targetId, 'target', expectedScopeKey, payload.targetVersion)
          : this.resolveValidatedNodePreview(payload.targetId, 'target', expectedScopeKey)
        if (tgtEp) {
          endpoints.push(tgtEp)
          addSources(tgtEp.sources)
        }
      }
    } else if (row.kind === 'merge_pages') {
      if (payload.sourcePageId) {
        const srcEp = this.resolveValidatedPagePreview(payload.sourcePageId, 'source', expectedScopeKey, payload.sourcePageVersion)
        if (srcEp) {
          endpoints.push(srcEp)
          addSources(srcEp.sources)
        }
      }
      if (payload.targetPageId) {
        const tgtEp = this.resolveValidatedPagePreview(payload.targetPageId, 'target', expectedScopeKey, payload.targetPageVersion)
        if (tgtEp) {
          endpoints.push(tgtEp)
          addSources(tgtEp.sources)
        }
      }
    } else if (row.kind === 'update_summary') {
      const targetNodeId = payload.targetNodeId ?? row.node_id
      if (targetNodeId) {
        const nodeEp = this.resolveValidatedNodePreview(targetNodeId, 'target_node', expectedScopeKey, true)
        if (nodeEp) {
          endpoints.push(nodeEp)
          addSources(nodeEp.sources)
        }
      }
    }

    return { sources: allSources, items, endpoints }
  }

  listProposals(status: CatalogProposalStatus | 'all' = 'pending'): CatalogProposalView[] {
    this.invalidateStaleProposals()
    const rows = status === 'all'
      ? (this.db.prepare(`
          SELECT * FROM wiki_catalog_proposals ORDER BY updated_at DESC, created_at DESC LIMIT 100
        `).all() as unknown as ProposalRow[])
      : (this.db.prepare(`
          SELECT * FROM wiki_catalog_proposals WHERE status = ? ORDER BY updated_at DESC, created_at DESC LIMIT 100
        `).all(status) as unknown as ProposalRow[])

    return rows.map(row => {
      const rawPayload = JSON.parse(row.payload_json) as CatalogProposalPayload
      const valid = this.isProposalStillValid(row)
      const payload = valid ? rawPayload : this.sanitizeStaleProposalPayload(row, rawPayload)
      const evidence = this.buildProposalEvidence(row, payload, valid)
      return {
        id: row.id,
        kind: row.kind,
        status: row.status,
        revision: row.revision,
        nodeId: row.node_id,
        title: row.title,
        purpose: row.purpose,
        ...(row.department_tag ? { departmentTag: row.department_tag } : {}),
        ...(formatScopeFromJson(row.scope_json) ? { scopeLabel: formatScopeFromJson(row.scope_json) } : {}),
        summary: valid ? row.summary : '',
        reason: row.reason,
        payload,
        evidence,
        draftId: valid ? row.draft_id : null,
        createdNodeId: row.created_node_id,
        createdLinkId: valid ? row.created_link_id : null,
        jobId: row.job_id,
        decidedBy: row.decided_by,
        decidedAt: row.decided_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }
    })
  }

  private buildGroundedScenarioDraft(input: {
    title: string
    aliases?: string[]
    links?: string[]
    sources: WikiSource[]
    quotes?: Array<{ sourceIndex: number; statement: string; quote: string }>
    purpose?: string
  }): WikiPage {
    const { resolved, scopeLabel } = resolveEligibleScenarioSources(this.db, input.sources)
    const verifiedItems: StructuredScenarioItem[] = []
    const usedOrdinals = new Set<number>()

    if (input.quotes) {
      for (const q of input.quotes) {
        const idx = q.sourceIndex
        const src = resolved[idx]
        if (!src) continue
        const normText = normalizeQuoteText(src.text)
        const cleanQuote = q.quote.replace(/[\r\n]+/gu, ' ').trim()
        const cleanStmt = q.statement.replace(/[\r\n]+/gu, ' ').trim()
        if (cleanQuote.length >= 2 && cleanQuote.length <= 160 && cleanStmt && normText.includes(normalizeQuoteText(cleanQuote))) {
          verifiedItems.push({ ordinal: idx + 1, statement: cleanStmt.slice(0, 280), quote: cleanQuote })
          usedOrdinals.add(idx + 1)
        }
      }
    }

    for (let i = 0; i < resolved.length; i += 1) {
      if (usedOrdinals.has(i + 1)) continue
      const src = resolved[i]!
      const quote = extractVerbatimQuote(src.text)
      if (!quote || quote.length < 2) continue
      const statement = `${src.title}（${src.section}）${input.purpose ? ` · ${input.purpose}` : ''}：${quote}`.slice(0, 280)
      verifiedItems.push({ ordinal: i + 1, statement, quote })
    }

    if (!verifiedItems.length) {
      throw new RequestError(400, 'WIKI_SOURCE_EMPTY', '所选原文缺少可用于建稿的实质摘句。')
    }

    const body = formatStructuredScenarioBody({
      scopeLabel,
      verifiedItems,
      exceptions: [],
      conflicts: [],
      unknowns: [],
    })

    const pageId = scenarioPageIdFor(input.title, resolved)
    const aliases = [...new Set([
      ...(input.aliases ?? []),
      ...(input.purpose ? [`${input.title} ${input.purpose}`] : []),
    ].map(a => a.trim()).filter(a => a.length > 0 && a.length <= 100))].slice(0, 32)
    const links = [...new Set((input.links ?? []).filter(l => l !== pageId))]

    return {
      id: pageId,
      title: input.title.trim().slice(0, 200),
      kind: 'scenario',
      body,
      aliases,
      links,
      sources: resolved.map(({ documentId, version, passageId }) => ({ documentId, version, passageId })),
    }
  }

  /** Build a meaningful evidence-based merged W1 target draft from two published pages without modifying or withdrawing either. */
  private buildMergedTargetDraft(sourcePageId: string, targetPageId: string, mergedTitle: string): WikiPage {
    const left = this.validatePublishedPage(sourcePageId)
    const right = this.validatePublishedPage(targetPageId)
    if (!left || !right) {
      throw new RequestError(409, 'WIKI_SOURCE_INVALID', '待合并页面已下线或来源已失效，请刷新后重试。')
    }
    if (left.scopeKey !== right.scopeKey) {
      throw new RequestError(400, 'WIKI_MIXED_SCOPE', '待合并页面的适用范围不一致，无法合并。')
    }

    const combinedSources: WikiSource[] = []
    const sourceKeyToOrdinal = new Map<string, number>()
    const addSource = (src: WikiSource): number => {
      const key = `${src.documentId}\0${src.version}\0${src.passageId}`
      const existing = sourceKeyToOrdinal.get(key)
      if (existing !== undefined) return existing
      combinedSources.push({ documentId: src.documentId, version: src.version, passageId: src.passageId })
      const ord = combinedSources.length
      sourceKeyToOrdinal.set(key, ord)
      return ord
    }

    const remapPage = (page: WikiPage): Map<number, number> => {
      const map = new Map<number, number>()
      page.sources.forEach((src, idx) => {
        const ord = addSource(src)
        map.set(idx + 1, ord)
      })
      return map
    }

    const leftRemap = remapPage(left.page)
    const rightRemap = remapPage(right.page)
    if (combinedSources.length > MAX_SCENARIO_SOURCES) {
      throw new RequestError(
        400,
        'TOO_MANY_SOURCES',
        `待合并页面合计包含 ${combinedSources.length} 段唯一来源原文，超过单页上限（${MAX_SCENARIO_SOURCES} 段），不能截断合并，请先拆分或精简来源。`,
      )
    }
    const { resolved, scopeLabel } = resolveEligibleScenarioSources(this.db, combinedSources)

    const verifiedItems: StructuredScenarioItem[] = []
    const exceptions: StructuredScenarioItem[] = []
    const unknowns: string[] = []
    const seenVerified = new Set<string>()
    const seenExceptions = new Set<string>()
    const seenUnknowns = new Set<string>()

    const absorbPage = (page: WikiPage, remap: Map<number, number>) => {
      let absorbedStructured = false
      if (isStructuredScenarioId(page.id)) {
        try {
          const { resolved: pageResolved, scopeLabel: pageScope } = resolveEligibleScenarioSources(this.db, page.sources)
          const parsed = parseAndValidateStructuredScenarioBody(page.body, pageResolved, pageScope)
          for (const item of parsed.verifiedItems) {
            const newOrd = remap.get(item.ordinal)
            if (!newOrd) continue
            const sig = `${newOrd}\0${normalizeQuoteText(item.quote)}`
            if (seenVerified.has(sig)) continue
            seenVerified.add(sig)
            verifiedItems.push({ ordinal: newOrd, statement: item.statement, quote: item.quote })
          }
          for (const item of parsed.exceptions) {
            const newOrd = remap.get(item.ordinal)
            if (!newOrd) continue
            const sig = `${newOrd}\0${normalizeQuoteText(item.quote)}`
            if (seenExceptions.has(sig)) continue
            seenExceptions.add(sig)
            exceptions.push({ ordinal: newOrd, statement: item.statement, quote: item.quote })
          }
          for (const note of parsed.conflictsAndUnknowns) {
            const cleaned = note.replace(/^待核实[：:]\s*/u, '').trim()
            if (cleaned && !seenUnknowns.has(cleaned)) {
              seenUnknowns.add(cleaned)
              unknowns.push(cleaned)
            }
          }
          absorbedStructured = true
        } catch {
          absorbedStructured = false
        }
      }
      if (!absorbedStructured) {
        page.sources.forEach((_src, idx) => {
          const newOrd = remap.get(idx + 1)
          if (!newOrd) return
          const eligible = resolved[newOrd - 1]
          if (!eligible) return
          const quote = extractVerbatimQuote(eligible.text)
          const sig = `${newOrd}\0${normalizeQuoteText(quote)}`
          if (!quote || seenVerified.has(sig)) return
          seenVerified.add(sig)
          verifiedItems.push({
            ordinal: newOrd,
            statement: `${page.title}（${eligible.section}）：${quote}`.slice(0, 280),
            quote,
          })
        })
      }
    }

    absorbPage(left.page, leftRemap)
    absorbPage(right.page, rightRemap)

    if (!verifiedItems.length) {
      throw new RequestError(400, 'WIKI_SOURCE_EMPTY', '合并草稿缺少有效的原文摘句依据。')
    }

    const title = mergedTitle.trim().slice(0, 200)
    const mergedPageId = scenarioPageIdFor(title, combinedSources)
    const aliases = [...new Set([
      left.page.title,
      right.page.title,
      ...left.page.aliases,
      ...right.page.aliases,
    ].map(a => a.trim()).filter(a => a.length > 0 && a.length <= 100 && a !== title))].slice(0, 32)
    // Preserve original links from both pages (excluding self & the two pages being merged).
    const preservedLinks = [...new Set([
      ...left.page.links,
      ...right.page.links,
    ].filter(id => id !== mergedPageId && id !== sourcePageId && id !== targetPageId))]

    const body = formatStructuredScenarioBody({
      scopeLabel,
      verifiedItems: verifiedItems.slice(0, 20),
      exceptions: exceptions.slice(0, 20),
      conflicts: [],
      unknowns: [
        ...unknowns,
        `合并来源页：${left.page.id}@v${left.page.version}、${right.page.id}@v${right.page.version}（发布前原页与原链接保持不变，发布后可由审核员单独撤回旧页）`,
      ].slice(0, 12),
    })

    return {
      id: mergedPageId,
      title,
      kind: 'scenario',
      body,
      aliases,
      links: preservedLinks,
      sources: combinedSources,
    }
  }

  /** POST /api/wiki/catalog/proposals/:id/decision */
  decideProposal(id: string, body: unknown, actor: string): CatalogProposalDecisionResult {
    validateCatalogId(id, '建议编号')
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new RequestError(400, 'INVALID_INPUT', '请提供审核决策参数。')
    }
    const input = body as Record<string, unknown>
    const revision = validatePositiveRevision(input.revision)
    const action = input.action
    if (action !== 'approve' && action !== 'reject') {
      throw new RequestError(400, 'INVALID_INPUT', '审核动作必须是 approve 或 reject。')
    }

    const row = this.db.prepare(`SELECT * FROM wiki_catalog_proposals WHERE id = ? LIMIT 1`).get(id) as unknown as ProposalRow | undefined
    if (!row) {
      throw new RequestError(404, 'NOT_FOUND', '找不到指定的编目建议。')
    }
    if (row.status !== 'pending' || row.revision !== revision) {
      throw new RequestError(409, 'WIKI_CHANGED', '该建议已被处理或版本已变化，请刷新后重试。')
    }

    const now = new Date().toISOString()

    if (action === 'reject') {
      return writeTransaction(this.db, () => {
        const nextRev = row.revision + 1
        const res = this.db.prepare(`
          UPDATE wiki_catalog_proposals
          SET status = 'rejected', revision = ?, decided_by = ?, decided_at = ?, updated_at = ?
          WHERE id = ? AND status = 'pending' AND revision = ?
        `).run(nextRev, actor, now, now, id, revision)
        if (Number(res.changes) !== 1) {
          throw new RequestError(409, 'WIKI_CHANGED', '该建议已被处理或版本已变化，请刷新后重试。')
        }
        return { id, status: 'rejected', revision: nextRev }
      })
    }

    const edits = (input.edits && typeof input.edits === 'object' && !Array.isArray(input.edits)
      ? input.edits as Record<string, unknown>
      : input)
    const rawEditedTitle = optionalTrimmedString(edits.title, '标题', 200)
    const rawEditedPurpose = optionalTrimmedString(edits.purpose, '用途', 120)
    const rawEditedSummary = optionalTrimmedString(edits.summary, '摘要', 500)
    const rawEditedDept = optionalTrimmedString(edits.departmentTag, '部门标签', 60)
    const rawParentId = edits.parentId
    let editedParentId: string | null | undefined
    if (rawParentId === null || rawParentId === '') {
      editedParentId = null
    } else if (rawParentId !== undefined) {
      editedParentId = validateCatalogId(rawParentId, '父目录编号')
    }
    const editedTargetNodeId = edits.targetNodeId !== undefined
      ? validateCatalogId(edits.targetNodeId, '目标目录编号')
      : undefined
    const createDraftFlag = typeof edits.createDraft === 'boolean' ? edits.createDraft : undefined
    if (edits.createDirectory !== undefined && typeof edits.createDirectory !== 'boolean') {
      throw new RequestError(400, 'INVALID_INPUT', 'createDirectory 必须是布尔值。')
    }
    const createDirectoryFlag = edits.createDirectory === true

    const outcome = writeTransaction(this.db, (): { kind: 'stale' } | { kind: 'approved'; result: CatalogProposalDecisionResult } => {
      const fresh = this.db.prepare(`SELECT * FROM wiki_catalog_proposals WHERE id = ? LIMIT 1`).get(id) as unknown as ProposalRow | undefined
      if (!fresh) {
        throw new RequestError(404, 'NOT_FOUND', '找不到指定的编目建议。')
      }
      if (fresh.status !== 'pending' || fresh.revision !== revision) {
        throw new RequestError(409, 'WIKI_CHANGED', '该建议已被处理或版本已变化，请刷新后重试。')
      }

      if (!this.isProposalStillValid(fresh)) {
        this.db.prepare(`
          UPDATE wiki_catalog_proposals
          SET status = 'obsolete', revision = revision + 1, updated_at = ?
          WHERE id = ? AND status = 'pending' AND revision = ?
        `).run(now, id, revision)
        return { kind: 'stale' }
      }

      const editedTitle = rawEditedTitle || fresh.title
      const editedPurpose = rawEditedPurpose ?? fresh.purpose
      const editedSummary = rawEditedSummary ?? fresh.summary
      const editedDept = (rawEditedDept !== undefined ? rawEditedDept : (fresh.department_tag ?? '')) || undefined
      const payload = JSON.parse(fresh.payload_json) as CatalogProposalPayload
      const proposalScopeKey = scopeKeyFromJson(fresh.scope_json)

      let createdDraftId: string | undefined
      const createdDraftIds: string[] = []
      let createdPageId: string | undefined
      let createdNodeId: string | undefined
      let directoryNodeId: string | undefined
      let memberId: string | undefined
      let createdLinkId: string | undefined

      if (fresh.kind === 'create_topic') {
        let effectiveScopeJson = fresh.scope_json
        let effectiveScopeKey = proposalScopeKey
        if (!effectiveScopeKey) {
          const sampleSources = payload.entries?.find(e => e.sources.length > 0)?.sources ?? payload.sources
          if (sampleSources && sampleSources.length > 0) {
            const resolved = resolveEligibleScenarioSources(this.db, sampleSources)
            effectiveScopeKey = resolved.scopeKey
            effectiveScopeJson = resolved.resolved[0]?.scope ? JSON.stringify(resolved.resolved[0].scope) : null
          }
        }

        const baseParentId = editedParentId !== undefined ? editedParentId : (payload.parentId ?? null)
        let baseParent: NodeRow | undefined
        if (baseParentId !== null) {
          baseParent = this.getNodeRow(baseParentId)
          if (!baseParent) {
            throw new RequestError(404, 'NOT_FOUND', '指定的父目录节点不存在。')
          }
          this.assertParentAcceptsChildScope(baseParent, effectiveScopeKey)
          if (fresh.node_id && this.wouldCreateNodeCycle(fresh.node_id, baseParentId)) {
            throw new RequestError(400, 'INVALID_INPUT', '目录层级不能形成循环引用。')
          }
        }

        let topicParentId: string | null = baseParentId
        if (createDirectoryFlag) {
          if (!editedDept) {
            throw new RequestError(400, 'INVALID_INPUT', '启用创建部门目录时，请提供非空的部门标签 departmentTag。')
          }
          if (!effectiveScopeKey || !effectiveScopeJson) {
            throw new RequestError(400, 'WIKI_MIXED_SCOPE', '缺少明确的适用范围，无法创建或复用部门目录。')
          }
          if (baseParent && this.matchesDepartmentDirectory(baseParent, editedDept, effectiveScopeKey)) {
            directoryNodeId = baseParent.id
          } else {
            const reusableDir = this.findReusableDepartmentDirectory(baseParentId, editedDept, effectiveScopeKey)
            if (reusableDir) {
              directoryNodeId = reusableDir.id
            } else {
              const createdDir = this.ensureNode({
                parentId: baseParentId,
                kind: 'directory',
                title: editedDept,
                summary: '',
                departmentTag: editedDept,
                scopeJson: effectiveScopeJson,
                actor,
              })
              directoryNodeId = createdDir.id
            }
          }
          topicParentId = directoryNodeId
        }

        const node = this.ensureNode({
          parentId: topicParentId,
          kind: 'topic',
          title: editedTitle,
          summary: editedSummary,
          departmentTag: editedDept,
          scopeJson: effectiveScopeJson,
          actor,
        })
        createdNodeId = node.id

        const shouldDraft = createDraftFlag ?? true
        if (payload.entries && payload.entries.length > 0) {
          for (let i = 0; i < payload.entries.length; i += 1) {
            const entry = payload.entries[i]!
            if (shouldDraft && entry.action === 'create_draft' && entry.sources.length > 0) {
              const draftTitle = payload.entries.length === 1 && editedTitle !== fresh.title
                ? editedTitle
                : entry.pageTitle
              const page = this.buildGroundedScenarioDraft({
                title: draftTitle,
                sources: entry.sources,
                quotes: entry.quotes,
                purpose: entry.purpose,
              })
              const draft = this.wiki.proposeInTransaction(page, actor)
              createdDraftIds.push(draft.id)
              if (!createdDraftId) {
                createdDraftId = draft.id
                createdPageId = draft.page.id
              }
              this.recordDraftMemberBindingTx({
                nodeId: node.id,
                pageId: draft.page.id,
                draftId: draft.id,
                purpose: entry.purpose,
                scopeJson: effectiveScopeJson,
                departmentTag: editedDept,
                actor,
                now,
              })
            }
            if (entry.action === 'attach_existing' && entry.existingPageId) {
              memberId = this.attachMemberTx({
                nodeId: node.id,
                memberKind: 'wiki_page',
                pageId: entry.existingPageId,
                purpose: entry.purpose,
                scopeJson: effectiveScopeJson,
                departmentTag: editedDept,
                actor,
                now,
              })
            } else {
              for (const src of entry.sources) {
                memberId = this.attachMemberTx({
                  nodeId: node.id,
                  memberKind: 'source_doc',
                  documentId: src.documentId,
                  documentVersion: src.version,
                  passageId: src.passageId,
                  purpose: entry.purpose,
                  scopeJson: effectiveScopeJson,
                  departmentTag: editedDept,
                  actor,
                  now,
                })
              }
            }
          }
        } else if (payload.sources && payload.sources.length > 0) {
          for (const src of payload.sources) {
            memberId = this.attachMemberTx({
              nodeId: node.id,
              memberKind: 'source_doc',
              documentId: src.documentId,
              documentVersion: src.version,
              passageId: src.passageId,
              purpose: editedPurpose,
              scopeJson: effectiveScopeJson,
              departmentTag: editedDept,
              actor,
              now,
            })
          }
        }
      } else if (fresh.kind === 'attach_member') {
        const targetNodeId = editedTargetNodeId ?? payload.targetNodeId ?? fresh.node_id
        if (!targetNodeId) {
          throw new RequestError(400, 'INVALID_INPUT', '挂接建议缺少目标目录节点。')
        }
        const node = this.getNodeRow(targetNodeId)
        if (!node) throw new RequestError(404, 'NOT_FOUND', '目标目录节点不存在。')
        createdNodeId = node.id

        let memberScopeKey = proposalScopeKey
        let memberScopeJson = fresh.scope_json
        if (payload.existingPageId) {
          const pageInfo = this.validatePublishedPage(payload.existingPageId)
          if (!pageInfo) {
            throw new RequestError(409, 'WIKI_SOURCE_INVALID', '挂接页面不存在、未发布或来源已失效。')
          }
          memberScopeKey = pageInfo.scopeKey
          memberScopeJson = memberScopeJson ?? pageInfo.scopeJson
        } else if (payload.sources && payload.sources.length > 0) {
          const resolved = resolveEligibleScenarioSources(this.db, payload.sources)
          memberScopeKey = resolved.scopeKey
          memberScopeJson = memberScopeJson ?? (resolved.resolved[0]?.scope ? JSON.stringify(resolved.resolved[0].scope) : null)
        }
        this.assertNodeAcceptsScope(node, memberScopeKey)
        const wasNodeHealthy = this.isNodeHealthy(node)

        if (payload.existingPageId) {
          memberId = this.attachMemberTx({
            nodeId: node.id,
            memberKind: 'wiki_page',
            pageId: payload.existingPageId,
            purpose: editedPurpose,
            scopeJson: memberScopeJson,
            departmentTag: editedDept,
            actor,
            now,
          })
        } else if (payload.sources && payload.sources.length > 0) {
          for (const src of payload.sources) {
            memberId = this.attachMemberTx({
              nodeId: node.id,
              memberKind: 'source_doc',
              documentId: src.documentId,
              documentVersion: src.version,
              passageId: src.passageId,
              purpose: editedPurpose,
              scopeJson: memberScopeJson,
              departmentTag: editedDept,
              actor,
              now,
            })
          }
        }

        // Update ONLY this target node's summary & revision and its ancestors (without leaking stale prior summary).
        const baseSummary = wasNodeHealthy ? node.summary : ''
        const updatedSummary = editedSummary || (baseSummary ? `${baseSummary}；${editedTitle}` : editedTitle).slice(0, 300)
        this.db.prepare(`
          UPDATE wiki_catalog_nodes
          SET summary = ?, candidate_summary = NULL, revision = revision + 1, updated_by = ?, updated_at = ?
          WHERE id = ?
        `).run(updatedSummary, actor, now, node.id)
        this.propagateAncestorSummaries(node.parent_id, actor, now)
      } else if (fresh.kind === 'create_page_draft') {
        const sources = payload.sources ?? []
        const resolved = resolveEligibleScenarioSources(this.db, sources)
        const draftScopeKey = proposalScopeKey ?? resolved.scopeKey
        const draftScopeJson = fresh.scope_json ?? (resolved.resolved[0]?.scope ? JSON.stringify(resolved.resolved[0].scope) : null)

        const targetNodeId = editedTargetNodeId ?? payload.targetNodeId ?? fresh.node_id
        let targetNode: NodeRow | undefined
        if (targetNodeId) {
          targetNode = this.getNodeRow(targetNodeId)
          if (!targetNode) {
            throw new RequestError(404, 'NOT_FOUND', '目标目录节点不存在。')
          }
          this.assertNodeAcceptsScope(targetNode, draftScopeKey)
        }

        const page = this.buildGroundedScenarioDraft({
          title: editedTitle,
          sources,
          quotes: payload.quotes,
          purpose: editedPurpose,
        })
        const draft = this.wiki.proposeInTransaction(page, actor)
        createdDraftId = draft.id
        createdPageId = draft.page.id

        if (targetNode) {
          createdNodeId = targetNode.id
          const wasNodeHealthy = this.isNodeHealthy(targetNode)
          this.recordDraftMemberBindingTx({
            nodeId: targetNode.id,
            pageId: draft.page.id,
            draftId: draft.id,
            purpose: editedPurpose,
            scopeJson: draftScopeJson,
            departmentTag: editedDept,
            actor,
            now,
          })
          for (const src of sources) {
            memberId = this.attachMemberTx({
              nodeId: targetNode.id,
              memberKind: 'source_doc',
              documentId: src.documentId,
              documentVersion: src.version,
              passageId: src.passageId,
              purpose: editedPurpose,
              scopeJson: draftScopeJson,
              departmentTag: editedDept,
              actor,
              now,
            })
          }
          const updatedSummary = editedSummary || (wasNodeHealthy ? targetNode.summary : '')
          this.db.prepare(`
            UPDATE wiki_catalog_nodes
            SET summary = ?, candidate_summary = NULL, revision = revision + 1, updated_by = ?, updated_at = ?
            WHERE id = ?
          `).run(updatedSummary, actor, now, targetNode.id)
          this.propagateAncestorSummaries(targetNode.parent_id, actor, now)
        }
      } else if (fresh.kind === 'merge_pages') {
        if (!payload.sourcePageId || !payload.targetPageId) {
          throw new RequestError(400, 'INVALID_INPUT', '合并建议缺少来源页面编号。')
        }
        const mergedPage = this.buildMergedTargetDraft(payload.sourcePageId, payload.targetPageId, editedTitle)
        const draft = this.wiki.proposeInTransaction(mergedPage, actor)
        createdDraftId = draft.id
        createdPageId = draft.page.id
      } else if (fresh.kind === 'link_relation') {
        const relationType = (edits.relationType as CatalogLinkRelation | undefined) ?? payload.relationType
        if (!relationType || !VALID_RELATIONS.has(relationType)) {
          throw new RequestError(400, 'INVALID_INPUT', '关联关系类型无效。')
        }
        if (!payload.sourceKind || !payload.sourceId || !payload.targetKind || !payload.targetId) {
          throw new RequestError(400, 'INVALID_INPUT', '关联建议缺少来源或目标对象。')
        }
        const src = this.resolveEndpoint(payload.sourceKind, payload.sourceId)
        const tgt = this.resolveEndpoint(payload.targetKind, payload.targetId)
        if (!src || !tgt || src.scopeKey !== tgt.scopeKey) {
          throw new RequestError(409, 'WIKI_SOURCE_INVALID', '关联两端已失效或范围不一致。')
        }
        if (this.wouldCreateLinkCycle(payload.sourceKind, payload.sourceId, payload.targetKind, payload.targetId)) {
          throw new RequestError(400, 'INVALID_INPUT', '关联关系不能形成循环引用。')
        }
        const existingLink = this.db.prepare(`
          SELECT id, revision FROM wiki_catalog_links
          WHERE source_kind = ? AND source_id = ? AND target_kind = ? AND target_id = ? AND relation_type = ?
          LIMIT 1
        `).get(payload.sourceKind, payload.sourceId, payload.targetKind, payload.targetId, relationType) as {
          id: string
          revision: number
        } | undefined

        if (existingLink) {
          this.db.prepare(`
            UPDATE wiki_catalog_links
            SET status = 'active', suppressed = 0, origin = 'reviewer', scope_json = ?,
                reason = ?, revision = revision + 1, revoked_by = NULL, revoked_at = NULL, updated_at = ?
            WHERE id = ?
          `).run(src.scopeJson, fresh.reason, now, existingLink.id)
          createdLinkId = existingLink.id
        } else {
          createdLinkId = randomUUID()
          this.db.prepare(`
            INSERT INTO wiki_catalog_links (
              id, source_kind, source_id, target_kind, target_id,
              relation_type, origin, scope_json, reason, revision,
              status, suppressed, created_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'reviewer', ?, ?, 1, 'active', 0, ?, ?, ?)
          `).run(
            createdLinkId,
            payload.sourceKind,
            payload.sourceId,
            payload.targetKind,
            payload.targetId,
            relationType,
            src.scopeJson,
            fresh.reason,
            actor,
            now,
            now,
          )
        }
      } else if (fresh.kind === 'update_summary') {
        const originalTargetNodeId = payload.targetNodeId ?? fresh.node_id
        if (editedTargetNodeId && originalTargetNodeId && editedTargetNodeId !== originalTargetNodeId) {
          throw new RequestError(400, 'INVALID_INPUT', '摘要更新建议不允许修改目标目录节点。')
        }
        const targetNodeId = editedTargetNodeId ?? originalTargetNodeId
        if (!targetNodeId) throw new RequestError(400, 'INVALID_INPUT', '摘要更新建议缺少目标节点。')
        const node = this.getNodeRow(targetNodeId)
        if (!node) throw new RequestError(404, 'NOT_FOUND', '目标目录节点不存在。')
        this.assertNodeAcceptsScope(node, proposalScopeKey)
        if (!this.isNodeHealthy(node)) {
          throw new RequestError(409, 'WIKI_STALE', '目标目录节点包含已失效成员，无法更新摘要。')
        }
        createdNodeId = node.id
        this.db.prepare(`
          UPDATE wiki_catalog_nodes
          SET summary = ?, candidate_summary = NULL, revision = revision + 1, updated_by = ?, updated_at = ?
          WHERE id = ?
        `).run(editedSummary, actor, now, node.id)
        this.propagateAncestorSummaries(node.parent_id, actor, now)
      }

      const nextRev = fresh.revision + 1
      const updateRes = this.db.prepare(`
        UPDATE wiki_catalog_proposals
        SET status = 'approved',
            revision = ?,
            title = ?,
            purpose = ?,
            department_tag = ?,
            summary = ?,
            draft_id = COALESCE(?, draft_id),
            created_node_id = COALESCE(?, created_node_id),
            created_link_id = COALESCE(?, created_link_id),
            decided_by = ?,
            decided_at = ?,
            updated_at = ?
        WHERE id = ? AND status = 'pending' AND revision = ?
      `).run(
        nextRev,
        editedTitle,
        editedPurpose,
        editedDept ?? null,
        editedSummary,
        createdDraftId ?? null,
        createdNodeId ?? null,
        createdLinkId ?? null,
        actor,
        now,
        now,
        id,
        revision,
      )
      if (Number(updateRes.changes) !== 1) {
        throw new RequestError(409, 'WIKI_CHANGED', '该建议已被处理或版本已变化，请刷新后重试。')
      }

      return {
        kind: 'approved',
        result: {
          id,
          status: 'approved',
          revision: nextRev,
          ...(createdNodeId ? { nodeId: createdNodeId } : {}),
          ...(directoryNodeId ? { directoryNodeId } : {}),
          ...(memberId ? { memberId } : {}),
          ...(createdLinkId ? { linkId: createdLinkId } : {}),
          ...(createdDraftId ? { draftId: createdDraftId } : {}),
          ...(createdDraftIds.length > 0 ? { draftIds: createdDraftIds } : {}),
          ...(createdPageId ? { pageId: createdPageId } : {}),
        },
      }
    })

    if (outcome.kind === 'stale') {
      throw new RequestError(409, 'WIKI_STALE', '关联原文或页面已更新、撤回或跨范围，旧建议已自动失效，请刷新。')
    }
    return outcome.result
  }

  getJob(id: string): CatalogJobView {
    validateCatalogId(id, '任务编号')
    const row = this.db.prepare(`SELECT * FROM wiki_catalog_jobs WHERE id = ? LIMIT 1`).get(id) as unknown as CatalogJobRow | undefined
    if (!row) throw new RequestError(404, 'NOT_FOUND', '找不到指定的编目任务。')
    return toCatalogJobView(row)
  }

  listJobs(limit = 20): CatalogJobView[] {
    const rows = this.db.prepare(`
      SELECT * FROM wiki_catalog_jobs
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(limit) as unknown as CatalogJobRow[]
    return rows.map(toCatalogJobView)
  }

  /** Helper to query active reviewed shared policy passages for a document (usable only). */
  loadUsableDocPassages(documentId: string, version: string, limit = 6): EligibleScenarioSource[] {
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

    const result: EligibleScenarioSource[] = []
    for (const row of rows) {
      const text = String(row.text)
      if (!isUsableKnowledgePassage(text)) continue
      const scopeJson = typeof row.scopeJson === 'string' ? row.scopeJson : null
      if (!scopeJson) continue
      let scope: KnowledgeScope
      try {
        scope = decodeScope(scopeJson)
      } catch {
        continue
      }
      if (!canonicalScopeKey(scope)) continue
      result.push({
        documentId: String(row.documentId),
        version: String(row.version),
        passageId: String(row.passageId),
        title: String(row.title),
        section: String(row.section),
        status: 'reviewed',
        scope,
        text,
      })
      if (result.length >= limit) break
    }
    return result
  }
}
