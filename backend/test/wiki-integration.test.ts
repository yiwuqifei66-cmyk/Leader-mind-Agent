import { fixtureModel, plan, pass } from './structured-fixture.js'
import { reject } from './structured-fixture.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { accountCookie, AccountAuth } from '../src/account-auth.js'
import type { ModelClient } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { priceScenarioId, scanWiki, wikiIssues } from '../src/wiki-ingest.js'
import { WikiStore } from '../src/wiki-store.js'
import { AutoReview } from '../src/wiki-auto-review.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const priceId = 'team-edu-v1-course-pricing'
const concern = '家长嫌贵，想讲价，怎么回？'
function quote(version = '1', status = 'reviewed') {
  return ['---', 'id: ' + priceId, 'version: ' + version, 'title: 课程报价', 'source: 合成测试',
    'status: ' + status, 'scope: {"campus":{"kind":"all"},"format":"any"}', '---', '', '## 班型', '课程统一标价，线下班共24次面授，线上班共12次授课。'].join('\n')
}

async function setup(t: TestContext, model?: ModelClient, wikiEnabled = true) {
  const db = openDatabase(':memory:')
  new WorkbenchStore(db)
  const accounts = new AccountAuth(db, '', 'leader')
  async function register(name: string) {
    const { user, token } = await accounts.register(name, 'synthetic-test-only', false, undefined, undefined)
    return { cookie: accountCookie + '=' + token, 'x-workbench-account': user.id }
  }
  const reviewer = await register('wiki-review')
  const teacher = await register('wiki-teacher')
  const app = createApp({ db, model, accountLogin: true, defaultRole: 'leader', chunkDelay: 0,
    wikiEnabled, wikiReviewerIds: [reviewer['x-workbench-account']], memoryExtractor: async () => [] })
  t.after(async () => { await app.close(); db.close() })
  const knowledge = new KnowledgeStore(db)
  const id = randomUUID()
  const url = '/api/conversations/' + id
  const created = await app.inject({ method: 'POST', url: '/api/conversations', headers: teacher, payload: { id } })
  assert.equal(created.statusCode, 200)
  async function ask(question: string) {
    const res = await app.inject({ method: 'POST', url: url + '/messages', headers: teacher,
      payload: { requestId: randomUUID(), question } })
    assert.equal(res.statusCode, 202, res.body)
    const runUrl = '/api/runs/' + res.json<Submission>().runId
    await app.inject({ url: runUrl + '/events', headers: teacher })
    const run = (await app.inject({ url: runUrl, headers: teacher })).json<Run>()
    assert.equal(run.status, 'completed', JSON.stringify(run.error))
    assert.ok(run.answer)
    return run.answer
  }
  function api(path: string, payload?: object, method: 'GET' | 'POST' | 'PATCH' = payload ? 'POST' : 'GET') {
    return app.inject({ method, url: '/api/wiki' + path, headers: reviewer, payload })
  }
  return { db, app, knowledge, teacher, reviewer, ask, api }
}

