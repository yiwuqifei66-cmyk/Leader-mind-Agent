import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import { prepareContext } from '../src/agent/context.js'
import type { AgentContext } from '../src/agent/context.js'
import type { SearchMatch } from '../src/agent/retrieval.js'
import type { AgentInput, AgentResult } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'

const sampleNames = ['consultation-review.v1', 'notes.v1', 'training.v1']
const preparationReference = 'consultation-review/1/p1'

function acceptanceSession(t: TestContext, fixtures = sampleNames, extraMarkdown: string[] = []) {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const store = new KnowledgeStore(db)
  for (const name of fixtures) {
    store.importMarkdown(readFileSync(new URL(`../fixtures/knowledge/${name}.md`, import.meta.url), 'utf8'))
  }
  for (const markdown of extraMarkdown) store.importMarkdown(markdown)

  const history: AgentInput['history'] = []
  const searches: { query: string; matches: { id: string; status: SearchMatch['status']; scope?: SearchMatch['scope'] }[] }[] = []
  const agent = createAcademicAgent({
    chunkDelay: 0,
    search: (_runId, query, _signal, conditions) => {
      const matches = store.search(query, conditions).map((hit) => ({
        ...hit, referenceId: `${hit.documentId}/${hit.version}/${hit.passageId}`,
      }))
      searches.push({ query, matches: matches.map((hit: SearchMatch) => ({
        id: hit.referenceId, status: hit.status, scope: hit.scope,
      })) })
      return matches
    },
  })
  return async (question: string) => {
    searches.length = 0
    const input = { runId: `acceptance-${history.length + 1}`, question, history }
    const { intent, scene, campus, format } = prepareContext(input)
    const deltas: string[] = []
    const result = await agent.generate(input, (delta) => deltas.push(delta), new AbortController().signal)
    const { referenceIds, ...answer } = result
    history.push({ question, answer: { ...answer, id: input.runId, citations: [] } })
    const trace = { question, intent, scene, campus, format, searches: [...searches], kind: result.kind, referenceIds }
    if (process.env.WORKBENCH_AGENT_DIAGNOSTICS === '1') t.diagnostic(JSON.stringify(trace))
    return { result, text: deltas.join(''), trace }
  }
}

type Case = {
  name: string
  question: string
  kind: AgentResult['kind']
  scene?: AgentContext['scene']
  references: string[]
  text?: RegExp
  noSearch?: boolean
}

const cases: Case[] = [
  { name: 'standard checklist', question: '预约试听前要核对什么？', kind: 'answered', scene: 'trial',
    references: [preparationReference], text: /学习目标/ },
  { name: 'colloquial trial preparation', question: '家长想先体验一节，有啥要先确认的？', kind: 'answered', scene: 'trial',
    references: [preparationReference], text: /学习目标/ },
  { name: 'morning reading handover without material', question: '晨读交接时要核对什么？', kind: 'insufficient',
    scene: 'morning_reading', references: [], text: /缺少晨读或带读的处理依据/ },
  { name: 'only samples for a scoped booking decision', question: '武汉校区线上试听能直接排吗？', kind: 'insufficient',
    scene: 'trial', references: [preparationReference], text: /核实现行审批口径/ },
  { name: 'refund method without material', question: '退费要核对哪些材料？按什么标准判断超时？', kind: 'insufficient',
    scene: 'refund', references: [], text: /现有资料/ },
  { name: 'individual refund status', question: '这笔退费到哪一步了？', kind: 'needs_verification',
    references: [], text: /退款申请及审批记录/, noSearch: true },
  { name: 'overdue refund records', question: '今天哪些退款单超时了？', kind: 'needs_verification',
    references: [], text: /退款申请及审批记录/, noSearch: true },
]

