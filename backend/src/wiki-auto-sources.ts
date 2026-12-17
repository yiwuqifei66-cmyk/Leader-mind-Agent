import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { isUsableKnowledgePassage, parseMarkdown, tokenize } from './knowledge.js'
import { sensitive, type ReviewEvidence } from './wiki-auto-model.js'
import type { WikiDraft, WikiPage, WikiSource, WikiStore } from './wiki-store.js'

type Document = {
  documentId: string; version: string; title: string; status: string; markdown: string; scope: string | null
}
type Passage = { passageId: string; section: string; text: string }
type SourceDoc = Document & { passages: Passage[]; issue: string; terms: Set<string> }
export type Candidate = {
  page: WikiPage; draft?: WikiDraft; evidence: ReviewEvidence[]; comparisons: ReviewEvidence[]
  issue: string; fingerprint: string
}

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

const topics: Record<string, string> = {
  'edu-review-refund': '退款从哪个节点计时？缺件、故障和减免各由谁审批？',
  'edu-review-transfer': '转课采用哪份差价公式？课消、连报优惠与逾期如何处理？',
  'edu-review-trial': '咨询和公开课审核分别由谁通过？改约成功看哪个字段？',
  'edu-review-enrollment': '签署、分笔到账、报名和排课各以哪个系统字段为准？',
  'edu-review-schedule': '开班和请假期限以哪份规定为准？哪些情况能补讲或看回放？',
}

function check(doc: Document, parts: Passage[], pinned: string | undefined) {
  if (doc.status !== 'reviewed') return '待核样例'
  const approvedSnapshot = !!pinned && digest(doc.markdown) === pinned
  const end = doc.markdown.indexOf('\n---', 3)
  if (!approvedSnapshot && (end < 0 || !/^desensitized:[ \t]*true[ \t]*$/mu.test(doc.markdown.slice(0, end)))) {
    return '请确认资料已脱敏并在新版资料头声明 desensitized: true。'
  }
  if (sensitive(doc.title + '\n' + doc.scope) || parts.some(p => sensitive(p.section + '\n' + p.text))) {
    return '可能含隐私或指令，请检查脱敏版本。'
  }
  try {
    const { metadata, passages } = parseMarkdown(doc.markdown)
    if (metadata.documentId !== doc.documentId || metadata.version !== doc.version || metadata.status !== 'reviewed'
      || metadata.title !== doc.title || (JSON.stringify(metadata.scope) ?? null) !== doc.scope
      || JSON.stringify(passages) !== JSON.stringify(parts)) return '原文与索引不符，请核对文件版本及片段。'
    if (!approvedSnapshot && (!metadata.scope?.campus || metadata.scope.campus.kind === 'unknown'
      || !metadata.scope.format || metadata.scope.format === 'unknown')) return '请确认适用校区和授课形式。'
  } catch { return '请核对正式原文和资料头。' }
  return ''
}

function isFixture(doc: Document) {
  if (doc.status !== 'sample' || !['training','consultation-review','notes'].includes(doc.documentId)) return false
  try {
    const file = new URL('../fixtures/knowledge/' + doc.documentId + '.v1.md', import.meta.url)
    return parseMarkdown(readFileSync(file, 'utf8')).markdown === doc.markdown
  } catch { return false }
}

function inventory(db: DatabaseSync, pinned?: string) {
  const docs = db.prepare("SELECT document_id AS documentId,version,title,status,markdown,scope_json AS scope " +
    "FROM knowledge_documents WHERE active=1 AND withdrawn=0 AND owner_session IS NULL AND category='policy' " +
    "AND source_conversation_id IS NULL AND source_message_id IS NULL ORDER BY document_id").all() as unknown as Document[]
  const select = db.prepare('SELECT passage_id AS passageId,section,text FROM knowledge_passages WHERE document_id=? AND version=? ORDER BY row_id')
  const byId = new Map<string, SourceDoc>()
  for (const doc of docs) {
    if (isFixture(doc)) continue
    const passages = select.all(doc.documentId, doc.version) as unknown as Passage[]
    const issue = check(doc, passages, pinned)
    const terms = new Set(tokenize([doc.title, ...passages.map(p => p.section)].join(' ')))
    byId.set(doc.documentId, { ...doc, passages, issue, terms })
  }
  return byId
}

function locate(db: DatabaseSync, doc: SourceDoc, ref: WikiSource) {
  if (doc.version === ref.version) return doc.passages.find(p => p.passageId === ref.passageId)
  const old = db.prepare('SELECT section,text FROM knowledge_passages WHERE document_id=? AND version=? AND passage_id=?')
    .get(ref.documentId, ref.version, ref.passageId)
  if (!old) return
  const exact = doc.passages.filter(p => p.section === old.section && p.text === old.text)
  if (exact.length === 1) return exact[0]
  const matches = doc.passages.filter(p => p.section === old.section)
  return matches.length === 1 ? matches[0] : undefined
}

function evidence(doc: SourceDoc, part: Passage): ReviewEvidence {
  return { section: part.section, text: part.text, scope: doc.scope ?? '全部校区，按表区分线上与线下' }
}

