import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { WikiStore } from '../src/wiki-store.js'
import { digest } from '../src/wiki-auto-sources.js'
import { AutoReview } from '../src/wiki-auto-review.js'
import { wikiContext } from '../src/wiki-query.js'
import type { AgentContext } from '../src/agent/context.js'
import type { ModelClient } from '../src/agent/model-client.js'

const message = '请假须提前一天联系带班老师。'
const topic = '请假办理'
const scope = 'scope: {"campus":{"kind":"all"},"format":"any"}'
function policy(version = '1', content = message, id = 'leave') {
  return ['---', 'id: ' + id, 'version: ' + version, 'title: ' + topic, 'source: 合成制度',
    'status: reviewed', 'desensitized: true', scope, '---', '## 请假条件', content].join('\n')
}
const draft = (s = message) => ({ claims: [{ source: 1, statement: s, quote: s }], question: '' })
const pass = { supported: [1], complete: true, scopeMatches: true, conflict: false, question: '' }
const echo: ModelClient = { async generate(req) {
  const data = JSON.parse(req.input)
  return data.claims ? { ...pass, supported: data.claims.map((_: unknown, i: number) => i + 1) }
    : { claims: data.sources.map((s: {text: string}, i: number) => ({ source: i+1, statement: s.text, quote: s.text })), question: '' }
} }

function setup(t: TestContext, model: ModelClient = echo, timeout = 2000) {
  const db = openDatabase(':memory:')
  const knowledge = new KnowledgeStore(db)
  const wiki = new WikiStore(db)
  const service = new AutoReview(db, wiki, model, { timeout })
  t.after(async () => { await service.stop(); db.close() })
  const propose = () => wiki.propose({ id: 'edu-review-test', title: topic, kind: 'policy', body: '过期的草稿内容',
    aliases: [], links: [], sources: [{ documentId: 'leave', version: '1', passageId: 'p1' }] }, 'editor')
  return { db, wiki, service, knowledge, propose }
}

test('参考稿只对已读版本退出队列，疑点按原文显示，换版重查，不提升来源状态', async t => {
  let calls = 0
  const { db, knowledge, wiki, service } = setup(t, { async generate() { calls++; return {} } })
  const sample = policy().replace('reviewed', 'sample')
  knowledge.importMarkdown(sample)
  await service.run()
  const save = db.prepare("INSERT OR REPLACE INTO wiki_source_assessments VALUES('leave','1',?,?,?,datetime('now'))")
  save.run(digest(sample), 'question', '以哪份考勤规定为准？')
  await service.run()
  assert.equal(service.snapshot().exceptions[0]?.question, '以哪份考勤规定为准？')
  save.run(digest(sample), 'reference', '旧话术仅用于带教')
  await service.run()
  assert.equal(service.snapshot().exceptions.length, 0)
  assert.equal(knowledge.preview('leave','1','p1')?.status, 'sample')
  knowledge.importMarkdown(policy('2').replace('reviewed', 'sample'))
  await service.run()
  assert.equal(service.snapshot().exceptions.length, 1)
  assert.equal(calls, 0)
  assert.equal(wiki.pages().length, 0)
})