for (const example of cases) {
  test(`Agent acceptance: ${example.name}`, async (t) => {
    const { result, trace, text } = await acceptanceSession(t)(example.question)
    const diagnostics = JSON.stringify(trace)
    assert.equal(result.kind, example.kind, diagnostics)
    assert.deepEqual(result.referenceIds, example.references, diagnostics)
    if (example.scene) assert.equal(trace.scene, example.scene, diagnostics)
    if (example.text) assert.match(text, example.text, diagnostics)
    assert.ok(trace.searches.length <= 2, diagnostics)
    if (example.noSearch) assert.equal(trace.searches.length, 0, diagnostics)
  })
}

test('Agent acceptance: remote trial slot is a scoped booking question', async (t) => {
  const { result, trace } = await acceptanceSession(t)('武汉校区的孩子想远程体验一节，能不能先占个位？')
  const diagnostics = JSON.stringify(trace)
  assert.equal(trace.campus, '武汉校区', diagnostics)
  assert.equal(trace.format, 'online', diagnostics)
  assert.equal(trace.intent, 'trial_rule', diagnostics)
  assert.equal(result.kind, 'insufficient', diagnostics)
  assert.deepEqual(result.referenceIds, [preparationReference], diagnostics)
})

test('Agent acceptance: morning reading handover cites its own evidence when supplied', async (t) => {
  const morning = [
    '---', 'id: morning-handover', 'version: 1', 'title: 晨读交接示例', 'source: 脱敏测试', 'status: sample', '---', '',
    '## 晨读交接', '', '晨读交接时核对已记录的到课情况和未核实的问题。',
  ].join('\n')
  const { result, text, trace } = await acceptanceSession(t, sampleNames, [morning])('晨读交接时要核对什么？')
  assert.equal(result.kind, 'answered', JSON.stringify(trace))
  assert.deepEqual(result.referenceIds, ['morning-handover/1/p1'])
  assert.match(text, /核对已记录的到课情况/)
})

test('Agent acceptance: uses SQLite across campus and format corrections', async (t) => {
  const ask = acceptanceSession(t)
  const pending = await ask('这个线上试听能直接排吗？')
  assert.equal(pending.result.kind, 'needs_more_info')
  assert.equal(pending.result.followUp, '请补充这次试听适用的校区。')
  assert.deepEqual(pending.result.clarifications?.map(({ id }) => id), ['campus'])
  const campus = await ask('武汉校区')
  assert.equal(campus.result.kind, 'insufficient')
  assert.equal(campus.trace.format, 'online')
  const offline = await ask('我刚说错了，改线下')
  assert.equal(offline.result.kind, 'insufficient')
  assert.equal(offline.trace.campus, '武汉校区')
  assert.ok(offline.trace.searches.every(({ query }) => /线下/.test(query) && !/线上/.test(query)))
  assert.match(offline.text, /试听形式由线上改为线下/u)
  assert.match(offline.text, /核实现行审批口径/u)
  const changedTopic = await ask('退费要核对哪些材料？')
  assert.equal(changedTopic.trace.scene, 'refund')
  assert.equal(changedTopic.trace.campus, undefined)
  assert.doesNotMatch(changedTopic.text, /武汉校区|试听形式/u)
})