test('报价按现行表头选列，线上线下分别引用正式原文，不能套错起算点', async t => {
  const { knowledge, db, ask } = await setup(t, { async generate(request) {
    const data = JSON.parse(request.input)
    if (data.candidate) return pass
    if (!data.tasks) {
      const format = data.question.includes('线下') ? 'offline' : 'online'
      return { tasks: [{ ...plan('课程报价'), scope: { campus: null, format } }] }
    }
    if (['线上活动优惠价多少？', '线下课程特批分期价格？'].includes(data.question)) return { claims: [] }
    const hit = data.facts.find(item => item.documentId === priceId)
    if (!hit) return { claims: [] }
    const column = data.tasks[0].scope.format === 'online' ? 3 : 2
    const text = hit.text.split('\n').slice(2).map(row => row.split('|')[column]).join('，')
    return { claims: [{ taskId: 'a', text, referenceIds: [hit.id] }] }
  } })
  const table = ['| 项目 | 线下课程 | 线上课程 |','| --- | --- | --- |',
    '| 课程原价 | 800 元 | 700 元 |','| 试听优惠价 | 600 元 | 500 元 |',
    '| 优惠有效规则 | 试听结束 3 小时内报名享受优惠价 | 添加老师后 24 小时内报名享受优惠价 |'].join('\n')
  knowledge.importMarkdown(quote().replace(/课程统一标价.*/u, table))
  const wiki = new WikiStore(db)
  const page = wiki.propose({ id:'edu-review-pricing', title:'报价核对', body:'仅用于导航', aliases:[], links:[], kind:'policy',
    sources:[{documentId:priceId,version:'1',passageId:'p1'}] }, 'tester')
  wiki.approve(page.id, 1, 'tester')
  for (const question of ['线下呢？', '那线下多少钱？', '线下课是多少？', '线上优惠从什么时候开始算？',
    '优惠从什么时候开始算？', '学费多少？', '那原价呢？']) {
    const start = await ask('线上课多少钱？')
    assert.equal(start.kind, 'answered')
    const result = await ask(question)
    assert.equal(result.kind, 'answered', question + JSON.stringify(result))
    assert.match(result.deliverable!.text, question.includes('线下') ? /800 元.+600 元[\s\S]+3 小时/u : /700 元.+500 元[\s\S]+24 小时/u)
    assert.equal(result.citations[0]?.documentId, priceId)
  }
  for (const [query, pattern] of [['线上课多少钱，优惠从什么时候开始算？', /700 元.+500 元[\s\S]+24 小时/u],
    ['线下班的价格是多少？', /800 元.+600 元[\s\S]+3 小时/u]] as const) {
    const result = await ask(query)
    assert.equal(result.kind, 'answered')
    assert.match(result.deliverable!.text, pattern)
    assert.deepEqual(result.citations.map(hit => [hit.documentId, hit.version, hit.passageId]), [[priceId,'1','p1']])
  }
  for (const question of ['线上活动优惠价多少？', '线下课程特批分期价格？']) {
    const reply = await ask(question)
    assert.doesNotMatch(JSON.stringify(reply), /[5678]00 元/)
  }
  knowledge.withdraw(priceId, '1')
  assert.equal((await ask('线上课多少钱？')).kind, 'needs_verification')
})

test('K04 关闭知识页不报价格，渠道不明先补问', async t => {
  const { ask, knowledge } = await setup(t, { async generate(request) {
    const data = JSON.parse(request.input)
    if (data.candidate) return pass
    if (data.tasks && data.question === '学费多少？') {
      const hit = data.facts[0]
      return { clarification: 'format', claims: [{ taskId: 'a', text: hit.text, referenceIds: [hit.id] }] }
    }
    if (data.tasks) return { claims: [] }
    return { tasks: [{ ...plan('课程报价'), missing: data.question === '学费多少？' ? ['渠道'] : [] }] }
  } }, false)
  knowledge.importMarkdown(quote().replace('课程统一标价', '课程报价按线上和线下分别核算'))
  assert.equal((await ask('学费多少？')).kind, 'needs_more_info')
  assert.equal((await ask('线上课多少钱？')).kind, 'needs_verification')
})

test('仅指定审核员可查看异常并重试自动审核', async t => {
  const old = process.env.WORKBENCH_WIKI_AUTO_REVIEW
  process.env.WORKBENCH_WIKI_AUTO_REVIEW = 'true'
  try {
    const { app, teacher, api, knowledge } = await setup(t)
    knowledge.importMarkdown(quote('1', 'sample'))
    const url = '/api/wiki/auto-review/retry'
    assert.equal((await app.inject({ method: 'POST', url, headers: teacher, payload: {} })).statusCode, 403)
    assert.equal((await app.inject({ url: '/api/wiki', headers: teacher })).statusCode, 403)
    assert.equal((await api('/auto-review/retry', {})).statusCode, 200)
    const result = (await api('')).json()
    assert.match(result.autoReview.exceptions[0].question, /待核样例/u)
    assert.equal(result.autoReview.published, 0)
  } finally {
    if (old === undefined) delete process.env.WORKBENCH_WIKI_AUTO_REVIEW
    else process.env.WORKBENCH_WIKI_AUTO_REVIEW = old
  }
})

