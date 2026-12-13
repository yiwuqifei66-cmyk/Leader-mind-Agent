import type { DatabaseSync } from 'node:sqlite'
import { RequestError, type KnowledgeTopic } from './contracts.js'
import { writeTransaction } from './database.js'
import type { AttachedFileMeta } from './knowledge-files.js'
import type { KnowledgeFileDocument, KnowledgeStore } from './knowledge.js'
import { notFound } from './workbench-store.js'

export const canonicalTopicLabels: Record<KnowledgeTopic, string> = {
  consultation: '招生咨询与试听',
  enrollment: '报名排课与开班',
  finance: '收费退费与转课',
  communication: '家长沟通与话术',
  supervision: '督导考核与带教',
  forms: '常用协议与表格',
  other: '其他资料',
}

const validTopics = new Set<KnowledgeTopic>(Object.keys(canonicalTopicLabels) as KnowledgeTopic[])
const validIdentifier = /^[a-z\d][a-z\d._-]{0,79}$/iu
const linkedPrefix = 'linked-team.'

export function isKnowledgeTopic(value: unknown): value is KnowledgeTopic {
  return typeof value === 'string' && validTopics.has(value as KnowledgeTopic)
}

export interface CanonicalSection {
  heading: string
  text: string
}

export interface CanonicalDocumentSummary {
  id: string
  title: string
  topic: KnowledgeTopic
  summary: string
  version: string
  status: 'sample' | 'reviewed'
  sortOrder: number
  sectionCount: number
  linkedCorpusCount: number
  updatedAt: string
}

export interface CanonicalDocumentDetail extends CanonicalDocumentSummary {
  markdown: string
  sections: CanonicalSection[]
  linkedDocumentIds: string[]
}

export interface CanonicalCitationBinding {
  canonicalDocumentId: string
  canonicalTitle: string
  canonicalTopic: KnowledgeTopic
  canonicalSection?: string
  status: 'sample' | 'reviewed'
  version: string
}

export interface CanonicalPreview {
  id: string
  title: string
  topic: KnowledgeTopic
  summary: string
  version: string
  status: 'sample' | 'reviewed'
  sections: CanonicalSection[]
  matchedSection?: string
  downloadable: true
  attachedFile?: AttachedFileMeta
}

export interface CanonicalSearchMatch {
  documentId: string
  title: string
  topic: KnowledgeTopic
  version: string
  status: 'sample' | 'reviewed'
  section: string
  text: string
  visibility: 'team'
  category: 'policy'
}

type CanonicalDocumentRow = {
  id: string
  title: string
  topic: KnowledgeTopic
  summary: string
  version: string
  status: 'sample' | 'reviewed'
  markdown: string
  sortOrder: number
  updatedAt: string
  linkedCorpusCount?: number
}

type CorpusDocumentRow = {
  documentId: string
  version: string
  title: string
  status: 'sample' | 'reviewed'
  markdown: string
}

type PresetHandbook = {
  id: string
  title: string
  topic: KnowledgeTopic
  summary: string
  sortOrder: number
  members: readonly { id: string; section?: string; includeBody?: boolean }[]
}

