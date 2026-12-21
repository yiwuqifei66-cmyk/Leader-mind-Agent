import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import { KnowledgeStore } from '../src/knowledge.js'
import { isNumberedPolicy, policyMarkerIssue } from '../src/policy-markers.js'
import { registerWikiReviewRoutes } from '../src/wiki-routes.js'
import { WikiStore, type WikiPage } from '../src/wiki-store.js'
import { digest } from '../src/wiki-auto-sources.js'

const key = (documentId: string) => ({ documentId, version: '1', passageId: 'p1' })
const clause = '校车制卡需要蓝色申请单，交给教务。'
const page: WikiPage = { id: 'card', title: '制卡', kind: 'policy', aliases: [], links: [],
  body: '- [S1] ' + clause, sources: [key('edu-verified-card')] }

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const knowledge = new KnowledgeStore(db), wiki = new WikiStore(db)
  function add(id: string, source = '合成') {
    const md = ['---', 'id: ' + id, 'version: 1', 'title: 制卡', 'source: ' + source, 'status: reviewed',
      '---', '## 申请', clause].join('\n')
    knowledge.importMarkdown(md)
    return digest(md)
  }
  const sha = add('original')
  db.prepare("INSERT INTO wiki_source_assessments VALUES ('original','1',?,'reference','','')").run(sha)
  add('edu-verified-card', '教务共享资料逐条核对摘录 · original@1#p1')
  add('extra')
  const app = Fastify()
  registerWikiReviewRoutes(app, {
    accountId: async () => 'reviewer', reviewers: new Set(['reviewer']), dashboard: () => ({}),
    drafts: (_write, action) => action(wiki, knowledge, db),
    history: id => wiki.history(id), withdraw: () => {},
  })
  t.after(async () => { await app.close(); db.close() })
  return { app, db, knowledge, wiki }
}

test('K02 逐行核实编号，拒绝越界、缺号、空壳与错误格式，允许标题、重复和自由正文', () => {
  for (const line of ['- [S2] 原文不存在', '- [S0] 错误', '- [S01] 错误', '- [S1]', '- 未编号']) {
    assert.match(policyMarkerIssue({ ...page, body: page.body + '\n' + line })!, /第 2 行/)
  }
  assert.match(policyMarkerIssue({ ...page, sources: [...page.sources, key('extra')] })!, /缺少 \[S2\]/)
  assert.equal(policyMarkerIssue({ ...page, body: '## 办理说明\n' + page.body + '\n' + page.body }), undefined)
  assert.equal(policyMarkerIssue({ ...page, body: '普通制度说明，另有操作清单。' }), undefined)
  assert.equal(isNumberedPolicy({ ...page, kind: 'scenario' }), false)
})

test('K02 保存时检查修订、来源顺序和删除，批准前复验已保存的历史草稿', t => {
  const { db, wiki } = fixture(t)
  const two = { ...page, sources: [...page.sources, key('extra')], body: page.body + '\n- [S2] 再核对一次。' }
  const draft = wiki.propose(two, 'author')
  const edit = (value: WikiPage) => wiki.edit(draft.id, draft.revision, value, 'reviewer')
  assert.throws(() => edit({ ...two, sources: two.sources.slice().reverse() }), { code: 'WIKI_CHANGED' })
  assert.throws(() => edit(page), { code: 'WIKI_CHANGED' })
  assert.throws(() => edit({ ...two, body: clause }), { code: 'INVALID_POLICY_MARKER' })
  db.prepare('UPDATE wiki_change_requests SET payload_json=? WHERE id=?')
    .run(JSON.stringify({ ...two, body: '- [S3] ' + clause }), draft.id)
  assert.throws(() => wiki.approve(draft.id, 1, 'reviewer'), { code: 'INVALID_POLICY_MARKER' })
  assert.equal(wiki.drafts()[0]?.revision, 1)
  const saved = edit(two)
  assert.throws(() => wiki.approve(draft.id, 1, 'reviewer'), { code: 'REVISION_CONFLICT' })
  wiki.approve(draft.id, saved.revision, 'reviewer')
  assert.equal(wiki.current(page.id)?.body, two.body)
})

test('K02 审核员能看首次待审摘录，错误保留草稿，语义核对独立于来源定位', async t => {
  const { app, knowledge, wiki } = fixture(t)
  const draft = wiki.propose(page, 'author')
  const base = '/api/wiki/drafts/' + draft.id
  assert.equal(knowledge.preview('edu-verified-card', '1', 'p1'), null)
  const evidence = (await app.inject(base + '/sources')).json()
  assert.equal(evidence.sources[0].text, clause)
  assert.equal(evidence.trace.status, 'verified')
  const save = (body: string, revision: number) => app.inject({ url: base, method: 'PATCH',
    payload: { revision, title: page.title, aliases: [], links: [], body } })
  const bad = await save('- [S2] ' + clause, 1)
  assert.equal(bad.statusCode, 400)
  assert.match(bad.json().message, /第 1 行.*S2/)
  assert.equal(wiki.drafts()[0]?.page.body, page.body)
  const opposite = await save('- [S1] 校车制卡无需申请单。', 1)
  assert.equal(opposite.statusCode, 200)
  const approve = (revision: number, meaningChecked = false) => app.inject({ url: base + '/approve',
    method: 'POST', payload: { revision, meaningChecked } })
  assert.equal((await approve(2)).statusCode, 400)
  assert.equal(wiki.current(page.id), null)
  assert.equal((await save(page.body, 2)).statusCode, 200)
  assert.equal((await approve(3, true)).statusCode, 200)
  assert.equal(knowledge.preview('edu-verified-card', '1', 'p1')?.text, clause)
})

test('W02 审核能力与路由一致，关闭后保留历史状态，普通成员不可见', async t => {
  for (const mode of ['absent', 'disabled', 'enabled']) {
    const app = Fastify()
    t.after(() => app.close())
    let actor = 'reviewer'
    let calls = 0
    const enabled = mode === 'enabled'
    registerWikiReviewRoutes(app, {
      accountId: async () => actor, reviewers: new Set(['reviewer']),
      dashboard: () => mode === 'absent' ? {} : { autoReview: { running: false } },
      retry: enabled ? async () => { calls++ } : undefined,
      drafts: () => {}, history: () => [], withdraw: () => {},
    })
    const response = await app.inject('/api/wiki')
    assert.deepEqual(response.json().capabilities, { canScan: true, canRetry: enabled, autoReviewEnabled: enabled })
    const retry = await app.inject({ method: 'POST', url: '/api/wiki/auto-review/retry' })
    assert.equal(retry.statusCode, enabled ? 200 : 404)
    assert.equal(calls, Number(enabled))
    actor = 'member'
    assert.equal((await app.inject('/api/wiki/access')).json().canReview, false)
    assert.equal((await app.inject('/api/wiki')).json().capabilities, undefined)
  }
})