test('自动制度发布后老师问答仅引用现行原文，换版更新引用', async t => {
  const calls: string[] = []
  const { knowledge, db, ask } = await setup(t, { async generate(request) {
    const data = JSON.parse(request.input)
    if (data.candidate) return pass
    if (!data.tasks) return { tasks: [{ ...plan(data.question), scope: { campus: null, format: 'online' } }] }
    const hit = data.facts[0]
    calls.push(data.guides[0]?.id)
    return { claims: [{ taskId: 'a', text: hit.text, referenceIds: [hit.id] }] }
  } })
  const wiki = new WikiStore(db)
  const service = new AutoReview(db, wiki, { async generate(request) {
    const data = JSON.parse(request.input)
    if (data.claims) return { complete: true, scopeMatches: true, supported: [1], conflict: false, question: '' }
    const text = data.sources[0].text
    return { claims: [{ source: 1, statement: text, quote: text }], question: '' }
  } })
  for (const version of ['1','2']) {
    const rule = '线上班每学期安排' + version + '次口语测评。'
    knowledge.importMarkdown(['---','id: oral-review', 'version: '+ version, 'title: 口语测评安排',
      'source: 合成校历', 'status: reviewed', 'desensitized: true',
      'scope: {"campus":{"kind":"all"},"format":"online"}', '---', rule].join('\n'))
    await service.run()
    const answer = await ask('线上班口语测评安排是怎样的？')
    assert.equal(calls.at(-1), wiki.pages()[0]!.id)
    assert.equal(answer.kind, 'answered', JSON.stringify(answer))
    assert.deepEqual(answer.citations.map(c => [c.documentId,c.version,c.passageId]), [['oral-review',version,'p1']])
    assert.ok(answer.deliverable?.text.includes(rule))
    assert.doesNotMatch(answer.deliverable!.text, /auto-policy-|\[S1\]/u)
  }
  await service.stop()
})

test('Wiki disabled leaves no tables, no reviewer capability and no scan endpoint', async t => {
  const { db, api } = await setup(t, undefined, false)
  assert.equal((await api('/access')).json().canReview, false)
  assert.equal((await api('/scan', {})).statusCode, 404)
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='wiki_pages'").get(), undefined)
})

