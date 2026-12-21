import { TeamKnowledge } from '../src/team-knowledge.js'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareContext } from '../src/agent/context.js'
import { runKnowledgeLoop } from '../src/agent/loop.js'
import { protectQuery } from '../src/agent/query.js'
import { evaluateRetrieval, type EvaluationCase, type EvaluationPassage } from '../src/agent/retrieval-evaluation.js'

const trial = '线上试听能直接安排吗？'
const context = prepareContext({ runId: 'second', question: '审核标准都一样', history: [
  { question: trial, answer: { id: 'a', kind: 'needs_more_info', title: '试听', followUp: '哪个校区？', steps: [], citations: [] } },
] })

test('P3 restores the booking goal, preserves synonyms and user-requested other topics', () => {
  for (const proposal of ['线上课 审核 报名 标准', '收款', '退费', '审核标准']) {
    const events: Record<string, unknown>[] = []
    const query = protectQuery(context, proposal, (_, data) => events.push(data))
    assert.match(query, /线上试听能否直接安排.*审核/u)
    assert.doesNotMatch(query, /报名|退费|收款/u)
    assert.equal(events[0]?.reason, proposal === '审核标准' ? 'restore_goal' : 'topic_drift')
  }
  const synonym = '远程体验课是否先审再约课'
  assert.equal(protectQuery(context, synonym), synonym)
  const mixed = trial + '另外退费怎么申请？'
  assert.equal(protectQuery({ ...context, question: mixed }, mixed), mixed)
  assert.equal(protectQuery({ ...context, action: 'switch' }, '退费'), '退费')
})

test('P3 protects actual knowledge loop calls and logs original and executed topics', async () => {
  const queries: string[] = []
  const events: Record<string, unknown>[] = []
  const actions = [{ action: 'search_knowledge', query: '线上报名 收款' },
    { action: 'answer', kind: 'insufficient', title: '待核实', paragraphs: ['请核对线上试听流程。'],
      deliverableKind: 'steps', referenceIds: [] }]
  await runKnowledgeLoop({
    input: { question: context.question, runId: 'p3', history: [] }, context, signal: new AbortController().signal,
    search: (_, query) => { queries.push(query); return [] },
    model: { generate: async () => actions.shift() }, catalog: () => [],
    diagnose: (_, data) => events.push(data),
  })
  assert.ok(queries.length)
  assert.match(queries[0]!, /线上试听能否直接安排/u)
  assert.ok(events.some(event => event.reason === 'topic_drift'))
})

// Synthetic, frozen test fixtures only. No import into the business knowledge base.
const snapshot: EvaluationPassage[] = [
  ['t1', 'trial', '线上试听预约前必须通过审核，再安排试听。'],
  ['t2', 'trial', '线下试听可直接安排，无需先审。'],
  ['t3', 'trial', '试听改期请先核对原预约，再提交改约。'],
  ['t4', 'handover', '试听结束后交接学习目标和家长反馈。'],
  ['r1', 'refund', '退费申请由经办教务核对原合同与付款凭证。'],
  ['p1', 'payment', '线上报名收款后核对支付记录及电子协议。'],
  ['p2', 'payment', '线上报名审核标准以提交的报名材料为准。'],
  ['i1', 'invoice', '公司发票开票前确认公对公转账。'],
  ['c1', 'class', '调班申请应先核实目标班级的空位。'],
  ['a1', 'attendance', '学员缺勤先查到课记录，再联系家长。'],
  ['l1', 'level', '级别测评需要预约测试时段。'],
  ['h1', 'training', '新人带教先观察课堂，再由导师反馈。'],
].map(([id, business, text]) => ({
  id: id!, business: business!, text: text!, version: 'fixture-v1', status: 'reviewed', visibility: 'team',
}))

function item(question: string, business: string, expected?: string, candidate = question): EvaluationCase {
  return { id: question, business, candidate, applicable: expected ? [expected] : [],
    context: question === trial ? context : prepareContext({ runId: 'benchmark', question, history: [] }) }
}

const cases = [
  item(trial, 'trial', 't1', '线上报名审核标准'),
  item('线上试听能否直接约课？', 'trial', 't1', '收款 付款'),
  item('线下试听需要审核吗', 'trial', 't2'),
  item('试听改期怎么处理', 'trial', 't3'),
  item('试听后怎么移交', 'handover', 't4'),
  item('退费怎么申请', 'refund', 'r1'),
  item('退钱如何办理', 'refund', 'r1'),
  item('报名后如何核对收款', 'payment', 'p1'),
  item('对公开票', 'invoice', 'i1'),
  item('如何申请换班', 'class', 'c1'),
  item('孩子没来上课', 'attendance', 'a1'),
  item('级别测试怎么预约', 'level', 'l1'),
  item('退款扣多少', 'refund'),
  item('公司发票开票周期', 'invoice'),
  item('线上试听需要哪些材料', 'trial'),
  item('线上试听预约是否收费', 'trial'),
]