const presetHandbooks: readonly PresetHandbook[] = [
  {
    id: 'handbook-consultation-trial',
    title: '招生咨询与试听预约手册',
    topic: 'consultation',
    summary: '汇总咨询审核、预约试听流程、线上线下试听 SOP、排课沟通及改约处理规范。',
    sortOrder: 10,
    members: [
      { id: 'consultation-review', section: '咨询审核与试听预约全景', includeBody: true },
      { id: 'team-consultation-review', section: '咨询审核与试听预约参考', includeBody: false },
      { id: 'edu-workflow-consultation-scheduling', section: '开班前课程咨询与排课沟通', includeBody: true },
      { id: 'edu-workflow-trial-enrollment', section: '试听审核、通知与未开班异常', includeBody: true },
      { id: 'team-edu-v1-consult-opening', section: '咨询开场、摸底问题与话术', includeBody: true },
      { id: 'team-edu-v1-enrollment-online', section: '线上课审核报名 SOP', includeBody: true },
      { id: 'team-edu-v1-enrollment-offline', section: '线下课咨询审核与试听 SOP', includeBody: true },
      { id: 'team-edu-v1-consult-common', section: '排班、请假补课与咨询质检', includeBody: true },
      { id: 'team-edu-workbook-k02', section: '试听审核、通知与未开班异常', includeBody: false },
      { id: 'team-edu-workbook-k12', section: '排班、请假补课与咨询质检', includeBody: false },
    ],
  },
  {
    id: 'handbook-course-pricing',
    title: '课程体系、班型与报价优惠指南',
    topic: 'consultation',
    summary: '涵盖课程体系介绍、开班服务、线上线下班型课时与现行优惠时限口径。',
    sortOrder: 20,
    members: [
      { id: 'team-edu-v1-course-pricing', section: '线上线下班型、课时与报价资料', includeBody: true },
      { id: 'team-edu-v1-course-services', section: '课程体系与开班服务', includeBody: true },
      { id: 'team-edu-workbook-k03', section: '线上线下班型、课时与报价资料', includeBody: false },
    ],
  },
  {
    id: 'handbook-enrollment-operations',
    title: '学员档案、开班排课与日常教务全流程',
    topic: 'enrollment',
    summary: '覆盖学员建档、销售员分配、入学访谈、线上开班与口测、延期复课、报表核对及校区仓库物资管理。',
    sortOrder: 30,
    members: [
      { id: 'edu-workflow-intake-assignment', section: '学员档案、销售员分配与数据核对', includeBody: true },
      { id: 'edu-fullflow-admission-interview', section: '入学访谈四问与开班服务话术', includeBody: true },
      { id: 'edu-fullflow-class-opening', section: '线上开班、口测与建群交接', includeBody: true },
      { id: 'edu-fullflow-student-lifecycle', section: '延期复课、升学通知与课时核对', includeBody: true },
      { id: 'edu-20261206-reporting', section: '报表导出、周报与核对', includeBody: true },
      { id: 'team-edu-campus-warehouse', section: '校区仓库物资管理', includeBody: true },
      { id: 'team-edu-workbook-k08', section: '学员档案、销售员分配与数据核对', includeBody: false },
      { id: 'team-edu-workbook-k09', section: '线上开班、口测与建群交接', includeBody: false },
      { id: 'team-edu-workbook-k13', section: '报表导出、周报与核对', includeBody: false },
      { id: 'team-edu-workbook-k14', section: '校区仓库物资管理', includeBody: false },
      { id: 'team-edu-workbook-k18', section: '线上开班、口测与建群交接', includeBody: false },
    ],
  },
  {
    id: 'handbook-finance-refund',
    title: '收款开票、学习机申请与退费转课规范',
    topic: 'finance',
    summary: '整合收款发票与收据、资金申请、学习机发放、退款材料清单、转课规则及审批跟进案例。',
    sortOrder: 40,
    members: [
      { id: 'team-edu-v1-payment-invoice', section: '收款、发票与收据办理', includeBody: true },
      { id: 'team-edu-v1-funding-refund-transfer', section: '学习机、退款与转课办理', includeBody: true },
      { id: 'edu-fullflow-expense-application', section: '复读机会员、班级物资与转介绍发放', includeBody: true },
      { id: 'edu-fullflow-refund-transfer', section: '退款材料、多转退回与转课例外', includeBody: true },
      { id: 'team-edu-case-draft-purchase', section: '购买申请与审批跟进', includeBody: true },
      { id: 'team-edu-case-draft-refund', section: '退费沟通与核对要点', includeBody: true },
      { id: 'team-edu-workbook-k04', section: '收款、发票与收据办理', includeBody: false },
      { id: 'team-edu-workbook-k05', section: '学习机、退款与转课办理', includeBody: false },
      { id: 'team-edu-workbook-k06', section: '退款材料、多转退回与转课例外', includeBody: false },
      { id: 'team-edu-workbook-k07', section: '学习机、退款与转课办理', includeBody: false },
    ],
  },
  {
    id: 'handbook-order-agreements',
    title: '系统录单、电子协议与常用办理模板',
    topic: 'forms',
    summary: '集中管理录单与电子协议规范，支持负责人关联并更新正式协议、申请表与互转模板原件。',
    sortOrder: 50,
    members: [
      { id: 'team-edu-v1-order-agreement', section: '系统录单与电子协议办理', includeBody: true },
    ],
  },
  {
    id: 'handbook-parent-communication',
    title: '家长沟通话术、异议应答与私域朋友圈手册',
    topic: 'communication',
    summary: '汇集课程咨询话术、家长异议应答、报名沟通案例、教学跟进反馈、转介绍与朋友圈实操指南。',
    sortOrder: 60,
    members: [
      { id: 'edu-20261206-consultation-language', section: '学习方法、师资与资质核对话术', includeBody: true },
      { id: 'team-edu-v1-objection-cards', section: '家长异议应答库', includeBody: true },
      { id: 'team-edu-enrollment-p02', section: '报名沟通案例 · 不确定课堂效果', includeBody: true },
      { id: 'team-edu-enrollment-p04', section: '报名沟通案例 · 试听时间冲突与改约', includeBody: true },
      { id: 'team-edu-enrollment-p06', section: '报名沟通案例 · 确认报名信息', includeBody: true },
      { id: 'team-edu-enrollment-p07', section: '报名沟通案例 · 核对支付、报名及排课', includeBody: true },
      { id: 'team-edu-case-draft-followup', section: '教学跟进与家长反馈', includeBody: true },
      { id: 'team-edu-support-center', section: '家长建联与巡班关怀', includeBody: true },
      { id: 'edu-20261206-referral-followup', section: '转介绍、标签与私聊触达', includeBody: true },
      { id: 'edu-moments-training-playbook', section: '朋友圈运营实操与脱敏文案案例', includeBody: true },
      { id: 'team-edu-v1-referral-content', section: '转介绍与朋友圈内容参考', includeBody: true },
      { id: 'team-edu-v1-referral-review', section: '朋友圈考核与质检规则', includeBody: true },
      { id: 'team-edu-workbook-k01', section: '家长异议应答库', includeBody: false },
      { id: 'team-edu-workbook-k16', section: '朋友圈运营实操与脱敏文案案例', includeBody: false },
      { id: 'team-edu-workbook-k17', section: '家长建联与巡班关怀', includeBody: false },
      { id: 'team-edu-workbook-k19', section: '教学跟进与家长反馈', includeBody: false },
      { id: 'team-edu-workbook-k20', section: '家长建联与巡班关怀', includeBody: false },
    ],
  },
  {
    id: 'handbook-supervision-training',
    title: '教学督导、红黄线规范与新人带教手册',
    topic: 'supervision',
    summary: '涵盖教学督导检查项、督导数据登记字段、教师红黄线要求及新人培养孵化路径。',
    sortOrder: 70,
    members: [
      { id: 'team-edu-supervision', section: '教务督导检查事项', includeBody: true },
      { id: 'team-edu-v1-teaching-supervision', section: '教学督导与教师红黄线', includeBody: true },
      { id: 'team-edu-v1-teaching-review-fields', section: '督导数据登记字段', includeBody: true },
      { id: 'training', section: '新人培养孵化路径', includeBody: true },
      { id: 'team-training', section: '新人培养孵化路径', includeBody: false },
      { id: 'team-edu-workbook-k10', section: '教学督导与教师红黄线', includeBody: false },
      { id: 'team-edu-workbook-k11', section: '新人培养孵化路径', includeBody: false },
    ],
  },
  {
    id: 'handbook-business-overview',
    title: '教务板块业务调研与需求背景',
    topic: 'other',
    summary: '记录教务板块访谈笔记、痛点梳理与方案比较背景资料。',
    sortOrder: 80,
    members: [
      { id: 'notes', section: '教务板块访谈笔记', includeBody: true },
      { id: 'team-notes', section: '教务板块访谈笔记', includeBody: false },
      { id: 'team-edu-workbook-k15', section: '教务板块访谈笔记', includeBody: false },
    ],
  },
]