test('独立导入进程写入同一库，服务按变更自动复核，停止后不再触发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'leader-wiki-events-'))
  const file = join(dir, 'test.sqlite')
  const db = openDatabase(file)
  new KnowledgeStore(db)
  const wiki = new WikiStore(db)
  const service = new AutoReview(db, wiki, echo)
  const writer = openDatabase(file)
  try {
    const importer = new KnowledgeStore(writer)
    service.start()
    await service.run()
    importer.importMarkdown(policy())
    for (let i = 0; i < 100 && !wiki.pages().length; i++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(wiki.pages().length, 1)
    await service.stop()
    importer.importMarkdown(policy('2'))
    await service.run()
    assert.equal(wiki.pages()[0]?.version, 1)
    assert.ok(wiki.pages()[0]?.stale)
  } finally {
    await service.stop()
    writer.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('新增资料自动发布，每段复核，重跑不重复，撤回后不恢复', async t => {
  const { wiki, service, knowledge } = setup(t)
  knowledge.importMarkdown(policy())
  await service.run()
  assert.equal(service.snapshot().published, 1)
  const page = wiki.pages()[0]!
  assert.equal(page.body, '- [S1] ' + message)
  await service.run(true)
  assert.equal(wiki.history(page.id).length, 1)
  const hit = wikiContext(wiki, knowledge, { topicQuestion: topic } as AgentContext)
  assert.equal(hit.passages[0]?.documentId, 'leave')
  wiki.withdraw(page.id, 1, 'editor')
  await service.run()
  assert.equal(wiki.pages().length, 0)
})

test('已有草稿修正遗漏后独立复审，换版按章节定位新段落', async t => {
  let reviews = 0
  const { wiki, service, knowledge, propose } = setup(t, { async generate(req, signal) {
    if (JSON.parse(req.input).claims && ++reviews === 1) return { ...pass, complete: false, question: '确认请假期限。' }
    return echo.generate(req, signal)
  } })
  knowledge.importMarkdown(policy())
  propose()
  await service.run()
  assert.equal(reviews, 2)
  const page = wiki.pages()[0]!
  assert.equal(page.id, 'edu-review-test')
  const next = '请假须提前两天联系带班老师。'
  knowledge.importMarkdown(policy('2', next).replace('## 请假条件', '## 其他\n报名核对联系人。\n## 请假条件'))
  assert.equal(wiki.current(page.id), null)
  await service.run()
  assert.equal(wiki.current(page.id)?.version, 2)
  assert.equal(wiki.current(page.id)?.sources[0]?.passageId, 'p2')
  assert.match(wiki.current(page.id)!.body, /两天/u)
  knowledge.withdraw('leave', '2')
  await service.run()
  assert.equal(wiki.current(page.id), null)
  assert.match(service.snapshot().exceptions[0]!.question, /撤回/u)
})

test('样例、缺少脱敏声明、疑似隐私、范围不清和个人资料不外发', async t => {
  let calls = 0
  const { wiki, service, knowledge, propose } = setup(t, { async generate() { calls++; return {} } })
  knowledge.importMarkdown(policy().replace('reviewed','sample'))
  const old = propose()
  assert.throws(() => wiki.approve(old.id, 1, 'editor'), /已审核/u)
  knowledge.importMarkdown(policy('1', message,'raw').replace('desensitized: true',''))
  knowledge.importMarkdown(policy('1', '手机 13800000000', 'pii'))
  knowledge.importMarkdown(policy('1', message,'unknown').replace(scope,''))
  knowledge.importPersonal('private-owner','personal-local','个人资料','不能外发')
  await service.run()
  assert.equal(calls, 0)
  assert.equal(wiki.pages().length, 0)
  assert.equal(service.snapshot().exceptions.length, 4)
  assert.equal(knowledge.preview('leave','1','p1')?.status, 'sample')
})

test('已审批的原文互相冲突，暂停旧页且不得新增冲突页', async t => {
  const { wiki, service, knowledge } = setup(t, { async generate(req, signal) {
    if (JSON.parse(req.input).comparisons?.length) return { ...pass, conflict: true, question: '请假提前一天还是两天？' }
    return echo.generate(req, signal)
  } })
  knowledge.importMarkdown(policy())
  await service.run()
  const page = wiki.pages()[0]!
  knowledge.importMarkdown(policy('1', '请假须提前两天联系带班老师。', 'other'))
  await service.run()
  assert.equal(service.snapshot().exceptions.length, 2)
  assert.equal(wiki.current(page.id), null)
  assert.equal(wiki.pages().filter(p => !p.stale).length, 0)
  assert.equal(wikiContext(wiki, knowledge, { topicQuestion: topic } as AgentContext).mode, 'none')
})

test('引用伪造、错误数字、缺少逐项复核和格式错误均不发布', async t => {
  for (const output of [draft('捏造的五个字'), { ...draft(), claims: [{ source: 1, quote: message, statement: '提前8天请假。' }] },
    { ...pass, supported: [] }, { ok: true }]) {
    const { wiki, service, knowledge } = setup(t, { async generate(req) {
      return 'supported' in output && !JSON.parse(req.input).claims ? draft() : output
    } })
    knowledge.importMarkdown(policy())
    await service.run()
    assert.equal(wiki.pages().length, 0)
    assert.equal(service.snapshot().exceptions.length, 1)
  }
})

test('同一段的多条结论使用同一来源号，错号拒绝后重新起草', async t => {
  let attempts = 0
  const second = '是否符合补课条件由带班老师核实。'
  const { knowledge, service, wiki } = setup(t, { async generate(req) {
    const data = JSON.parse(req.input)
    if (data.claims) return { ...pass, supported: [1, 2] }
    assert.equal(data.sources[0].source, 1)
    assert.match(req.instructions, /每条结论的 source 必须都填 1/u)
    attempts++
    return { question: '', claims: [
      { source: 1, statement: message, quote: message },
      { source: attempts === 1 ? 2 : 1, statement: second, quote: second },
    ] }
  } })
  knowledge.importMarkdown(policy('1', message + '\n' + second))
  await service.run()
  assert.equal(attempts, 2)
  assert.equal(wiki.pages()[0]?.body.split('[S1]').length, 3)
})

test('超时后终止，保留核实问题', async t => {
  const keepAlive = setTimeout(() => {}, 2000)
  t.after(() => clearTimeout(keepAlive))
  const { wiki, service, knowledge } = setup(t, { generate: () => new Promise(() => {}) }, 20)
  knowledge.importMarkdown(policy())
  await service.run()
  assert.equal(wiki.pages().length, 0)
  assert.match(service.snapshot().exceptions[0]!.question, /失败/u)
})

test('复核时人工编辑优先，禁止覆盖', async t => {
  const { wiki, service, knowledge, propose } = setup(t, { async generate(req, signal) {
    if (JSON.parse(req.input).claims) {
      const item = wiki.drafts()[0]!
      wiki.edit(item.id, item.revision, { ...item.page, body: '必须保留的编辑' }, 'editor')
    }
    return echo.generate(req, signal)
  } })
  knowledge.importMarkdown(policy())
  propose()
  await service.run()
  assert.equal(wiki.pages().length, 0)
  assert.equal(wiki.drafts()[0]?.page.body, '必须保留的编辑')
})

test('审核期间导入新版，旧版本绝不发布', async t => {
  let changed = false
  const { wiki, service, knowledge } = setup(t, { async generate(req, signal) {
    if (!changed && JSON.parse(req.input).claims) {
      changed = true
      knowledge.importMarkdown(policy('2', '请假改为提前两天申请。'))
    }
    return echo.generate(req, signal)
  } })
  knowledge.importMarkdown(policy())
  await service.run()
  const page = wiki.pages()[0]!
  assert.equal(page.version, 1)
  assert.equal(page.sources[0]?.version, '2')
})