test('only named reviewers can edit and publish, regardless of default leader role', async t => {
  const { db, app, knowledge, teacher, reviewer, api } = await setup(t)
  assert.equal((await app.inject({ url: '/api/wiki' })).statusCode, 401)
  assert.equal((await app.inject({ url: '/api/wiki/access', headers: teacher })).json().canReview, false)
  assert.equal((await app.inject({ method: 'POST', url: '/api/wiki/scan', headers: teacher })).statusCode, 403)
  assert.equal((await app.inject({ url: '/api/wiki', headers: { ...teacher, cookie: reviewer.cookie } })).statusCode, 401)
  assert.equal((await api('/access')).json().canReview, true)
  knowledge.importMarkdown(quote())
  knowledge.importPersonal('teacher', 'personal-test', '个人资料', '绝不复制此私有正文')
  db.exec("UPDATE knowledge_documents SET owner_session = NULL, category = 'leader_script' WHERE document_id='personal-test'")
  knowledge.importPersonal('teacher', 'personal-test-two', '第二份个人资料', '绝不复制此私有正文')
  const scan = await api('/scan', {})
  assert.equal(scan.json().documents, 1, scan.body)
  assert.equal(scan.json().created, 5)
  assert.equal((await api('/scan', {})).json().created, 0)
  const state = await api('')
  assert.doesNotMatch(state.body, /绝不复制|personal-test/u)
  const wiki = new WikiStore(db)
  const draft = wiki.drafts().find(d => d.page.id === priceScenarioId)!
  const base = '/drafts/' + draft.id
  const detail = await api(base + '/sources')
  assert.equal(detail.json().sources[0].documentId, priceId)
  assert.equal(detail.json().trace.status, 'verified')
  assert.equal(detail.json().revision, 1)
  assert.doesNotMatch(detail.body, /绝不复制|personal-test/u)
  assert.equal((await app.inject({ url: '/api/wiki' + base + '/sources', headers: teacher })).statusCode, 403)
  assert.equal((await api(base + '/suggest', { revision: 1 })).statusCode, 503)
  const edit = await api(base, { ...draft.page, title: '学费沟通', revision: 1, sources: [] }, 'PATCH')
  assert.equal(edit.statusCode, 200, edit.body)
  assert.equal(edit.json().page.sources.length, 1)
  assert.equal((await api(base + '/approve', { revision: 1 })).statusCode, 409)
  assert.equal((await api(base + '/approve', { revision: 2 })).statusCode, 200)
  const page = '/pages/' + priceScenarioId
  const published = await api(page + '/sources')
  assert.equal(published.json().version, 1)
  assert.deepEqual(published.json().trace, detail.json().trace)
  assert.equal((await app.inject({ url: '/api/wiki' + page + '/sources', headers: teacher })).statusCode, 403)
  const change = await api(page + '/revise', { version: 1 })
  assert.equal(change.statusCode, 200, change.body)
  assert.equal((await api('/drafts/' + change.json().id + '/reject', { revision: 1 })).statusCode, 200)
  assert.equal((await api(page + '/withdraw', { version: 1 })).statusCode, 200)
  assert.equal((await api(page + '/history')).json().versions[0].title, '学费沟通')
  assert.equal((await api(page + '/sources')).statusCode, 404)
  assert.equal(wiki.current(priceScenarioId), null)
})

test('AI suggestions use medium effort, keep originals fixed and record resolvable issues', async t => {
  const { db, api, knowledge } = await setup(t, { async generate(request) {
    assert.equal(request.reasoningEffort, 'medium')
    assert.doesNotMatch(request.input, /私有内容/u)
    return { body: '先核对班型', aliases: ['报名费用'], links: [], issues: ['时限待核对'] }
  } })
  knowledge.importMarkdown(quote())
  knowledge.importPersonal('teacher', 'personal-test', '私人笔记', '私有内容不参与整理')
  await api('/scan', {})
  const wiki = new WikiStore(db)
  const draft = wiki.drafts().find(d => d.page.id === priceScenarioId)!
  const suggestion = await api('/drafts/' + draft.id + '/suggest', { revision: 1 })
  assert.equal(suggestion.statusCode, 200, suggestion.body)
  assert.equal(wiki.pages().length, 0)
  assert.deepEqual(wiki.drafts().find(d => d.id === draft.id), draft)
  assert.equal(wiki.openIssues()[0]?.message, '时限待核对')
  assert.equal((await api('/issues/resolve', { id: wiki.openIssues()[0]!.id })).statusCode, 200)
  assert.equal(wiki.openIssues().length, 0)
})