export function stripFrontmatter(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').trim()
  const lines = normalized.split('\n')
  if (lines[0]?.trim() !== '---') return normalized
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  return end === -1 ? normalized : lines.slice(end + 1).join('\n').trim()
}

export function splitCanonicalSections(markdown: string, fallbackHeading: string): CanonicalSection[] {
  const body = stripFrontmatter(markdown)
  const sections: CanonicalSection[] = []
  let heading = fallbackHeading
  let lines: string[] = []
  let fence: string | undefined

  function flush() {
    const text = lines.join('\n').trim()
    if (text) sections.push({ heading, text })
    lines = []
  }

  for (const line of body.split('\n')) {
    const fenceMarker = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(line)
    const marker = fenceMarker?.[1]
    const match = !fence ? /^ {0,3}#{1,3}[ \t]+(.+?)\s*#*\s*$/u.exec(line) : null
    if (match && !marker) {
      flush()
      heading = match[1]!.trim()
      continue
    }
    if (marker) {
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length && !fenceMarker?.[2]?.trim()) fence = undefined
    }
    lines.push(line)
  }
  flush()
  if (!sections.length && body) sections.push({ heading: fallbackHeading, text: body })
  return sections
}

function demoteHeadings(body: string): string {
  let fence: string | undefined
  return body.split('\n').map((line) => {
    const fenceMarker = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(line)
    const marker = fenceMarker?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length && !fenceMarker?.[2]?.trim()) fence = undefined
      return line
    }
    if (fence) return line
    return line.replace(/^( {0,3})(#{1,4})([ \t]+)/u, (_m, indent: string, hashes: string, space: string) =>
      `${indent}${'#'.repeat(Math.min(6, hashes.length + 2))}${space}`)
  }).join('\n').trim()
}

