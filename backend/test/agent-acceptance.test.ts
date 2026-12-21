import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import { prepareContext } from '../src/agent/context.js'
import type { AgentContext } from '../src/agent/context.js'
import type { EvidenceRanker, SearchMatch } from '../src/agent/retrieval.js'
import type { AgentInput, AgentResult } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'

const sampleNames = ['consultation-review.v1', 'notes.v1', 'training.v1']
const preparationReference = 'consultation-review/1/p1'

function acceptanceSession(t: TestContext, fixtures = sampleNames, extraMarkdown: string[] = [], rankEvidence?: EvidenceRanker) {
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
    rankEvidence,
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
    references: [preparationReference], text: /校区：\n形式：线上 \/ 线下/ },
  { name: 'colloquial trial preparation', question: '家长想先体验一节，有啥要先确认的？', kind: 'answered', scene: 'trial',
    references: [preparationReference], text: /学习目标/ },
  { name: 'morning reading handover without material', question: '晨读交接时要核对什么？', kind: 'insufficient',
    scene: 'morning_reading', references: [], text: /缺少晨读或带读的处理依据/ },
  { name: 'only samples for a scoped booking decision', question: '武汉校区线上试听能直接排吗？', kind: 'insufficient',
    scene: 'trial', references: [preparationReference], text: /现行审批口径.*教务核实/ },
  { name: 'refund method without material', question: '退费要核对哪些材料？按什么标准判断超时？', kind: 'insufficient',
    scene: 'refund', references: [], text: /现有资料/ },
  { name: 'a general refund timeline is a method question', question: '退款一般什么时候到账？', kind: 'insufficient',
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

const rescheduleSample = [
  '---', 'id: trial-reschedule', 'version: 1', 'title: 试听预约沟通示例', 'source: 合成验收', 'status: sample', '---', '',
  '## 试听预约的时间冲突与改约', '',
  '改约时先核实备选场次，和家长确认后再更新预约记录。', '',
  '- 顾问示例：我先核对这两个时段，再和您确认。',
].join('\n')

test('Agent acceptance: asks only for campus and gives approval and availability checks before preparation', async (t) => {
  const ask = acceptanceSession(t, sampleNames, [rescheduleSample])
  const pending = await ask('家长在外地，孩子只有周日上午有空。线上试听能直接安排吗？能或不能请先说结论，缺什么就列出要补的信息。')
  assert.equal(pending.trace.intent, 'trial_rule')
  assert.equal(pending.trace.format, 'online')
  assert.equal(pending.result.kind, 'needs_more_info')
  assert.equal(pending.result.followUp, '请补充这次试听适用的校区。')
  assert.deepEqual(pending.result.clarifications?.map(({ id }) => id), ['campus'])
  assert.doesNotMatch(pending.text, /试听预约记录|线上还是线下|改约|顾问示例/u)

  const { result, text, trace } = await ask('校区：浦东')
  assert.equal(trace.intent, 'trial_rule')
  assert.equal(trace.campus, '浦东')
  assert.equal(trace.format, 'online')
  assert.ok(trace.searches.some(({ matches }) => matches.some(({ id }) => id === 'trial-reschedule/1/p1')))
  assert.equal(result.kind, 'insufficient')
  assert.equal(result.title, '目前无法确认浦东线上试听能否直接安排')
  assert.equal(result.conclusion, result.title)
  assert.equal(text.split('\n')[0], result.conclusion)
  assert.match(result.steps[0] ?? '', /浦东线上试听.*现行审批口径.*浦东校区教务核实/u)
  assert.match(result.steps[1] ?? '', /周日上午.*场次.*看不到.*浦东校区教务查档期/u)
  assert.deepEqual(result.deliverable, { kind: 'steps', text: result.steps.join('\n') })
  assert.doesNotMatch(text, /顾问示例|两个时段|改约|试听预约记录/u)
  assert.equal(result.followUp, undefined)
})

test('Agent acceptance: a request to check booking rules is distinct from a request to check an existing appointment', async (t) => {
  const ask = acceptanceSession(t)
  for (const question of [
    '帮我查一下浦东校区线上试听能否直接安排，可以列出要补的信息。',
    '这位学员线下预约成功了。浦东校区线上试听能不能直接安排？',
  ]) {
    const prospective = await ask(question)
    assert.equal(prospective.trace.intent, 'trial_rule', question)
    assert.ok(prospective.trace.searches.length > 0)
  }

  for (const question of ['这个孩子线上试听约上了吗？', '已经预约成功了吗？', '浦东校区的线上试听安排好了吗？']) {
    const { result, text, trace } = await ask(question)
    assert.equal(trace.intent, 'actual_record', question)
    assert.equal(result.kind, 'needs_verification')
    assert.equal(trace.searches.length, 0)
    assert.match(text.split('\n')[0] ?? '', /目前无法确认实际预约状态/u)
    assert.match(result.deliverable?.text ?? '', /试听预约记录.*预约结果.*更新时间/u)
  }
})

test('Agent acceptance: a refund status check names the record and fields without estimating arrival', async (t) => {
  const { result, text, trace } = await acceptanceSession(t)(
    '浦东校区张小朋友上周试听的退款到哪一步了？今天能不能到账？',
  )
  assert.equal(trace.intent, 'actual_record')
  assert.equal(result.kind, 'needs_verification')
  assert.deepEqual(trace.searches, [])
  assert.deepEqual(result.referenceIds, [])
  assert.equal(result.conclusion, result.title)
  assert.equal(text.split('\n')[0], result.conclusion)
  assert.match(result.conclusion ?? '', /无法确认.*看不到今天能否到账/u)
  assert.match(result.steps[0] ?? '', /负责教务.*退款申请及审批记录.*该学员这一笔.*当前节点和更新时间/u)
  assert.deepEqual(result.deliverable, { kind: 'steps', text: result.steps.join('\n') })
  assert.equal(result.followUp, undefined)
  assert.doesNotMatch(text, /已到账|今天(?:能|会|不能|不会)到账|预计|承诺/u)
})

test('Agent acceptance: enrollment, class, attendance and profile checks name the appropriate record', async (t) => {
  const ask = acceptanceSession(t)
  for (const [question, record] of [
    ['这位学员的报名成功了吗？', /报名记录.*报名状态.*更新时间/u],
    ['帮我查一下这位学员排在哪个班。', /排班记录.*班次.*上课时间.*更新时间/u],
    ['这位学员今天到课了吗？', /到课记录.*签到结果.*更新时间/u],
    ['帮我查一下这位学员的档案。', /学员档案.*当前课程.*更新时间/u],
    ['这单到哪一步？', /办理记录.*当前节点.*更新时间/u],
    ['今天到账了没？', /支付及到账记录.*支付状态.*更新时间/u],
  ] as const) {
    const { result, text, trace } = await ask(question)
    assert.equal(trace.intent, 'actual_record', question)
    assert.equal(result.kind, 'needs_verification')
    assert.deepEqual(trace.searches, [])
    assert.match(text.split('\n')[0] ?? '', /目前(?:无法确认|看不到)/u)
    assert.match(result.deliverable?.text ?? '', record)
  }
})

test('Agent acceptance: rescheduling retains the proposed time after asking whether to cancel', async (t) => {
  for (const [question, reply] of [
    ['家长说原来约的试听时间来不了了，我怎么回？', '不是取消，想改到周日上午。'],
    ['家长说之前订的试听这回赶不过来，我应该怎么回？', '不取消，改到周日上午。'],
  ] as const) {
    const ask = acceptanceSession(t, [], [rescheduleSample], (matches) => [...matches])
    const pending = await ask(question)
    assert.equal(pending.trace.intent, 'method')
    assert.equal(pending.result.kind, 'needs_more_info')
    assert.match(pending.result.followUp ?? '', /取消这次试听，还是想改期/u)
    assert.equal(pending.trace.searches.length, 0)

    const confirmed = await ask(reply)
    assert.equal(confirmed.result.kind, 'answered')
    assert.match(confirmed.result.deliverable?.text ?? '', /周日上午.*备选.*核实.*场次.*确认后再更新预约记录/u)
    assert.deepEqual(confirmed.result.referenceIds, ['trial-reschedule/1/p1'])
    assert.equal(confirmed.result.followUp, undefined)
  }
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
  assert.equal(pending.result.kind, 'insufficient')
  assert.equal(pending.result.followUp, undefined)
  assert.equal(pending.result.clarifications, undefined)
  assert.match(pending.text, /线上试听.*审批口径/u)
  const campus = await ask('武汉校区')
  assert.equal(campus.result.kind, 'insufficient')
  assert.equal(campus.trace.format, 'online')
  const offline = await ask('我刚说错了，改线下')
  assert.equal(offline.result.kind, 'insufficient')
  assert.equal(offline.trace.campus, '武汉校区')
  assert.ok(offline.trace.searches.every(({ query }) => /线下/.test(query) && !/线上/.test(query)))
  assert.match(offline.text, /试听形式由线上改为线下/u)
  assert.match(offline.text, /现行审批口径.*教务核实/u)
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
  const fields = ['校区：', '形式：线上 / 线下', '场次：未确认，先不要约']
  assert.deepEqual(standard.result.steps, fields)
  assert.deepEqual(standard.result.deliverable, { kind: 'checklist', text: fields.join('\n') })
  assert.match(standard.result.notices?.[0] ?? '', /脱敏演示资料/u)
  assert.doesNotMatch(standard.text, /脱敏演示资料/u)

  const ask = acceptanceSession(t, [...sampleNames, 'consultation-review.v2'])
  const { result, text, trace } = await ask('给我一份预约前核对表')
  assert.equal(trace.intent, 'trial_checklist', JSON.stringify(trace))
  assert.equal(result.kind, 'answered')
  assert.deepEqual(result.referenceIds, ['consultation-review/2/p1'])
  assert.equal(result.deliverable?.text, fields.join('\n'))
  assert.doesNotMatch(text, /复查时间|预约待确认|审批|手机号|学习目标/u)
})

test('Agent acceptance: appointment forms keep the five sourced fields ready to copy', async (t) => {
  const booking = [
    '---', 'id: booking-form', 'version: 1', 'title: 试听预约示例', 'source: 合成验收', 'status: sample', '---', '',
    '## 预约试听前核实校区、形式和场次', '',
    '预约试听前先核实校区、线上或线下形式，以及学员可用时段。试听场次未确认时先不要预约，由对应岗位核实。已约名额以预约记录为准。',
  ].join('\n')
  const ask = acceptanceSession(t, [], [booking])
  const expected = ['校区：', '形式：线上 / 线下', '可用时段：', '场次：未确认，先不要约', '已约名额：以预约记录为准'].join('\n')
  for (const question of [
    '给我一张表',
    '想给家长安排一节试听，预约之前要先确认哪几项？',
    '给我一份预约前核对表',
  ]) {
    const { result, text } = await ask(question)
    assert.equal(result.kind, 'answered', question)
    assert.deepEqual(result.deliverable, { kind: 'checklist', text: expected })
    assert.deepEqual(result.referenceIds, ['booking-form/1/p1'])
    assert.ok(result.notices?.some((notice) => notice.includes('脱敏演示资料')))
    assert.equal(text, result.conclusion + '\n\n' + expected)
  }
})

test('Agent acceptance: a parent reply requested as one WeChat message is a single cited paragraph', async (t) => {
  const outcome = [
    '---', 'id: parent-outcome', 'version: 1', 'title: 报名沟通案例', 'source: 合成验收', 'status: sample', '---', '',
    '## 不确定课堂效果', '',
    '- 顾问示例：您最希望先看到孩子出现什么变化？', '',
    '- 顾问示例：如果您愿意，我先核实试听安排，请老师在试听时重点观察，结束后反馈。',
  ].join('\n')
  const { result, text } = await acceptanceSession(t, [], [outcome])(
    '家长说不知道学了以后效果怎么样，我下一句怎么回？给我一句能直接发到微信的。',
  )
  const expected = '您最希望先看到什么变化？是更愿意开口，还是能把一段内容说完整？如果您愿意，我先看试听时间，请老师试听时重点看这一点，结束后把孩子的表现反馈给您。'
  assert.equal(result.kind, 'answered')
  assert.deepEqual(result.deliverable, { kind: 'parent_message', text: expected })
  assert.deepEqual(result.steps, [expected])
  assert.deepEqual(result.referenceIds, ['parent-outcome/1/p1'])
  assert.equal(result.excerpts?.length, 2)
  assert.match(result.notices?.[0] ?? '', /脱敏演示资料/u)
  assert.equal(text, result.conclusion + '\n\n' + expected)
})

test('Agent acceptance: omit unsupported and explicitly unnecessary template fields', async (t) => {
  const partial = [
    '---', 'id: limited-trial-checklist', 'version: 1', 'title: 试听前准备', 'source: 脱敏测试', 'status: sample', '---', '',
    '## 预约试听前核对', '', '预约试听前仅核对可预约时段和已约名额，不必记录学员顾虑或试听场次。',
  ].join('\n')
  const { result, trace, text } = await acceptanceSession(t, [], [partial])('给我一份预约前核对表')
  assert.equal(result.kind, 'answered', JSON.stringify(trace))
  assert.deepEqual(result.referenceIds, ['limited-trial-checklist/1/p1'])
  assert.deepEqual(result.deliverable, { kind: 'checklist', text: '可用时段：\n已约名额：' })
  assert.doesNotMatch(text, /学员顾虑|校区|场次|手机号|预约记录/u)
})

test('Agent acceptance: no applicable preparation evidence means no empty form', async (t) => {
  const { result, text, trace } = await acceptanceSession(t, ['notes.v1', 'training.v1'])('给我试听准备的空白检查表')
  assert.equal(result.kind, 'insufficient', JSON.stringify(trace))
  assert.deepEqual(result.referenceIds, [])
  assert.doesNotMatch(text, /____/)
  assert.match(text, /现有资料没有可用于预约前核对表的项目/)
  assert.equal(trace.searches.length, 2)
})
