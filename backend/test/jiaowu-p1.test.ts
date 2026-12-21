import assert from 'node:assert/strict'
import test from 'node:test'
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

test('P1 replay: trial → general with invalid campus', () => {
  assert.equal(prepareContext({ runId: 'one', question, history: [] }).intent, 'trial_rule')
  assert.equal(context.scene, 'general')
  assert.equal(context.intent, 'method')
  assert.equal(context.campus, '其实不同校区')
  assert.doesNotMatch(context.primaryQuery, /试听/u)
  assert.equal(follow('武汉校区').intent, 'trial_rule')
  assert.equal(follow('换个问题，报名后怎么退费？').scene, 'refund')
})

function replaced(text: string) {
  const draft = { kind: 'insufficient' as const, title: '线上试听', steps: [text], referenceIds: [] }
  return guardPolicyClaims(context, draft, new Map()) !== draft
}

test('P1 replay: isolated reminder passes, combination triggers refund template', () => {
  assert.equal(replaced('线上试听需要补充审核依据。'), false)
  assert.equal(replaced('线上试听需核实。退费请另行核实。'), false)
  assert.equal(replaced('线上试听需要补充审核依据。退费请另行核实。'), true)
  assert.equal(replaced('线上试听必须确认审核依据。退费请另行核实。'), true)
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

test('P1 fixed tool proposal and draft identify both deviations', async () => {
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