test('P3 same snapshot benchmark with separate unsupported cases and permission controls', () => {
  const results = evaluateRetrieval(snapshot, cases, 100)
  console.log(JSON.stringify(results))
  const hidden: EvaluationPassage[] = [
    { ...snapshot[0]!, id: 'x', text: '退款扣多少', status: 'sample' },
    { ...snapshot[0]!, id: 'y', text: '公司发票开票周期', visibility: 'personal' },
  ]
  const repeat = evaluateRetrieval([...hidden, ...snapshot], cases)
  assert.equal(results.length, 5)
  // c8db92c incorrectly answered the fee question in all five modes.
  assert.ok(results[1]!.top1 > results[0]!.top1)
  for (const [i, row] of results.entries()) {
    assert.deepEqual({ ...row, ms: 0 }, { ...repeat[i], ms: 0 })
    assert.equal(row.supported, 12)
    assert.equal(row.missing.length, 4)
    assert.deepEqual(row.falseAnswers, [])
    assert.deepEqual(row.wrong, [])
    assert.equal(row.correct.length, row.top5)
    assert.ok(row.top5 >= [9, 10, 12, 12, 12][i]!)
    assert.ok(row.top1 >= [7, 9, 12, 11, 12][i]!)
    assert.ok(row.ms > 0)
  }
})

test('P3 switches are independent', t => {
  for (const key of ['JIAOWU_P3_REWRITE', 'JIAOWU_P3_EVAL']) {
    const old = process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  process.env.JIAOWU_P3_REWRITE = '0'
  assert.equal(protectQuery(context, '报名'), '报名')
  assert.equal(evaluateRetrieval(snapshot, cases).length, 5)
  process.env.JIAOWU_P3_EVAL = '0'
  assert.deepEqual(evaluateRetrieval(snapshot, cases), [])
})

test('EVAL-01 fee requires a scoped statement, independent of approval or payment', () => {
  const question = '线上试听预约是否收费'
  for (const [text, supported] of [
    ['线上试听预约前必须通过审核，再安排试听。', false],
    ['线上试听预约前核对支付记录。', false],
    ['线上试听预约收费待核实。', false],
    ['线上试听预约免费？', false],
    ['线下试听预约免费。', false],
    ['线上试听预约免费。线上试听预约收费50元。', false],
    ['仅首次线上试听预约免费。', true],
    ['线上试听预约收费50元。', true],
    ['线上试听预约免费。', true],
  ] as const) {
    const doc = { ...snapshot[0]!, text }
    for (const query of [question, '线上试听预约要掏钱吗？']) {
      for (const row of evaluateRetrieval([doc], [item(query, 'trial', supported ? doc.id : undefined)])) {
        assert.deepEqual(row.falseAnswers, [])
        assert.equal(row.correct.length, Number(supported), text)
      }
    }
  }
  assert.throws(() => evaluateRetrieval([...snapshot, snapshot[0]!], cases), /duplicate/)
  const control = cases.map(entry => ({ ...entry, candidate: entry.context.topicQuestion }))
  const original = evaluateRetrieval(snapshot, control)[0]!
  console.log('Original user questions', original.top5, original.top1)
  assert.deepEqual(original.falseAnswers, [])
})

test('retrieval, query, evaluation and policy use dictionaries and typed evidence', () => {
  for (const name of ['retrieval', 'query', 'retrieval-evaluation', 'policy-guard', 'claim-validation',
    'loop', 'wiki-scene', 'wiki-draft', 'attachment-reader', 'personal-memory', 'memory-preferences',
    'appointment-change', 'file-request', 'wiki-quote', 'compose', '../team-knowledge', '../knowledge', '../wiki-query', 'answer', 'operations-evidence', 'router', 'index', 'terms', 'context', 'dialogue', 'business-evidence', 'checklist', 'evidence']) {
    const source = readFileSync(new URL('../src/agent/' + name + '.ts', import.meta.url), 'utf8')
    const file = ts.createSourceFile(name + '.ts', source, ts.ScriptTarget.Latest)
    function inspect(node: ts.Node) {
      if (ts.isRegularExpressionLiteral(node)) {
        const literal = node.getText(file)
        assert.ok(!Array.from(literal).some(char => char >= '㐀' && char <= '鿿'), name + ' ' + literal)
        assert.ok(!['retrieval', 'query', 'policy-guard', 'terms', 'business-evidence'].includes(name))
      }
      if (ts.isIdentifier(node)) assert.notEqual(node.text, 'RegExp', name)
      ts.forEachChild(node, inspect)
    }
    inspect(file)
  }
})

test('R2-03 team retrieval and ranking receive identical scenario and task hints', () => {
  for (const [query, scenario, task] of [
    ['试听预约改约退款', 'refund'], ['体验课预约时间冲突', 'trial', 'reschedule'],
    ['线上试听能否直接约', 'trial', 'booking'], ['试课留位', 'trial', 'booking'], ['普通咨询'],
  ] as const) {
    const hints: unknown[] = []
    const adapter = Object.assign(Object.create(TeamKnowledge.prototype) as TeamKnowledge, {
      service: { retrieve(hint: object) { hints.push(hint); return { documents: [] } } },
      samples: { searchSamples: () => [] },
      prefer(items: unknown[], hint: object) { hints.push(hint); return items },
    })
    adapter.search(query)
    adapter.rank([], query)
    const expected = { query, ...(scenario && { scenario }), ...(task && { task }) }
    assert.deepEqual(hints, [{ ...expected, viewer: { userId: 'workbench-reader', role: 'employee' },
      conditions: {}, purpose: 'mixed' }, expected])
  }
})
