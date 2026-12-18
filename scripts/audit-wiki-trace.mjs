// Run from the repository root with node --import tsx scripts/audit-wiki-trace.mjs
import { createHash } from 'node:crypto'
import pg from 'pg'
import { activeLocalSchema, connectionUrl, profile } from '../backend/src/postgres/profile.ts'
import { PostgresWikiReview } from '../backend/src/postgres/wiki-review.ts'
import { getWikiTrace, pinWikiTrace } from '../backend/src/wiki-trace.ts'

const schema = activeLocalSchema(process.env)
if (!profile.local || !schema) throw new Error('仅支持本机已启用的 PostgreSQL 工作库。')
const [option, ...extra] = process.argv.slice(2)
if (extra.length || (option !== undefined && !/^--apply=[0-9a-f]{64}$/.test(option))) {
  throw new Error('直接执行只读复查，写入时使用 --apply=<本次复查指纹>。')
}

// Snapshot-specific limits. Never silently extend this repair to new pages.
const expected = new Map(Object.entries({
  assignment: 2, enrollment: 3, intake: 1, moments: 5, pricing: 2, receipts: 2,
  refund: 1, schedule: 1, supervision: 1, transfer: 1, trial: 4,
}).map(([key, count]) => ['edu-review-' + key, count]))

function inspect(wiki, db) {
  const digest = createHash('sha256')
  const pages = wiki.pages()
  const summary = []
  const count = db.prepare('SELECT count(*) AS n FROM wiki_origin_links')
  const before = count.get().n
  for (const page of pages) {
    const trace = getWikiTrace(db, page)
    const ranges = trace.sources.flatMap(source => source.ranges)
    const lines = page.body.split(/\r?\n/).filter(line => line.trim())
    const ids = lines.map(line => Number(/^- \[S([1-9]\d*)\] \S/u.exec(line)?.[1]))
    const citations = ids.length > 0 && ids.every(id => id <= page.sources.length)
      && page.sources.every((_, index) => ids.includes(index + 1)
        && ranges.some(range => range.sourceIndex === index))
    const pricing = page.id === 'edu-review-pricing'
    const complete = !page.stale && trace.status === 'verified' && citations
      && page.version === (pricing ? 2 : 1) && page.sources.length === (pricing ? 2 : 1)
      && ranges.length === expected.get(page.id)
      && trace.sources.every(source => source.ranges.every(range =>
        range.start >= 0 && range.end > range.start && range.end <= source.text.length
        && source.text.slice(range.start, range.end) === range.quote))
    if (complete) pinWikiTrace(db, page)
    digest.update(JSON.stringify([page, trace]))
    summary.push({ page: page.id, version: page.version, lines: lines.length,
      references: page.sources.length, documents: trace.sources.length,
      passages: ranges.length, status: trace.status, complete })
  }
  const after = count.get().n
  const ready = pages.length === expected.size && summary.every(row => row.complete)
  if (ready) {
    for (const page of pages) pinWikiTrace(db, page)
    const pins = db.prepare('SELECT * FROM wiki_origin_links ORDER BY document_id, version, passage_id, origin_id, origin_version, origin_passage_id').all()
    digest.update(JSON.stringify(pins))
    if (count.get().n !== after) throw new Error('重复执行关联修复结果不一致。')
  }
  return { summary, ready, before, additions: after - before, after, fingerprint: digest.digest('hex') }
}

const pool = new pg.Pool({ connectionString: connectionUrl(process.env), max: 1 })
try {
  const review = new PostgresWikiReview(pool, schema)
  // drafts(false) only changes the disposable SQLite projection. drafts(true)
  // compares its original snapshot again under the schema lock before flushing.
  const result = await review.drafts(Boolean(option), (wiki, _knowledge, db) => {
    const report = inspect(wiki, db)
    if (option && (!report.ready || option !== '--apply=' + report.fingerprint)) {
      throw new Error('页面、原文或引用核验未通过，取消修复。请先重新执行只读复查。')
    }
    return report
  })
  if (option) {
    const check = await review.drafts(false, (wiki, _knowledge, db) => inspect(wiki, db))
    if (!check.ready || check.additions || check.fingerprint !== result.fingerprint) {
      throw new Error('关联写入后复查失败，请核对当前数据。')
    }
  }
  console.log(JSON.stringify({ mode: option ? 'applied' : 'preview', ...result }, null, 2))
  if (!result.ready) process.exitCode = 1
} finally {
  await pool.end()
}
