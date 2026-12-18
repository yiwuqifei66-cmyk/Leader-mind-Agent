import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { KnowledgeStore } from '../src/knowledge.js'
import { digest } from '../src/wiki-auto-sources.js'
import { WikiStore } from '../src/wiki-store.js'
import { getWikiTrace, isWikiTraceVerified, pinWikiTrace } from '../src/wiki-trace.js'

const key = (documentId: string, passageId = 'p1') => ({ documentId, version: '1', passageId })
const text = '请先核对排课时间再登记。'
const source = '教务共享资料逐条核对摘录 · '
function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const knowledge = new KnowledgeStore(db)
  const wiki = new WikiStore(db)
  function add(id: string, from = '测试', status = 'reviewed') {
    const markdown = ['---', 'id: ' + id, 'version: 1', 'title: 排课', 'source: ' + from,
      'status: ' + status, '---', '## 早班🌞', text, '', '## 晚班', text].join('\n')
    knowledge.importMarkdown(markdown)
    return markdown
  }
  return { db, wiki, add }
}

test('duplicate text is located by passage ID, with UTF-16 offsets and full body only', t => {
  const { db, add } = fixture(t)
  add('base')
  const page = { sources: [key('base', 'p2'), key('base')] }
  const trace = getWikiTrace(db, page)
  assert.equal(trace.status, 'verified')
  assert.equal(trace.sources.length, 1)
  const item = trace.sources[0]!
  assert.equal(item.text, ['## 早班🌞', text, '', '## 晚班', text].join('\n'))
  assert.deepEqual(item.ranges.map(r => r.start), [item.text.lastIndexOf(text), item.text.indexOf(text)])
  for (const r of item.ranges) assert.equal(item.text.slice(r.start, r.end), r.quote)
  pinWikiTrace(db, page)
  pinWikiTrace(db, page)
  assert.equal(db.prepare('SELECT count(*) n FROM wiki_origin_links').get()?.n, 2)
  db.exec("UPDATE knowledge_documents SET markdown = markdown || char(10) || '## 新增说明'")
  assert.equal(getWikiTrace(db, page).status, 'changed')
  assert.throws(() => pinWikiTrace(db, page), { code: 'WIKI_TRACE_INVALID' })
})

test('all original passages require an assessment, unchanged content and shared access', t => {
  const { db, wiki, add } = fixture(t)
  const assessment = db.prepare("INSERT INTO wiki_source_assessments VALUES (?, '1', ?, 'reference', '', '')")
  const hash = digest(add('a', '培训', 'sample'))
  assessment.run('b', digest(add('b', '培训', 'sample')))
  add('extract', source + 'a@1#p1、b@1#p2')
  const page = { id: 'rule', title: '排课', body: text, aliases: [], links: [], kind: 'policy' as const, sources: [key('extract')] }
  const draft = wiki.propose(page, 'reviewer')
  assert.throws(() => wiki.approve(draft.id, 1, 'reviewer'), { code: 'WIKI_TRACE_INVALID' })
  assessment.run('a', hash)
  assert.deepEqual(getWikiTrace(db, page).sources.map(s => s.id), ['a', 'b'])
  wiki.approve(draft.id, 1, 'reviewer')
  assert.ok(wiki.current(page.id))
  db.exec("UPDATE knowledge_documents SET owner_session='private' WHERE document_id='b'")
  assert.deepEqual(getWikiTrace(db, page), { status: 'missing', sources: [] })
  assert.equal(wiki.current(page.id), null)
  assert.equal(wiki.pages()[0]?.stale, true)
  assert.equal(wiki.search('排课').length, 0)
  db.exec("UPDATE knowledge_documents SET owner_session=NULL WHERE document_id='b'")
  db.exec("UPDATE knowledge_passages SET text='已修改' WHERE document_id='a'")
  assert.equal(getWikiTrace(db, page).status, 'changed')
})

test('rejects empty references, malformed, duplicate or incomplete extract origins', t => {
  const { db, add } = fixture(t)
  assert.equal(isWikiTraceVerified(db, { sources: [] }), false)
  for (const [id, from, status] of [
    ['edu-verified-missing', '未知', 'missing'],
    ['bad', source + 'a@1', 'missing'],
    ['dup', source + 'a@1#p1、a@1#p1', 'ambiguous'],
    ['absent', source + 'a@1#p1', 'missing'],
  ] as const) {
    add(id, from)
    assert.equal(getWikiTrace(db, { sources: [key(id)] }).status, status)
  }
})
