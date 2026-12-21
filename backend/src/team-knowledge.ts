import { trialSubject, words } from './agent/terms.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type { SearchConditions } from './contracts.js'
import { capKnowledgeCatalog, documentPassageLimit, isUsableKnowledgePassage } from './knowledge.js'
import type { KnowledgeCatalogEntry, KnowledgeFileDocument, KnowledgePassage } from './knowledge.js'

const idPrefix = 'linked-team.'
const employee = { userId: 'workbench-reader', role: 'employee' } as const

type RankHint = { query: string; scenario?: string; task?: string }
type RankItems = <T extends { citationId: string; title: string; text: string }>(items: readonly T[], hint: RankHint) => T[]
type LinkedCitation = {
  citationId: string; title: string; locator: string; text: string; source?: string
  scope?: KnowledgePassage['scope']; visibility: 'public' | 'private'
}
type LinkedService = {
  retrieve(input: RankHint & { viewer: typeof employee; conditions: SearchConditions; purpose: 'mixed' }): { documents: LinkedCitation[] }
  preview(viewer: typeof employee, citationId: string): { status: 'ok'; detail: LinkedCitation } | { status: 'forbidden' | 'not_found' }
}
type LinkedStore = {
  searchSamples(query: string, conditions: SearchConditions): KnowledgePassage[]
  preview(documentId: string, version: string, passageId: string): KnowledgePassage | null
  isCurrent(documentId: string, version: string): boolean
}
type LinkedPackage = {
  KnowledgeService: new (db: DatabaseSync) => LinkedService
  KnowledgeStore: new (db: DatabaseSync) => LinkedStore
}

const scenarios = {
  refund: words('退费', '退款', '返款'),
  trial: trialSubject,
}
const trialTasks = {
  reschedule: words('改约', '改期', '调期', '时间冲突', '冲突了'),
  booking: words('预约', '安排', '排课', '留位', '名额', '能直接排', '直接约'),
}

function rankHint(query: string): RankHint {
  if (scenarios.refund.test(query)) return { query, scenario: 'refund' }
  if (scenarios.trial.test(query)) {
    if (trialTasks.reschedule.test(query)) return { query, scenario: 'trial', task: 'reschedule' }
    if (trialTasks.booking.test(query)) return { query, scenario: 'trial', task: 'booking' }
  }
  return { query }
}

function linkedPassage(citation: LinkedCitation): KnowledgePassage | null {
  const match = /^document:([a-z\d._-]{1,68}):([a-z\d._-]{1,80}):(p[1-9]\d*)$/i.exec(citation.citationId)
  if (!match || citation.visibility !== 'public') return null
  const [, id, version, passageId] = match
  return {
    documentId: idPrefix + id, version: version!, passageId: passageId!,
    title: citation.title, section: citation.locator, text: citation.text,
    source: citation.source ?? citation.title, status: 'reviewed', scope: citation.scope, visibility: 'team', category: 'policy',
  }
}

type LinkedPassageRow = { documentId: string; version: string; passageId: string }
const publicPassages = `
  SELECT d.document_id AS documentId, d.version, p.passage_id AS passageId
  FROM knowledge_documents d
  JOIN knowledge_passages p ON p.document_id = d.document_id AND p.version = d.version
  LEFT JOIN knowledge_passage_rules r ON r.passage_row_id = p.row_id
  WHERE d.withdrawn = 0
    AND ((d.status = 'sample' AND d.sample_active = 1) OR (d.status = 'reviewed' AND d.active = 1 AND d.published = 1))
    AND COALESCE(r.visibility, 'public') = 'public'
`

export const isLinkedKnowledgeId = (id: string) => id.startsWith(idPrefix)

function visibleMarkdown(passages: KnowledgePassage[]): string {
  let previousSection: string | undefined
  return passages.flatMap(({ section, text }) => {
    const heading = section === previousSection ? [] : [`## ${section.replace(/[\r\n]+/gu, ' ')}`]
    previousSection = section
    return [...heading, text]
  }).join('\n\n') + '\n'
}

