import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { SearchMatch } from '../src/agent/retrieval.js'
import { prepareContext } from '../src/agent/context.js'
import { runDiagnostics } from '../src/agent/diagnostics.js'
import { createAcademicAgent } from '../src/agent/index.js'
import { guardPolicyClaims } from '../src/agent/policy-guard.js'
import type { AgentInput } from '../src/contracts.js'

const question = '线上试听能直接安排吗？'
const correction = '你是想问审核的标准对吧 其实不同校区的线上的审核标准都是一样的'
const history: AgentInput['history'] = [{ question, answer: {
  id: 'a', kind: 'needs_more_info', title: '请确认试听条件', steps: [],
  followUp: '请补充这次试听适用的校区。', citations: [],
} }]
const follow = (question: string) => prepareContext({ runId: 'two', question, history })
const context = follow(correction)

test('P1 replay: retains trial approval without inventing a campus', () => {
  assert.equal(prepareContext({ runId: 'one', question, history: [] }).intent, 'trial_rule')
  assert.equal(context.scene, 'trial')
  assert.equal(context.intent, 'trial_rule')
  assert.equal(context.campus, undefined)
  assert.equal(context.campusScope, 'all')
  assert.equal(context.unverifiedUniformity, true)
  assert.equal(context.topicQuestion, question)
  assert.match(context.primaryQuery, /线上试听/u)
  assert.equal(follow('武汉校区').intent, 'trial_rule')
  assert.equal(follow('换个问题，报名后怎么退费？').scene, 'refund')
})

function replaced(text: string) {
  const draft = { kind: 'insufficient' as const, title: '线上试听', steps: [text], referenceIds: [] }
  return guardPolicyClaims(context, draft, new Map()) !== draft
}

test('P1 replay: isolated and combined reminders pass', () => {
  assert.equal(replaced('线上试听需要补充审核依据。'), false)
  assert.equal(replaced('退费请另行核实。现行已审核制度存在冲突，暂无法直接确认。'), false)
  assert.equal(replaced('线上试听需核实。退费请另行核实。'), false)
  assert.equal(replaced('线上试听收费100元。退费请另行核实。'), false)
  assert.equal(replaced('线上试听需要补充审核依据。退费请另行核实。'), false)
  assert.equal(replaced('线上试听必须确认审核依据。退费请另行核实。'), false)
  assert.equal(replaced('线上试听需核实。退费扣费10%。'), true)
})

test('P1 diagnostics link retry steps without copying input or unpublished content', async () => {
  const lines: string[] = []
  const diagnose = runDiagnostics('two', 'one', line => lines.push(line))
  const agent = createAcademicAgent({ diagnose, search: () => [] })
  await agent.generate({ runId: 'two', question: question + '隐私标记', history: [] }, () => {}, new AbortController().signal)
  const events = lines.map(line => JSON.parse(line))
  assert.deepEqual(new Set(events.map(e => e.event)), new Set(['input', 'tool', 'evidence', 'output']))
  assert.ok(events.every((e, i) => e.runId === 'two' && e.retryOf === 'one' && e.stepIndex === i + 1))
  assert.equal(events.at(-1).rule, 'pass')
  assert.doesNotMatch(lines.join(''), /隐私标记|请补充|能直接安排/u)
})

test('P1 rollback reproduces both deviations', async t => {
  for (const flag of ['DIALOGUE', 'QUERY', 'OUTPUT', 'RETRIEVAL']) disable(t, flag)
  assert.equal(follow(correction).campus, '其实不同校区')
  assert.equal(follow(correction).scene, 'general')
  const lines: string[] = []
  const actions = [
    { action: 'search_knowledge', query: '线上课 审核 报名 标准' },
    { action: 'answer', kind: 'insufficient', title: '线上试听', paragraphs: ['线上试听需要补充审核依据。退费请另行核实。'] },
  ]
  const agent = createAcademicAgent({
    diagnose: runDiagnostics('two', undefined, line => lines.push(line)),
    search: () => [], catalog: () => [], model: { generate: async () => actions.shift() },
  })
  const result = await agent.generate({ runId: 'two', question: correction, history }, () => {}, new AbortController().signal)
  const events = lines.map(line => JSON.parse(line))
  assert.match(result.title, /退费/u)
  assert.ok(events.find(e => e.event === 'tool').proposal.includes('报名'))
  assert.equal(events.at(-1).rule, 'refund.claim')
  assert.equal(events.at(-1).crossSentence, true)
  assert.equal(events.at(-1).field, 'steps.0')
  assert.equal(events.at(-1).sentence, 1)
  assert.doesNotMatch(lines.join(''), /另行核实|需要补充|其实不同/u)
})

function disable(t: TestContext, flag: string) {
  const key = 'JIAOWU_P1_' + flag
  const old = process.env[key]
  process.env[key] = '0'
  t.after(() => {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
  })
}