function build(db: DatabaseSync, docs: Map<string, SourceDoc>, page: WikiPage, draft?: WikiDraft): Candidate {
  const sources: WikiSource[] = []
  const input: ReviewEvidence[] = []
  const comparisons: ReviewEvidence[] = []
  const missing = new Set<string>()
  const relevant = new Set<string>()
  const terms = new Set(tokenize(page.title))
  let issue = sensitive(page.title) ? '请先核对页面标题是否已脱敏。' : ''
  for (const ref of page.sources) {
    const doc = docs.get(ref.documentId)
    if (issue) break
    if (!doc) { issue = '原文已撤回或不可用，请确认替代版本。'; break }
    if (doc.issue === '待核样例') { missing.add(doc.title); continue }
    if (doc.issue) { issue = doc.title + ' · ' + doc.issue; break }
    const part = locate(db, doc, ref)
    if (!part || !isUsableKnowledgePassage(part.text)) { issue = '新版未找到唯一对应章节，请核实引用位置。'; break }
    relevant.add(doc.documentId)
    for (const term of doc.terms) terms.add(term)
    sources.push({ documentId: doc.documentId, version: doc.version, passageId: part.passageId })
    input.push(evidence(doc, part))
  }
  if (!issue && missing.size) {
    issue = (topics[page.id] ?? '请确认现行正式版本和对应条款。') + ' 待核来源见原文对照，共 ' + missing.size + ' 份。'
  }
  if (!issue && (!sources.length || sources.length > 6 || new Set(sources.map(s => JSON.stringify(s))).size !== sources.length
    || new Set(input.map(p => p.scope)).size !== 1)) issue = '请检查引用缺失、重复、超过六段或适用范围不一致的问题。'
  if (!issue) {
    for (const doc of docs.values()) {
      if (doc.status !== 'reviewed') continue
      if (!relevant.has(doc.documentId) && ![...doc.terms].some(t => terms.has(t))) continue
      if (doc.issue) { issue = '相关制度无法核对。' + doc.title + ' · ' + doc.issue; break }
      for (const part of doc.passages) {
        if (!sources.some(s => s.documentId === doc.documentId && s.passageId === part.passageId)) {
          comparisons.push(evidence(doc, part))
        }
      }
    }
    if (JSON.stringify([input, comparisons]).length > 16000) issue = '相关原文过长，请按适用范围拆分后核对。'
  }
  const fingerprint = digest(JSON.stringify([page.title, sources, input, comparisons, issue]))
  return { page: { ...page, sources }, draft, evidence: input, comparisons, issue, fingerprint }
}

export function candidates(db: DatabaseSync, wiki: WikiStore, pinned?: string) {
  const docs = inventory(db, pinned)
  const jobs: Candidate[] = []
  const assigned = new Set<string>()
  // A rejected or withdrawn topic must not reappear under an automatically generated ID.
  const historical = db.prepare("SELECT DISTINCT json_extract(s.value,'$.documentId') AS doc FROM wiki_change_requests w, " +
    "json_each(w.payload_json,'$.sources') s WHERE w.page_id LIKE 'edu-review-%'").all()
  for (const row of historical) assigned.add(String(row.doc))
  const drafts = wiki.drafts()
  const published = wiki.pages()
  const pending = new Set(drafts.map(d => d.page.id))
  for (const page of [...drafts.map(d => d.page), ...published.filter(p => !pending.has(p.id))]) {
    if (page.kind !== 'policy' || !page.id.startsWith('edu-review-')) continue
    for (const ref of page.sources) assigned.add(ref.documentId)
    const draft = drafts.find(d => d.page.id === page.id)
    jobs.push(build(db, docs, page, draft))
  }
  const assessment = db.prepare('SELECT disposition,note FROM wiki_source_assessments WHERE document_id=? AND version=? AND content_sha256=?')
  for (const doc of docs.values()) {
    if (assigned.has(doc.documentId)) continue
    // A local reading can retire a training example from the queue, never turn it into policy evidence.
    const reading = doc.status === 'sample'
      ? assessment.get(doc.documentId, doc.version, digest(doc.markdown))
      : undefined
    if (reading?.disposition === 'reference') continue
    const prefix = 'auto-policy-' + digest(doc.documentId).slice(0, 24) + '-'
    for (let start = 0; start < Math.max(1, doc.passages.length); start += 6) {
      const id = prefix + (start / 6 + 1)
      const state = wiki.findDraftOrHistoryState(id)
      if (state.kind === 'processed' && !published.some(p => p.id === id)) continue
      const parts = doc.passages.slice(start, start + 6)
      const page: WikiPage = {
        id, kind: 'policy', title: doc.title.slice(0, 180) + (doc.passages.length > 6 ? ' · 第' + (start / 6 + 1) + '组' : ''),
        aliases: [...new Set(parts.map(p => p.section).filter(s => s.length >= 3 && s.length <= 100 && s !== doc.title))],
        links: [], body: '',
        sources: parts.map(p => ({ documentId: doc.documentId, version: doc.version, passageId: p.passageId })),
      }
      const job = build(db, docs, page, state.kind === 'pending' ? state.draft : undefined)
      if (doc.issue === '待核样例') {
        job.issue = String(reading?.note || '待核样例，请确认与老师提供的哪份现行文件、哪个版本对应。')
        job.fingerprint = digest(JSON.stringify([job.fingerprint, doc.version, job.issue]))
      }
      jobs.push(job)
      if (doc.issue) break
    }
  }
  return jobs
}