export class TeamKnowledge {
  private readonly fileCatalog = new Map<string, KnowledgeFileDocument>()
  private readonly service: LinkedService
  private readonly samples: LinkedStore
  private readonly catalogEntries: KnowledgeCatalogEntry[]
  private readonly documents: NonNullable<ReturnType<TeamKnowledge['document']>>[]

  constructor(
    private readonly db: DatabaseSync,
    library: LinkedPackage,
    private readonly prefer: RankItems,
    private readonly cleanUp: () => void,
  ) {
    this.service = new library.KnowledgeService(db)
    this.samples = new library.KnowledgeStore(db)
    db.exec('PRAGMA query_only = ON')
    const groups = [...this.currentDocuments()]
    this.documents = groups.flatMap((passages) => {
      const document = this.document(passages)
      if (!document) return []
      const { id, title, reviewStatus } = document
      this.fileCatalog.set(id, { documentId: id, title, status: reviewStatus, ownerSession: null,
        markdownSize: Buffer.byteLength(visibleMarkdown(passages)) })
      return [document]
    })
    this.catalogEntries = this.buildCatalog(groups)
  }

  rank<T extends KnowledgePassage>(passages: readonly T[], query: string): T[] {
    const items = passages.map((passage) => ({
      passage, citationId: passage.documentId, title: passage.title,
      text: `${passage.section}\n${passage.text}`,
    }))
    return this.prefer(items, rankHint(query)).map(({ passage }) => passage)
      .sort((left, right) => Number(left.category === 'leader_script') - Number(right.category === 'leader_script'))
  }

  search(query: string, conditions: SearchConditions = {}): KnowledgePassage[] {
    const reviewed = this.service.retrieve({ ...rankHint(query), viewer: employee, conditions, purpose: 'mixed' })
    const formal = reviewed.documents.map(linkedPassage).filter((passage) => passage !== null)
    const samples = this.samples.searchSamples(query, conditions).flatMap((passage) => {
      const visible = this.preview(idPrefix + passage.documentId, passage.version, passage.passageId)
      return visible ? [visible] : []
    })
    return [...formal, ...samples]
  }

  preview(documentId: string, version: string, passageId: string): KnowledgePassage | null {
    const sourceId = documentId.slice(idPrefix.length)
    const entry = this.samples.preview(sourceId, version, passageId)
    if (!entry) return null
    if (entry.status === 'reviewed') {
      const result = this.service.preview(employee, `document:${sourceId}:${version}:${passageId}`)
      return result.status === 'ok' ? linkedPassage(result.detail) : null
    }
    const privatePassage = this.db.prepare(`
      SELECT 1 FROM knowledge_passage_rules r JOIN knowledge_passages p ON p.row_id = r.passage_row_id
      WHERE p.document_id = ? AND p.version = ? AND p.passage_id = ? AND r.visibility = 'private'
    `).get(sourceId, version, passageId)
    return privatePassage ? null : { ...entry, documentId, visibility: 'team', category: 'policy' }
  }

  isCurrent(documentId: string, version: string) {
    return this.samples.isCurrent(documentId.slice(idPrefix.length), version)
  }

  isCurrentPassage(documentId: string, version: string, passageId: string): boolean {
    if (!isLinkedKnowledgeId(documentId)) return false
    return Boolean(this.db.prepare(`${publicPassages}
      AND d.document_id = ? AND d.version = ? AND p.passage_id = ?
    `).get(documentId.slice(idPrefix.length), version, passageId))
  }

  private document(passages: KnowledgePassage[]) {
    const first = passages[0]
    if (!first) return undefined
    return {
      id: first.documentId, title: first.title, name: first.title, version: first.version,
      source: first.source, reviewStatus: first.status, visibility: 'team' as const, category: 'policy' as const,
      status: 'ready' as const, updatedAt: '', passageCount: passages.length,
    }
  }

  private visible(rows: LinkedPassageRow[]) {
    return rows.map((row) => this.preview(idPrefix + row.documentId, row.version, row.passageId))
      .filter((passage) => passage !== null)
  }