test('published links guide the model, citations bind to original reviewed passages and expire on replacement', async t => {
  let seen: any
  const { db, knowledge, ask } = await setup(t, { async generate(request) {
    const data = JSON.parse(request.input)
    if (data.candidate) return pass
    if (!data.tasks) return { tasks: [plan('课程报价', 'parent_message')] }
    seen = data
    return { claims: [{ taskId: 'a', text: seen.facts[0].text, parentText: seen.facts[0].text, referenceIds: [seen.facts[0].id] }] }
  } })
  knowledge.importMarkdown(quote())
  const wiki = new WikiStore(db)
  scanWiki(db, wiki, 'actor')
  for (const draft of wiki.drafts()) {
    if (draft.page.sources.length) wiki.approve(draft.id, draft.revision, 'actor')
    else assert.throws(() => wiki.approve(draft.id, draft.revision, 'actor'), { code: 'WIKI_TRACE_INVALID' })
  }
  assert.ok(wiki.search('顾虑').some(p => p.id === priceScenarioId))
  const answer = await ask('线下班，' + concern)
  assert.ok(seen.guides.length)
  assert.ok(!seen.guides.some(guide => guide.id === 'workflow-consultation'))
  assert.equal(seen.facts.length, 1)
  assert.equal(answer.kind, 'answered')
  assert.deepEqual(answer.citations.map(c => [c.documentId, c.version, c.passageId]), [[priceId, '1', 'p1']])
  knowledge.importMarkdown(quote('2'))
  assert.equal(wiki.current(priceScenarioId), null)
  assert.ok(!wiki.search('嫌贵').some(p => p.id === priceScenarioId))
  assert.ok(wikiIssues(db, wiki).some(issue => issue.message.includes('暂停')))
  scanWiki(db, wiki, 'actor')
  const pending = wiki.drafts().find(d => d.page.id === priceScenarioId)!
  assert.equal(pending.page.sources[0]?.version, '2')
  knowledge.withdraw(priceId, '2')
  assert.throws(() => wiki.approve(pending.id, pending.revision, 'actor'))
})

test('missing policies never produce unsupported drafts across turns', async t => {
  const { ask } = await setup(t, fixtureModel('parent_message'))
  for (const question of [concern, '总价高', '线下 直述 试听前', '换个说法', '短一点']) {
    const answer = await ask(question)
    assert.equal(answer.kind, 'needs_verification')
    assert.deepEqual(answer.citations, [])
    assert.doesNotMatch(JSON.stringify(answer), /优惠|申请|转账|付款|分期|元/u)
  }
})

test('pricing from another column of the same reviewed table is not a valid claim', async t => {
  const { ask, knowledge, db } = await setup(t, { async generate(request) {
    const data = JSON.parse(request.input)
    if (data.candidate) return reject
    if (!data.tasks) return { tasks: [plan('课程报价')] }
    return { claims: [{ taskId: 'a', text: '线下共12次课', referenceIds: [data.facts[0].id] }] }
  } })
  knowledge.importMarkdown(quote().replace(/课程统一标价.*/u, '| 项目 | 线上课程 | 线下课程 |\n| 课时 | 12次课 | 24次课 |'))
  const wiki = new WikiStore(db)
  scanWiki(db, wiki, 'actor')
  const draft = wiki.drafts().find(d => d.page.id === priceScenarioId)!
  wiki.approve(draft.id, draft.revision, 'actor')
  const answer = await ask('线下班，' + concern)
  assert.equal(answer.kind, 'needs_verification')
  assert.doesNotMatch(JSON.stringify(answer), /12次/u)
})

test('failed verification discards installment and discount promises', async t => {
  let fail = false
  let reviews = 0
  const { ask, knowledge } = await setup(t, { async generate(request) {
    const data = JSON.parse(request.input)
    if (data.candidate) {
      reviews++
      if (fail) throw Error('timeout')
      return reject
    }
    if (!data.tasks) return { tasks: [plan('课程报价')] }
    return { claims: [{ taskId: 'a', text: '可以分期，先转账900元。', referenceIds: [data.facts[0].id] }] }
  } })
  knowledge.importMarkdown(quote())
  for (const failed of [false, true]) {
    fail = failed
    const answer = await ask('家长嫌贵，问能不能分期，怎么回？')
    assert.equal(answer.kind, 'needs_verification')
    assert.deepEqual(answer.citations, [])
    assert.doesNotMatch(JSON.stringify(answer), /优惠|转账|可以分期|900/u)
  }
  assert.equal(reviews, 2)
})