export function inferTopic(title: string, id: string): KnowledgeTopic {
  const text = `${id} ${title}`
  if (/协议|合同|模板|表格|表单|录单/u.test(text)) return 'forms'
  if (/退费|退款|转课|发票|收据|收款|资金|学习机|复读机|购买/u.test(text)) return 'finance'
  if (/试听|咨询|报价|优惠|课程体系|班型|排班/u.test(text)) return 'consultation'
  if (/开班|排课|建档|档案|销售员|报表|周报|仓库|口测|延期|升学|复课|晨读|交接/u.test(text)) return 'enrollment'
  if (/话术|异议|沟通|家长|朋友圈|转介绍|私聊|巡班|关怀/u.test(text)) return 'communication'
  if (/督导|红黄线|考核|带教|新人|孵化|陪练/u.test(text)) return 'supervision'
  return 'other'
}

function matchSectionHeading(sections: readonly CanonicalSection[], anchor?: string, fallback?: string): string | undefined {
  for (const candidate of [anchor, fallback]) {
    const query = candidate?.trim().toLowerCase()
    if (!query) continue
    const exact = sections.find(({ heading }) => heading.trim().toLowerCase() === query)
    if (exact) return exact.heading
    const partial = sections.find(({ heading }) => {
      const normalized = heading.trim().toLowerCase()
      return normalized.includes(query) || query.includes(normalized)
    })
    if (partial) return partial.heading
  }
  return sections[0]?.heading
}

const schema = `
  CREATE TABLE IF NOT EXISTS canonical_documents (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    topic TEXT NOT NULL CHECK (topic IN ('consultation', 'enrollment', 'finance', 'communication', 'supervision', 'forms', 'other')),
    summary TEXT NOT NULL DEFAULT '',
    version TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('sample', 'reviewed')),
    markdown TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 100,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
    updated_at TEXT NOT NULL,
    CHECK (active = 0 OR withdrawn = 0)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS canonical_documents_active_topic
    ON canonical_documents (active, withdrawn, topic, sort_order, title);

  CREATE TABLE IF NOT EXISTS knowledge_canonical_links (
    retrieval_document_id TEXT PRIMARY KEY NOT NULL,
    canonical_document_id TEXT NOT NULL REFERENCES canonical_documents (id) ON DELETE CASCADE,
    anchor_section TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS knowledge_canonical_links_canonical
    ON knowledge_canonical_links (canonical_document_id);
`

interface CanonicalWriteInput {
  id: string
  title: string
  topic: KnowledgeTopic
  summary?: string
  version: string
  status: 'sample' | 'reviewed'
  markdown: string
  sortOrder?: number
  updatedAt?: string
}

interface CanonicalWriteRow {
  id: string
  title: string
  topic: KnowledgeTopic
  summary: string
  version: string
  status: 'sample' | 'reviewed'
  markdown: string
  sortOrder: number
  updatedAt: string
}

interface CanonicalLinkWrite {
  retrievalId: string
  canonicalId: string
  anchor: string | null
  updatedAt: string
}