  private currentDocuments() {
    const rows = this.db.prepare(`${publicPassages} ORDER BY d.title, d.document_id, d.status = 'reviewed' DESC, p.row_id`)
      .all() as LinkedPassageRow[]
    const groups = new Map<string, KnowledgePassage[]>()
    for (const passage of this.visible(rows)) {
      const group = groups.get(passage.documentId)
      if (!group) groups.set(passage.documentId, [passage])
      else if (group[0]?.version === passage.version) group.push(passage)
    }
    return groups.values()
  }

  list() {
    return this.documents.map((document) => ({ ...document }))
  }

  fileDocuments(documentId?: string): KnowledgeFileDocument[] {
    if (documentId === undefined) return [...this.fileCatalog.values()]
    const document = this.fileCatalog.get(documentId)
    return document ? [document] : []
  }

  downloadMarkdown(documentId: string): string | undefined {
    if (!this.fileCatalog.has(documentId)) return undefined
    const detail = this.detail(documentId)
    return detail && visibleMarkdown(detail.passages)
  }

  catalog(): KnowledgeCatalogEntry[] {
    return structuredClone(this.catalogEntries)
  }

  private buildCatalog(groups: KnowledgePassage[][]): KnowledgeCatalogEntry[] {
    const entries: KnowledgeCatalogEntry[] = []
    for (const passages of groups) {
      const first = passages[0]
      if (!first) continue
      const { documentId, version, title, status, scope } = first
      entries.push({ documentId, version, title, status, visibility: 'team', category: 'policy',
        sections: passages.map(({ section }) => section), ...(scope ? { scope } : {}) })
    }
    return capKnowledgeCatalog(entries)
  }

  readDocument(documentId: string, sectionQuery?: string): KnowledgePassage[] {
    if (!isLinkedKnowledgeId(documentId)) return []
    const section = sectionQuery?.trim().toLowerCase() ?? ''
    return (this.detail(documentId)?.passages ?? [])
      .filter((passage) => passage.section.toLowerCase().includes(section) && isUsableKnowledgePassage(passage.text))
      .slice(0, documentPassageLimit)
  }

  detail(documentId: string, version?: string) {
    const rows = this.db.prepare(`${publicPassages}
      AND d.document_id = ? AND (? IS NULL OR d.version = ?)
      ORDER BY d.status = 'reviewed' DESC, p.row_id
    `).all(documentId.slice(idPrefix.length), version ?? null, version ?? null) as LinkedPassageRow[]
    const visible = this.visible(rows)
    const passages = visible.filter((passage) => passage.version === visible[0]?.version)
    const description = this.document(passages)
    return description ? { ...description, passages } : undefined
  }

  close() {
    try {
      this.db.close()
    } finally {
      this.cleanUp()
    }
  }
}

export async function loadTeamKnowledge(env = process.env): Promise<TeamKnowledge | undefined> {
  const entry = env.WORKBENCH_TEAM_KNOWLEDGE_MODULE?.trim()
  const sourcePath = env.WORKBENCH_TEAM_KNOWLEDGE_DB_PATH?.trim()
  if (!entry && !sourcePath) return undefined
  if (!entry || !sourcePath) throw new Error('Team knowledge requires both module and SQLite source paths.')

  const modulePath = resolve(entry)
  const library = await import(pathToFileURL(modulePath).href) as LinkedPackage
  const rankingPath = pathToFileURL(join(dirname(modulePath), 'retrieval.js')).href
  const { preferKnowledgeItems } = await import(rankingPath) as { preferKnowledgeItems: RankItems }
  const directory = mkdtempSync(join(tmpdir(), 'leader-team-knowledge-'))
  const cleanUp = () => rmSync(directory, { recursive: true, force: true })
  const snapshotPath = join(directory, 'knowledge.sqlite')
  let snapshot: DatabaseSync | undefined
  try {
    const source = new DatabaseSync(resolve(sourcePath), { readOnly: true })
    try {
      await backup(source, snapshotPath)
    } finally {
      source.close()
    }
    snapshot = new DatabaseSync(snapshotPath)
    return new TeamKnowledge(snapshot, library, preferKnowledgeItems, cleanUp)
  } catch (error) {
    snapshot?.close()
    cleanUp()
    throw error
  }
}