test('Agent acceptance: a correction explains the changed condition and replaces the cited rule', async (t) => {
  const onlineQuote = '可以直接安排试听。'
  const offlineQuote = '审批通过后方可安排试听。'
  const rules = [['online', onlineQuote], ['offline', offlineQuote]].map(([format, quote]) => [
    '---', `id: wuhan-${format}`, 'version: 1', 'title: 武汉校区试听审批', 'status: reviewed', 'source: 合成验收',
    `scope: ${JSON.stringify({ campus: { kind: 'specific', names: ['武汉校区'] }, format })}`,
    '---', '', '## 预约试听审批', '', quote,
  ].join('\n'))

  const ask = acceptanceSession(t, [], rules)
  const initial = await ask('武汉校区线上试听能直接排吗？')
  assert.equal(initial.result.kind, 'answered')
  assert.equal(initial.result.title, '试听可直接安排')
  assert.deepEqual(initial.result.referenceIds, ['wuhan-online/1/p1'])
  assert.deepEqual(initial.result.excerpts, [{ referenceId: 'wuhan-online/1/p1', quote: onlineQuote }])
  assert.doesNotMatch(initial.text, /试听形式由/u)

  const corrected = await ask('改线下')
  assert.equal(corrected.result.kind, 'answered')
  assert.equal(corrected.result.title, '试听安排前需要审批')
  assert.deepEqual(corrected.result.referenceIds, ['wuhan-offline/1/p1'])
  assert.deepEqual(corrected.result.excerpts, [{ referenceId: 'wuhan-offline/1/p1', quote: offlineQuote }])
  const explanation = '本轮试听形式由线上改为线下，已按武汉校区线下试听的条件重新核对。'
  assert.ok(corrected.result.steps.includes(explanation))
  assert.ok(corrected.text.includes(explanation))
  assert.doesNotMatch(corrected.text, /可以直接安排/u)

  const changedAgain = await ask('改线上')
  assert.equal(changedAgain.result.title, initial.result.title)
  assert.deepEqual(changedAgain.result.referenceIds, initial.result.referenceIds)
  assert.match(changedAgain.text, /试听形式由线下改为线上/u)
})

test('Agent acceptance: a new template cites the active version and keeps the original preparation scope', async (t) => {
  const standard = await acceptanceSession(t)('给我一份预约试听准备的空白检查表')
  assert.equal(standard.result.kind, 'answered', JSON.stringify(standard.trace))
  assert.deepEqual(standard.result.referenceIds, [preparationReference])
  assert.deepEqual(standard.result.steps.slice(0, 6), [
    '学习目标：________', '学员顾虑：________', '已说明的课程信息：________',
    '适用校区：________', '试听形式（线上或线下）：________', '待核实问题：________',
  ])
  assert.match(standard.result.steps.at(-1) ?? '', /脱敏演示资料/)

  const ask = acceptanceSession(t, [...sampleNames, 'consultation-review.v2'])
  const { result, text, trace } = await ask('给我一份预约前核对表')
  assert.equal(trace.intent, 'trial_checklist', JSON.stringify(trace))
  assert.equal(result.kind, 'answered')
  assert.deepEqual(result.referenceIds, ['consultation-review/2/p1'])
  assert.match(text, /学习目标：_+.*待核实问题：_+/s)
  assert.doesNotMatch(text, /复查时间|预约待确认|审批|手机号/)
})

test('Agent acceptance: omit unsupported and explicitly unnecessary template fields', async (t) => {
  const partial = [
    '---', 'id: limited-trial-checklist', 'version: 1', 'title: 试听前准备', 'source: 脱敏测试', 'status: sample', '---', '',
    '## 预约试听前核对', '', '预约试听前仅核对学习目标，不必记录学员顾虑。',
  ].join('\n')
  const { result, trace, text } = await acceptanceSession(t, [], [partial])('给我一份预约前核对表')
  assert.equal(result.kind, 'answered', JSON.stringify(trace))
  assert.deepEqual(result.referenceIds, ['limited-trial-checklist/1/p1'])
  assert.match(text, /学习目标：_+/)
  assert.doesNotMatch(text, /学员顾虑|适用校区|手机号/)
})

test('Agent acceptance: no applicable preparation evidence means no empty form', async (t) => {
  const { result, text, trace } = await acceptanceSession(t, ['notes.v1', 'training.v1'])('给我试听准备的空白检查表')
  assert.equal(result.kind, 'insufficient', JSON.stringify(trace))
  assert.deepEqual(result.referenceIds, [])
  assert.doesNotMatch(text, /____/)
  assert.match(text, /现有资料没有可用于预约前核对表的项目/)
  assert.equal(trace.searches.length, 2)
})