export class CanonicalKnowledgeStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(schema)
  }

  upsertDocument(input: CanonicalWriteInput): CanonicalDocumentSummary {
    const row = this.canonicalWriteRow(input)
    writeTransaction(this.db, () => this.insertCanonicalRow(row))
    return this.summary(row.id)!
  }

  linkRetrieval(retrievalDocumentId: string, canonicalDocumentId: string, anchorSection?: string): void {
    const link = this.canonicalLinkWrite(retrievalDocumentId, canonicalDocumentId, anchorSection)
    writeTransaction(this.db, () => this.insertCanonicalLink(link))
  }

  list(topic?: KnowledgeTopic): CanonicalDocumentSummary[] {
    const whereTopic = topic ? 'AND c.topic = ?' : ''
    const rows = this.db.prepare(`
      SELECT c.id, c.title, c.topic, c.summary, c.version, c.status, c.markdown, c.sort_order AS sortOrder,
        c.updated_at AS updatedAt, COUNT(l.retrieval_document_id) AS linkedCorpusCount
      FROM canonical_documents c
      LEFT JOIN knowledge_canonical_links l ON l.canonical_document_id = c.id
      WHERE c.active = 1 AND c.withdrawn = 0 ${whereTopic}
      GROUP BY c.id
      ORDER BY c.sort_order ASC, c.title ASC, c.id ASC
    `).all(...(topic ? [topic] : [])) as CanonicalDocumentRow[]
    return rows.map((row) => this.toSummary(row))
  }

  summary(id: string): CanonicalDocumentSummary | undefined {
    const row = this.db.prepare(`
      SELECT c.id, c.title, c.topic, c.summary, c.version, c.status, c.markdown, c.sort_order AS sortOrder,
        c.updated_at AS updatedAt, COUNT(l.retrieval_document_id) AS linkedCorpusCount
      FROM canonical_documents c
      LEFT JOIN knowledge_canonical_links l ON l.canonical_document_id = c.id
      WHERE c.id = ? AND c.active = 1 AND c.withdrawn = 0
      GROUP BY c.id
    `).get(id) as CanonicalDocumentRow | undefined
    return row ? this.toSummary(row) : undefined
  }

  detail(id: string): CanonicalDocumentDetail | undefined {
    const row = this.db.prepare(`
      SELECT id, title, topic, summary, version, status, markdown, sort_order AS sortOrder, updated_at AS updatedAt
      FROM canonical_documents
      WHERE id = ? AND active = 1 AND withdrawn = 0
    `).get(id) as CanonicalDocumentRow | undefined
    if (!row) return undefined
    const linked = this.linkedRetrievalIds(id)
    const sections = splitCanonicalSections(row.markdown, row.title)
    return {
      id: row.id,
      title: row.title,
      topic: row.topic,
      summary: row.summary,
      version: row.version,
      status: row.status,
      sortOrder: row.sortOrder,
      sectionCount: sections.length,
      linkedCorpusCount: linked.length,
      updatedAt: row.updatedAt,
      markdown: row.markdown,
      sections,
      linkedDocumentIds: linked,
    }
  }

  updateMetadata(id: string, patch: { title?: unknown; topic?: unknown; summary?: unknown; sortOrder?: unknown }): CanonicalDocumentSummary {
    const existing = this.detail(id)
    if (!existing) throw notFound()
    let title = existing.title
    let topic = existing.topic
    let summary = existing.summary
    let sortOrder = existing.sortOrder

    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string' || !patch.title.trim() || patch.title.trim().length > 160) {
        throw new RequestError(400, 'INVALID_INPUT', '文档标题需为 1–160 字。')
      }
      title = patch.title.trim()
    }
    if (patch.topic !== undefined) {
      if (!isKnowledgeTopic(patch.topic)) throw new RequestError(400, 'INVALID_INPUT', '业务板块分类无效。')
      topic = patch.topic
    }
    if (patch.summary !== undefined) {
      if (typeof patch.summary !== 'string' || patch.summary.trim().length > 400) {
        throw new RequestError(400, 'INVALID_INPUT', '文档摘要不能超过 400 字。')
      }
      summary = patch.summary.trim()
    }
    if (patch.sortOrder !== undefined) {
      if (typeof patch.sortOrder !== 'number' || !Number.isSafeInteger(patch.sortOrder) || patch.sortOrder < 0 || patch.sortOrder > 10_000) {
        throw new RequestError(400, 'INVALID_INPUT', '排序号需为 0–10000 的整数。')
      }
      sortOrder = patch.sortOrder
    }

    writeTransaction(this.db, () => {
      this.db.prepare(`
        UPDATE canonical_documents
        SET title = ?, topic = ?, summary = ?, sort_order = ?, updated_at = ?
        WHERE id = ? AND active = 1 AND withdrawn = 0
      `).run(title, topic, summary, sortOrder, new Date().toISOString(), id)
    })
    return this.summary(id)!
  }

  withdraw(id: string): boolean {
    return writeTransaction(this.db, () => {
      const result = this.db.prepare(`
        UPDATE canonical_documents SET active = 0, withdrawn = 1, updated_at = ?
        WHERE id = ? AND withdrawn = 0
      `).run(new Date().toISOString(), id)
      return Number(result.changes) > 0
    })
  }

  resolveCitation(retrievalDocumentId: string): CanonicalCitationBinding | undefined {
    const candidates = retrievalDocumentId.startsWith(linkedPrefix)
      ? [retrievalDocumentId, retrievalDocumentId.slice(linkedPrefix.length)]
      : [retrievalDocumentId]
    for (const key of candidates) {
      const row = this.db.prepare(`
        SELECT c.id AS canonicalDocumentId, c.title AS canonicalTitle, c.topic AS canonicalTopic,
          c.status, c.version, l.anchor_section AS canonicalSection
        FROM knowledge_canonical_links l
        JOIN canonical_documents c ON c.id = l.canonical_document_id
        WHERE l.retrieval_document_id = ? AND c.active = 1 AND c.withdrawn = 0
      `).get(key) as (CanonicalCitationBinding & { canonicalSection: string | null }) | undefined
      if (row) {
        return {
          canonicalDocumentId: row.canonicalDocumentId,
          canonicalTitle: row.canonicalTitle,
          canonicalTopic: row.canonicalTopic,
          status: row.status,
          version: row.version,
          ...(row.canonicalSection ? { canonicalSection: row.canonicalSection } : {}),
        }
      }
    }
    return undefined
  }

  resolvePreview(retrievalDocumentId: string, fallbackSection?: string, attachedFile?: AttachedFileMeta): CanonicalPreview | undefined {
    const binding = this.resolveCitation(retrievalDocumentId)
    if (!binding) return undefined
    const doc = this.detail(binding.canonicalDocumentId)
    if (!doc) return undefined
    const matchedSection = matchSectionHeading(doc.sections, binding.canonicalSection, fallbackSection)
    return {
      id: doc.id,
      title: doc.title,
      topic: doc.topic,
      summary: doc.summary,
      version: doc.version,
      status: doc.status,
      sections: doc.sections,
      ...(matchedSection ? { matchedSection } : {}),
      downloadable: true,
      ...(attachedFile ? { attachedFile } : {}),
    }
  }

  linkedRetrievalIds(canonicalDocumentId: string): string[] {
    const rows = this.db.prepare(`
      SELECT retrieval_document_id AS id
      FROM knowledge_canonical_links
      WHERE canonical_document_id = ?
      ORDER BY retrieval_document_id LIKE '%workbook-k%' ASC, retrieval_document_id ASC
    `).all(canonicalDocumentId) as { id: string }[]
    return rows.map(({ id }) => id)
  }

  fileDocuments(documentId?: string): KnowledgeFileDocument[] {
    const byId = documentId === undefined ? '' : 'AND id = ?'
    const rows = this.db.prepare(`
      SELECT id AS documentId, title, status, length(CAST(markdown AS BLOB)) AS markdownSize
      FROM canonical_documents
      WHERE active = 1 AND withdrawn = 0 ${byId}
      ORDER BY sort_order ASC, id ASC
    `).all(...(documentId === undefined ? [] : [documentId])) as Omit<KnowledgeFileDocument, 'ownerSession'>[]
    return rows.map((row) => ({ ...row, ownerSession: null }))
  }

  downloadMarkdown(documentId: string): string | undefined {
    const row = this.db.prepare(`
      SELECT title, markdown FROM canonical_documents
      WHERE id = ? AND active = 1 AND withdrawn = 0
    `).get(documentId) as { title: string; markdown: string } | undefined
    if (!row) return undefined
    const body = row.markdown.trim()
    return body.startsWith('# ') ? `${body}\n` : `# ${row.title}\n\n${body}\n`
  }

  search(query: string, limit = 12): CanonicalSearchMatch[] {
    const normalized = query.normalize('NFKC').trim().toLowerCase()
    if (!normalized) return []
    const terms = normalized.split(/\s+/u).filter(Boolean)
    const rows = this.db.prepare(`
      SELECT id, title, topic, summary, version, status, markdown, sort_order AS sortOrder, updated_at AS updatedAt
      FROM canonical_documents
      WHERE active = 1 AND withdrawn = 0
      ORDER BY sort_order ASC, title ASC
    `).all() as CanonicalDocumentRow[]

    const scored: { score: number; match: CanonicalSearchMatch }[] = []
    for (const row of rows) {
      const sections = splitCanonicalSections(row.markdown, row.title)
      const titleLower = row.title.normalize('NFKC').toLowerCase()
      const summaryLower = row.summary.normalize('NFKC').toLowerCase()
      const titleHits = terms.filter((term) => titleLower.includes(term) || summaryLower.includes(term)).length
      let matchedSection: CanonicalSection | undefined
      let bestSectionScore = 0
      for (const section of sections) {
        const headingLower = section.heading.normalize('NFKC').toLowerCase()
        const textLower = section.text.normalize('NFKC').toLowerCase()
        let score = 0
        for (const term of terms) {
          if (headingLower.includes(term)) score += 3
          if (textLower.includes(term)) score += 1
        }
        if (score > bestSectionScore) {
          bestSectionScore = score
          matchedSection = section
        }
      }
      const totalScore = titleHits * 4 + bestSectionScore
      if (totalScore === 0) continue
      const target = matchedSection ?? sections[0]
      if (!target) continue
      scored.push({
        score: totalScore,
        match: {
          documentId: row.id,
          title: row.title,
          topic: row.topic,
          version: row.version,
          status: row.status,
          section: target.heading,
          text: target.text.slice(0, 320),
          visibility: 'team',
          category: 'policy',
        },
      })
    }
    scored.sort((left, right) => right.score - left.score || left.match.title.localeCompare(right.match.title, 'zh-CN'))
    return scored.slice(0, limit).map(({ match }) => match)
  }

  buildFromCorpus(options: { version?: string; extraDocuments?: readonly CorpusDocumentRow[] } = {}) {
    const version = options.version ?? 'canonical-v1'
    const localRows = this.db.prepare(`
      SELECT document_id AS documentId, version, title, status, markdown
      FROM knowledge_documents
      WHERE active = 1 AND withdrawn = 0 AND owner_session IS NULL AND category = 'policy'
      ORDER BY document_id ASC
    `).all() as CorpusDocumentRow[]
    const allRows = [...localRows, ...(options.extraDocuments ?? [])]
    const byId = new Map<string, CorpusDocumentRow>()
    for (const row of allRows) {
      if (!byId.has(row.documentId)) byId.set(row.documentId, row)
    }

    const handled = new Set<string>()
    let canonicalCount = 0
    let linkedCount = 0
    const updatedAt = new Date().toISOString()

    writeTransaction(this.db, () => {
      for (const preset of presetHandbooks) {
        const present = preset.members.flatMap((member) => {
          const direct = byId.get(member.id)
          const linked = byId.get(`${linkedPrefix}${member.id}`)
          const matches = [direct, linked].filter((item): item is CorpusDocumentRow => Boolean(item))
          return matches.map((doc) => ({ member, doc }))
        })
        if (!present.length) continue

        const bodyMembers = present.filter(({ member }) => member.includeBody !== false)
        const selectedForBody = bodyMembers.length ? bodyMembers : present
        const seenBodyKeys = new Set<string>()
        const chunks: string[] = []
        let allReviewed = true

        for (const { doc } of present) {
          if (doc.status !== 'reviewed') allReviewed = false
          handled.add(doc.documentId)
        }

        for (const { member, doc } of selectedForBody) {
          const body = stripFrontmatter(doc.markdown)
          if (!body) continue
          const dedupeKey = member.section ?? doc.title
          if (seenBodyKeys.has(dedupeKey)) continue
          seenBodyKeys.add(dedupeKey)
          chunks.push(`## ${dedupeKey}\n\n${demoteHeadings(body)}`)
        }
        if (!chunks.length) continue

        this.insertCanonicalRow(this.canonicalWriteRow({
          id: preset.id,
          title: preset.title,
          topic: preset.topic,
          summary: preset.summary,
          version,
          status: allReviewed ? 'reviewed' : 'sample',
          markdown: chunks.join('\n\n'),
          sortOrder: preset.sortOrder,
          updatedAt,
        }))
        canonicalCount += 1

        for (const { member, doc } of present) {
          this.insertCanonicalLink(this.canonicalLinkWrite(doc.documentId, preset.id, member.section ?? doc.title))
          linkedCount += 1
        }
      }

      // Any remaining shared policy documents not covered by preset handbooks become clean 1:1 canonical docs.
      for (const doc of byId.values()) {
        if (handled.has(doc.documentId)) continue
        const body = stripFrontmatter(doc.markdown)
        if (!body) continue
        const canonicalId = doc.documentId.startsWith(linkedPrefix)
          ? `canonical-${doc.documentId.slice(linkedPrefix.length)}`.slice(0, 80)
          : doc.documentId
        this.insertCanonicalRow(this.canonicalWriteRow({
          id: canonicalId,
          title: doc.title,
          topic: inferTopic(doc.title, doc.documentId),
          summary: '',
          version: doc.version,
          status: doc.status,
          markdown: body,
          sortOrder: 200,
          updatedAt,
        }))
        this.insertCanonicalLink(this.canonicalLinkWrite(doc.documentId, canonicalId, doc.title))
        canonicalCount += 1
        linkedCount += 1
      }
    })

    return { canonicalCount, linkedCount, totalCorpusCount: byId.size }
  }

  importCanonical(
    knowledge: KnowledgeStore,
    rawMarkdown: string,
    options: { topic?: KnowledgeTopic; summary?: string; sortOrder?: number } = {},
  ) {
    const imported = knowledge.importMarkdown(rawMarkdown)
    const row = this.db.prepare(`
      SELECT document_id AS documentId, version, title, status, markdown
      FROM knowledge_documents
      WHERE document_id = ? AND version = ? AND owner_session IS NULL
    `).get(imported.documentId, imported.version) as CorpusDocumentRow | undefined
    if (!row) throw new Error('导入后未能读取权威文档记录。')
    const topic = options.topic ?? inferTopic(row.title, row.documentId)
    const canonicalRow = this.canonicalWriteRow({
      id: row.documentId,
      title: row.title,
      topic,
      summary: options.summary ?? '',
      version: row.version,
      status: row.status,
      markdown: stripFrontmatter(row.markdown),
      sortOrder: options.sortOrder ?? 100,
    })
    const link = this.canonicalLinkWrite(row.documentId, row.documentId, row.title)
    const summary = writeTransaction(this.db, () => {
      this.insertCanonicalRow(canonicalRow)
      this.insertCanonicalLink(link)
      return this.summary(canonicalRow.id)!
    })
    return { ...imported, canonical: summary }
  }

  private canonicalWriteRow(input: CanonicalWriteInput): CanonicalWriteRow {
    const id = input.id.trim()
    const title = input.title.trim()
    const version = input.version.trim()
    const summary = (input.summary ?? '').trim()
    const markdown = stripFrontmatter(input.markdown)
    const sortOrder = input.sortOrder ?? 100
    const updatedAt = input.updatedAt ?? new Date().toISOString()
    if (!validIdentifier.test(id)) throw new RequestError(400, 'INVALID_INPUT', '权威文档编号无效。')
    if (!title || title.length > 160) throw new RequestError(400, 'INVALID_INPUT', '权威文档标题无效。')
    if (!isKnowledgeTopic(input.topic)) throw new RequestError(400, 'INVALID_INPUT', '业务板块分类无效。')
    if (!version || !validIdentifier.test(version)) throw new RequestError(400, 'INVALID_INPUT', '权威文档版本无效。')
    if (!markdown) throw new RequestError(400, 'INVALID_INPUT', '权威文档正文不能为空。')
    return { id, title, topic: input.topic, summary, version, status: input.status, markdown, sortOrder, updatedAt }
  }

  private insertCanonicalRow(row: CanonicalWriteRow): void {
    this.db.prepare(`
      INSERT INTO canonical_documents (id, title, topic, summary, version, status, markdown, sort_order, active, withdrawn, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
      ON CONFLICT (id) DO UPDATE SET
        title = excluded.title,
        topic = excluded.topic,
        summary = excluded.summary,
        version = excluded.version,
        status = excluded.status,
        markdown = excluded.markdown,
        sort_order = excluded.sort_order,
        active = 1,
        withdrawn = 0,
        updated_at = excluded.updated_at
    `).run(row.id, row.title, row.topic, row.summary, row.version, row.status, row.markdown, row.sortOrder, row.updatedAt)
  }

  private canonicalLinkWrite(retrievalDocumentId: string, canonicalDocumentId: string, anchorSection?: string): CanonicalLinkWrite {
    const retrievalId = retrievalDocumentId.trim()
    const canonicalId = canonicalDocumentId.trim()
    if (!validIdentifier.test(retrievalId) || !validIdentifier.test(canonicalId)) {
      throw new RequestError(400, 'INVALID_INPUT', '资料映射编号无效。')
    }
    return { retrievalId, canonicalId, anchor: anchorSection?.trim() || null, updatedAt: new Date().toISOString() }
  }

  private insertCanonicalLink(link: CanonicalLinkWrite): void {
    this.db.prepare(`
      INSERT INTO knowledge_canonical_links (retrieval_document_id, canonical_document_id, anchor_section, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (retrieval_document_id) DO UPDATE SET
        canonical_document_id = excluded.canonical_document_id,
        anchor_section = excluded.anchor_section,
        updated_at = excluded.updated_at
    `).run(link.retrievalId, link.canonicalId, link.anchor, link.updatedAt)
  }

  private toSummary(row: CanonicalDocumentRow): CanonicalDocumentSummary {
    return {
      id: row.id,
      title: row.title,
      topic: row.topic,
      summary: row.summary,
      version: row.version,
      status: row.status,
      sortOrder: row.sortOrder,
      sectionCount: splitCanonicalSections(row.markdown, row.title).length,
      linkedCorpusCount: Number(row.linkedCorpusCount ?? 0),
      updatedAt: row.updatedAt,
    }
  }
}