const online: SearchMatch = {
  documentId: 'trial', version: '1', passageId: 'p1', referenceId: 'direct',
  title: '试听审批', section: '试听审批', source: '合成验收', status: 'reviewed',
  scope: { campus: { kind: 'all' }, format: 'online' }, text: '线上试听可直接安排。',
}
const offline: SearchMatch = { ...online, scope: { campus: { kind: 'all' }, format: 'offline' }, text: '线下试听可直接安排。' }
const required: SearchMatch = { ...online, referenceId: 'required', passageId: 'p2', text: '线上试听必须先审批。' }
const exception: SearchMatch = { ...required, scope: { campus: { kind: 'specific', names: ['武汉校区'] }, format: 'online' } }

async function ask(matches: SearchMatch[], reply = correction) {
  const agent = createAcademicAgent({
    search: (_, query) => {
      assert.match(query, /试听/u)
      assert.doesNotMatch(query, /报名|退费/u)
      return matches
    },
    catalog: () => [], model: { generate: async () => assert.fail('fixed trial path must skip model') },
  })
  return agent.generate({ runId: 'two', question: reply, history }, () => {}, new AbortController().signal)
}

test('P1 distinguishes corrections, short supplements, continuation, ambiguity and switch', () => {
  for (const text of ['各校区都一样', '各校区审核标准一样', '所有校区统一']) {
    assert.equal(follow(text).intent, 'trial_rule')
    assert.equal(follow(text).action, 'correct')
  }
  assert.equal(follow('武汉校区').action, 'supplement')
  assert.equal(follow('继续').action, 'continue')
  assert.equal(follow('不清楚').action, 'ambiguous')
  assert.equal(follow('虚构校区').campus, undefined)
  assert.equal(follow('虚构校区').action, 'ambiguous')
  assert.equal(follow('各校区审核标准不一样').unverifiedUniformity, undefined)
  assert.equal(follow(correction).pending, 'approval')
  assert.equal(follow('换个问题，报名后怎么退费？').action, 'switch')
})

test('P1 trial decision requires applicable approval evidence and asks only for differences', async () => {
  for (const matches of [[offline], [{ ...online, status: 'sample' as const }], [], [{ ...online, version: '' }]]) {
    const gap = await ask(matches)
    assert.equal(gap.kind, 'insufficient')
    assert.equal(gap.followUp, undefined)
    assert.match(gap.steps.join(''), /待核实.*线上试听.*审批口径/u)
    assert.deepEqual(gap.referenceIds, [])
  }
  assert.equal((await ask([online])).title, '试听可直接安排')
  assert.deepEqual((await ask([required])).referenceIds, ['required'])
  assert.match((await ask([online, exception])).followUp ?? '', /校区/u)
  assert.equal((await ask([exception], '武汉校区')).title, '试听安排前需要审批')
  assert.equal((await ask([exception], '校区：武汉')).title, '试听安排前需要审批')
})

test('P1 blocks unsupported commitments across sentences and fields', () => {
  for (const text of ['这笔退款。明天一定到账', '退款金额500元', '退费扣10%', '退款无需审批', '退款已经批准', '这笔退款。已通过审核。', '这笔退费。审批通过了。', '退费需要补充材料。']) {
    assert.ok(replaced(text), text)
  }
  const result = guardPolicyClaims(context, { kind: 'insufficient', title: '这笔退款', steps: ['明天一定到账'], referenceIds: [] }, new Map())
  assert.doesNotMatch(JSON.stringify(result), /一定到账/u)
  assert.match(result.title, /试听/u)
})

test('P1 independent output rollback', t => {
  disable(t, 'OUTPUT')
  assert.ok(replaced('线上试听需要补充审核依据。退费请另行核实。'))
  assert.equal(follow(correction).intent, 'trial_rule')
})

test('P1 independent retrieval rollback', async t => {
  disable(t, 'RETRIEVAL')
  assert.match((await ask([offline])).followUp ?? '', /校区/u)
})

test('P1 independent query rollback', t => {
  disable(t, 'QUERY')
  assert.doesNotMatch(follow(correction).primaryQuery, /试听/u)
  assert.equal(follow(correction).intent, 'trial_rule')
})

test('P1 independent dialogue rollback', t => {
  disable(t, 'DIALOGUE')
  assert.equal(follow(correction).scene, 'general')
  assert.equal(follow(correction).campus, undefined)
})

test('P1 same conversation replays both turns against only an offline policy', async () => {
  const turns: AgentInput['history'] = []
  const queries: string[] = []
  const agent = createAcademicAgent({
    search: (_, query) => { queries.push(query); return [offline] },
    catalog: () => [], model: { generate: async () => assert.fail('must not enter the registration search loop') },
  })
  for (const [index, text] of [question, correction, '继续'].entries()) {
    const runId = 'turn-' + index
    const result = await agent.generate({ runId, question: text, history: turns }, () => {}, new AbortController().signal)
    assert.equal(result.kind, 'insufficient')
    assert.equal(result.followUp, undefined)
    assert.match(result.title, /线上试听能否直接安排/u)
    assert.doesNotMatch(result.steps.join(''), /退费|报名/u)
    assert.equal(result.steps.join('').includes('各校区审核标准一致'), index === 1)
    turns.push({ question: text, answer: { ...result, id: runId, citations: [] } })
  }
  assert.ok(queries.length >= 3 && queries.every(query => query.includes('试听') && !/报名|退费/u.test(query)))
})
