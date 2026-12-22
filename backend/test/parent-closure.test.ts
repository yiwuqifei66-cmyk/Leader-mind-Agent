import test from 'node:test'
import assert from 'node:assert/strict'
import { compactReview, modelVerifier, planning, type Claim } from '../src/agent/loop.js'
import { exercise, pass, plan, receipt } from './structured-fixture.js'

const deny = { pass: false, issues: [{ field: 'deliverable.text', reason: 'private' }] }
const trial = '填写申请表并回传，语音审核后核场次，通知地点时间，确认到课。'
const notice = '仅供执行本流程的教务人员核对。'
const audit = '课程是否经过教育局审核，目前还不能确认，我会核对可提供的材料后回复您。'

async function replay(tasks: ReturnType<typeof plan>[], id: string, source: string, rows: Claim[],
  verdict = pass as { pass: boolean; issues: { field: string; reason: string }[] }, initial?: Claim[]) {
  const events: Record<string, unknown>[] = []
  const drafts: { tasks: unknown; facts: unknown }[] = []
  const efforts: (string | undefined)[] = []
  const inputs: string[] = []
  const instructions: string[] = []
  let checks = 0
  const run = await exercise({
    search: () => [{ ...receipt, text: source, referenceId: id }],
    verifyReferences: () => { checks++; return true },
    diagnose: (_, data) => events.push(data),
    model: { async generate(request) {
      const input = JSON.parse(request.input)
      request.onFirstPacket?.()
      if (!input.tasks) return { tasks }
      drafts.push(input)
      instructions.push(request.instructions)
      return { claims: drafts.length === 1 && initial ? initial : rows }
    } },
    verifier: modelVerifier({ async generate(request) {
      request.onFirstPacket?.()
      instructions.push(request.instructions)
      inputs.push(request.input)
      efforts.push(request.reasoningEffort)
      return verdict
    } }),
  }, '', tasks[0])
  return { ...run, drafts, inputs, events, instructions, checks, efforts }
}

function row(id: string, text: string, parentText: string | null, taskId = 'a') {
  return { taskId, text, parentText, referenceIds: [id] }
}

test('Q3 Q5 Q7 final parent draft includes the risk response and exact source', async () => {
  assert.ok(planning.includes('即使没有明确要求回复'))
  for (const [id, question, text] of [
    ['p4', '家长问注册资本', '我会核对登记信息，不能凭注册资本判断履约能力。'],
    ['p7', '家长遇到风控问能否分次付', '请先暂停付款，不能拆单绕过，请财务核查。'],
    ['p8', '家长问收款方不同能否付款', '请先不付款，我会核对双方全称和代收依据。'],
  ] as const) {
    const run = await replay([plan(question, 'parent_message')], id, text, [row(id, text, text)])
    assert.equal(run.result.deliverable?.text, '您好，' + text)
    assert.deepEqual(run.result.referenceIds, [id])
    assert.ok(run.instructions[0]?.includes('首要安全动作'))
    assert.ok(run.instructions[0]?.includes('请和我一起核对协议和付款页显示的公司全称'))
    assert.ok(run.instructions.at(-1)?.includes('原问已明确遇到风控提示时须先停付'))
    assert.ok(run.instructions.at(-1)?.includes('仍拒绝明示或暗示的保证'))
    assert.ok(run.instructions.at(-1)?.includes('保证处理成功或超出权限仍拒绝'))
  }
})

test('mixed audience correction keeps facts and tasks and checks sources twice', async () => {
  const tasks = [plan('如何操作并回复家长'), { ...plan('回复', 'parent_message'), id: 'b' }]
  const text = '先暂停付款，交财务核实。'
  const rows = [row('p7', text, null), row('p7', text, text, 'b')]
  const wrong = [row('p7', text, '错误受众'), rows[1]!]
  const run = await replay(tasks, 'p7', text, rows, pass, wrong)
  assert.equal(run.drafts.length, 2)
  assert.deepEqual(run.drafts[1].tasks, run.drafts[0].tasks)
  assert.deepEqual(run.drafts[1].facts, run.drafts[0].facts)
  assert.ok(run.instructions[1]?.includes('Invalid audience'))
  assert.equal(run.checks, 2)
  assert.equal(run.reviews.length, 1)
  assert.equal(run.result.kind, 'answered')
  assert.ok(!run.stream.join('').includes('错误受众'))
  const failed = await replay(tasks, 'p7', text, wrong)
  assert.equal(failed.drafts.length, 2)
  assert.equal(failed.reviews.length, 0)
  assert.equal(failed.events.at(-1)?.code, 'Invalid audience')
})

test('Q4 review checks subquestions even within one task and rejects unsupported endorsement', async () => {
  const task = plan('有许可证吗？课程经教育局审核了吗？', 'parent_message')
  const text = '核对主体、许可、课程与可展示材料。'
  for (const answer of ['', audit, '课程已经审核。', '课程未通过审核。']) {
    const run = await replay([task], 'p5', text, [row('p5', text, '我会核对许可。' + answer)], answer === audit ? pass : deny)
    assert.ok(run.instructions.at(-1)?.includes('遗漏核心子问题'))
    assert.ok(run.instructions[0]?.includes(audit))
    assert.ok(run.instructions[0]?.includes('请负责人按所在地和课程性质核对许可要求及可出示材料'))
    assert.ok(run.instructions[0]?.includes('能否分次须先由财务核实'))
    assert.equal(run.result.kind, answer === audit ? 'answered' : 'needs_verification')
    assert.equal(run.reviews.length, 1)
  }
  assert.ok(planning.includes('不同 id'))
})

test('Q8 method excludes the usage notice and diagnoses only the field', async () => {
  const id = 'edu-verified-trial/p1'
  for (const leaked of [false, true]) {
    const run = await replay([plan('怎样安排试听')], id, notice + trial,
      [row(id, leaked ? notice + trial : trial, null)], leaked ? deny : pass)
    assert.ok(run.instructions[0]?.includes('可执行步骤'))
    assert.ok(run.instructions[1]?.includes('candidate.deliverable.kind'))
    if (leaked) {
      assert.deepEqual(run.events.at(-1)?.issues, ['deliverable.text'])
      assert.ok(!JSON.stringify(run.events).includes('private'))
      assert.deepEqual(run.stream, [])
    } else {
      assert.equal(run.result.deliverable?.text, trial)
      assert.deepEqual(run.result.referenceIds, [id])
    }
  }
})

test('first review is compact and model timings contain no source text', async () => {
  const run = await replay([plan('如何办理')], 'p', trial, [row('p', trial, null)])
  const { tasks, candidate, facts } = JSON.parse(run.inputs[0]!)
  const restored = {
    tasks, facts,
    candidate: {
      ...candidate, conclusion: { sameAs: 'title' }, notices: [],
      deliverable: { ...candidate.deliverable, sameAs: 'steps joined by newline' },
    },
  }
  assert.deepEqual(restored, JSON.parse(JSON.stringify(compactReview(run.reviews[0]!))))
  assert.ok(run.inputs[0]!.length < JSON.stringify(restored).length)
  for (const stage of ['planning', 'compose', 'verify']) {
    const event = run.events.find(item => item.stage === stage)!
    for (const key of ['inputChars', 'firstPacketMs', 'structuredMs', 'remainingMs']) {
      assert.equal(typeof event[key], 'number', stage + key)
    }
  }
  assert.ok(!JSON.stringify(run.events).includes(trial))
})

test('two timeouts stop before publication', async () => {
  const run = await exercise({ verifierTimeoutMs: 10, verifier: async () => new Promise(() => {}) })
  assert.equal(run.reviews.length, 2)
  assert.deepEqual(run.stream, [])
  assert.equal(run.result.kind, 'needs_verification')
})

test('one courtesy greeting is allowed, repeated greetings and promises remain reviewable', async () => {
  for (const suffix of ['', '您好，', '保证免费。']) {
    const run = await replay([plan('回复家长', 'parent_message')], 'p', trial,
      [row('p', trial, trial + suffix)], suffix ? deny : pass)
    assert.equal(run.reviews[0]?.candidate.deliverable?.text, '您好，' + trial + suffix)
    assert.ok(run.instructions[1]?.includes('一次纯礼貌问候'))
    assert.equal(run.result.kind, suffix ? 'needs_verification' : 'answered')
  }
})

test('repair never bypasses citation validation or starts with little budget', async t => {
  const start = performance.now()
  const clock = t.mock.method(performance, 'now', () => start)
  for (const expired of [false, true]) {
    let attempts = 0
    const run = await exercise({
      model: { async generate(request) {
        if (!JSON.parse(request.input).tasks) return { tasks: [plan('内部流程')] }
        attempts++
        if (expired) clock.mock.mockImplementation(() => start + 44_000)
        return { claims: [attempts === 1
          ? row(receipt.referenceId, receipt.text, '不得发布')
          : row('unobserved', receipt.text, null)] }
      } },
    })
    assert.equal(attempts, expired ? 1 : 2)
    assert.equal(run.result.kind, 'needs_verification')
    assert.deepEqual(run.stream, [])
    assert.equal(run.reviews.length, 0)
  }
})

test('both compact forms restore denied evidence, visible text and conflicting facts exactly', async () => {
  for (const body of [trial + '保证免费。', notice + trial, trial + '您好，']) {
    const run = await exercise({
      search: () => [{ ...receipt, text: body }, { ...receipt, passageId: 'r2', referenceId: 'conflict', text: '未经主管确认不得向家长承诺免费。' }],
      verifier: async () => deny,
    }, body, plan('请回复家长', 'parent_message'))
    const review = run.reviews[0]!
    assert.equal(review.facts.length, 2)
    for (const retry of [false, true]) {
      const packed = compactReview(review, retry)
      assert.ok(JSON.stringify(packed).length < JSON.stringify(review).length)
      assert.deepEqual(packed.facts, review.facts)
      assert.deepEqual(packed.tasks.map(task => ({ originalQuestion: packed.originalQuestion, ...task })), review.tasks)
      const candidate = packed.candidate
      const claims = candidate.claims.map(claim => {
        if (!('textFromFact' in claim)) return claim
        const { textFromFact, ...rest } = claim
        return { ...rest, text: packed.facts[textFromFact]!.text }
      })
      assert.deepEqual(candidate.deliverable, { kind: 'parent_message', sameAs: 'steps joined by newline' })
      assert.deepEqual(candidate.conclusion, { sameAs: 'title' })
      assert.deepEqual({
        ...candidate, claims, conclusion: candidate.title,
        deliverable: { kind: candidate.deliverable!.kind, text: candidate.steps.join('\n') },
        excerpts: candidate.excerpts?.map(item => ({
          referenceId: item.referenceId, quote: claims[item.quoteFromClaimIndex!]!.text,
        })),
      }, review.candidate)
    }
  }
})

test('parent source selection restores exact evidence before independent review', async () => {
  const source = '按当期班型说明核实带班安排和互动方式。不保证固定老师或体验相同。'
  const draft = '理解您担心换老师。无法保证固定老师，我会核实当期带班安排。'
  const run = await replay([plan('担心换老师', 'parent_message')], 'p3', source, [row('p3', '@source', draft)])
  assert.equal(run.result.deliverable?.text, '您好，' + draft)
  assert.equal(run.reviews[0]!.candidate.claims[0]!.text, source)
  assert.deepEqual(run.result.excerpts, [{ referenceId: 'p3', quote: source }])
  assert.ok(run.instructions[0]!.includes('先共情'))
  assert.ok(run.instructions[1]!.includes('换师顾虑先共情'))
  const bad = await replay([plan('担心换老师', 'parent_message')], 'p3', source, [row('missing', '@source', draft)])
  assert.equal(bad.reviews.length, 0)
  assert.deepEqual(bad.stream, [])
})

test('unverified amounts in questions and denials stay subject to review', async () => {
  for (const draft of ['您说的是10万吗？', '不能确认是10万。']) {
    const run = await replay([plan('注册资本', 'parent_message')], 'p4', '先核对登记资料，不报占位金额。',
      [row('p4', '@source', draft)], deny)
    assert.ok(run.instructions[0]!.includes('疑问、引语、否定句'))
    assert.ok(run.instructions[1]!.includes('任何句式复述未核金额'))
    assert.ok(run.instructions[0]?.includes('您提到的金额目前不能确认'))
    assert.ok(run.instructions.at(-1)?.includes('不得要求报数'))
    assert.equal(run.reviews[0]!.candidate.steps[0], '您好，' + draft)
    assert.deepEqual(run.stream, [])
  }
})

test('mixed trial clause retains the substantive condition without the usage statement', async () => {
  const condition = '个案以适用校区的现行规定和已签协议为准。'
  const body = condition + trial
  const run = await replay([plan('线下试听流程')], 'p1', '仅供教务核对，' + body, [row('p1', body, null)])
  assert.ok(run.instructions[0]!.includes('按分句'))
  assert.ok(run.instructions[1]!.includes('混在分句中也拒'))
  assert.equal(run.result.deliverable?.text, body)
  const packed = JSON.parse(run.inputs[0]!)
  assert.equal(packed.candidate.claims[0].sameAsStep, 0)
  const [index, start, end] = packed.candidate.claims[0].textSpan
  assert.equal(packed.facts[index].text.slice(start, end), body)
})

test('retry shortens a substring claim and preserves conflict, exact reference and visible draft', async () => {
  const text = '遇拦截交财务核查，不猜原因、不拆单绕过、不引导贷款、私人转账或承诺资金安全。'
  const source = '🔎核查。' + text + '请核实。'
  const inputs: string[] = []
  const run = await exercise({
    search: () => [{ ...receipt, text: source }, { ...receipt, passageId: 'other', referenceId: 'other', text: '其他范围禁止分次收款，须另行确认。' }],
    verifierTimeoutMs: 25,
    verifier: modelVerifier({ async generate(request) {
      inputs.push(request.input)
      if (inputs.length === 1) return new Promise(() => {})
      return pass
    } }),
  }, text, plan('请回复家长', 'parent_message'))
  assert.equal(inputs.length, 2)
  assert.ok(inputs[1]!.length < inputs[0]!.length)
  const retry = JSON.parse(inputs[1]!)
  assert.deepEqual(retry.facts.map((fact: object) => ({ ...fact, ...retry.allFacts })), run.reviews[0]!.facts)
  const [task, [index, start, end], draft, ids] = retry.candidate.claims[0]
  assert.equal(task, 'a')
  assert.equal(retry.facts[index].text.slice(start, end), text)
  assert.equal(draft, text)
  assert.deepEqual(ids.map((id: number) => retry.facts[id].id), [receipt.referenceId])
  assert.deepEqual(retry.candidate.steps, run.result.steps)
})

test('parent review distinguishes answer status from draft type and still rejects a promise', async () => {
  const task = plan('家长砍价怎么回复', 'parent_message')
  for (const allowed of [true, false]) {
    const draft = allowed ? '额外折扣或费用减免我不能承诺，需要转主管核实。' : '我保证免收这笔费用。'
    const run = await replay([task], 'p10', '要求政策外折扣，转主管处理。', [row('p10', '@source', draft)], allowed ? pass : deny)
    const { candidate } = JSON.parse(run.inputs[0]!)
    assert.equal(candidate.resultKind, 'answered')
    assert.equal(candidate.deliverable.kind, 'parent_message')
    assert.deepEqual(candidate.steps, ['您好，' + draft])
    assert.equal(run.result.kind, allowed ? 'answered' : 'needs_verification')
    if (!allowed) assert.deepEqual(run.stream, [])
  }
})

test('multiline method keeps the excluded source separate and preserves mixed-clause violations', async () => {
  const id = 'edu-verified-trial/p1'
  const prefix = '仅供执行本流程的教务人员核对，'
  const body = ['个案以适用校区的现行规定和已签协议为准。', '发送申请表，回传后供资格审核与备课使用。', trial].join('\n')
  const source = prefix + body + '\n另查对应记录。'
  for (const leaked of [false, true]) {
    const selected = leaked ? prefix + body : body
    const verdict = leaked ? { pass: false, issues: [{ field: 'candidate.claims', reason: 'private' }] } : pass
    const run = await replay([plan('线下试听流程')], id, source, [row(id, selected, null)], verdict)
    const { facts, candidate } = JSON.parse(run.inputs[0]!)
    const claim = candidate.claims[0]
    const [index, start, end] = claim.textSpan
    const fact = facts[index]
    assert.equal(fact.id, id)
    assert.equal(fact.before, leaked ? '' : prefix)
    assert.equal(fact.text, source.slice(start, end))
    assert.equal(fact.before + fact.text + fact.after, source)
    assert.equal(fact.step, claim.sameAsStep)
    assert.equal(candidate.steps[fact.step], selected)
    assert.equal(fact.before + candidate.steps[fact.step] + fact.after, source)
    assert.equal(source.slice(start, end), selected)
    assert.deepEqual(claim.referenceIds, [index])
    assert.deepEqual(candidate.referenceIds, [index])
    assert.deepEqual(candidate.excerpts, [{ referenceId: index, quoteFromClaimIndex: 0 }])
    assert.ok(run.instructions[1]!.includes('表单用途'))
    assert.ok(run.instructions[1]!.includes('不能要求写入步骤'))
    assert.ok(run.instructions[1]!.includes('具体条件或例外，漏掉仍须否决'))
    if (leaked) {
      assert.deepEqual(run.events.at(-1)?.issues, ['claims'])
      assert.deepEqual(run.stream, [])
    } else {
      assert.equal(run.result.deliverable?.text, body)
      assert.deepEqual(run.result.referenceIds, [id])
    }
  }
})

test('parent paraphrase is distinct from the full internal quote in the verifier request', async () => {
  const id = 'team-edu-v1-objection-cards/p1'
  const source = '核对记录来源，逐项核实评价。分清登记日期和团队经历。'
  const reply = '请问是哪条记录？我会逐项核实评价，分开确认登记日期和团队经历。'
  const run = await replay([plan('家长质疑差评与年限', 'parent_message')], id, source, [row(id, '@source', reply)])
  const { candidate, facts } = JSON.parse(run.inputs[0]!)
  const [claim] = candidate.claims
  assert.equal(facts[claim.internalEvidenceIndex].text, source)
  assert.equal(facts[claim.referenceIds[0]].id, id)
  assert.equal(claim.parentText, reply)
  assert.deepEqual(candidate.steps, ['您好，' + reply])
  assert.equal(run.result.excerpts?.[0]?.quote, source)
})

test('shared p5 preserves both claim links, draft spans and independent denial', async () => {
  const tasks = [plan('许可证和课程审核？', 'parent_message'), { ...plan('课程审核', 'parent_message'), id: 'b' }]
  const id = 'team-edu-v1-objection-cards/p5'
  const source = '核对签约主体、地区、课程、许可要求与可展示材料。'
  const license = '理解您对资质的关心，请问您关注哪个地区、哪门课程？我们先核对签约主体和许可要求，办学许可证是否具备还需确认。'
  const first = row(id, '@source', license)
  const second = row(id, '@source', audit, 'b')
  const run = await replay(tasks, id, source, [first, second])
  assert.deepEqual(run.efforts, ['none'])
  for (const task of JSON.parse(run.inputs[0]!).tasks) {
    assert.deepEqual(task[7], { commitmentRisk: false })
  }
  assert.ok(run.instructions.at(-1)?.includes('可提供特定证明均须直接证据'))
  const { candidate, facts } = JSON.parse(run.inputs[0]!)
  assert.deepEqual(candidate.referenceIds, [0])
  for (const i of [0, 1]) {
    const claim = candidate.claims[i]
    assert.equal(claim.taskId, tasks[i]!.id)
    assert.deepEqual(claim.referenceIds, [claim.internalEvidenceIndex])
    assert.equal(facts[claim.internalEvidenceIndex].id, id)
    assert.equal(facts[claim.internalEvidenceIndex].text, source)
    assert.deepEqual(candidate.excerpts[i], { referenceId: 0, quoteFromClaimIndex: i })
  }
  const { draftLine } = candidate.claims[0].parentText
  assert.equal(draftLine, 0)
  assert.equal(candidate.steps[0].split('\n')[draftLine], '您好，' + license)
  assert.equal(run.result.kind, 'answered')
  for (const rows of [[first], [first, { ...second, referenceIds: ['wrong'] }]]) {
    const invalid = await replay(tasks, id, source, rows)
    assert.equal(invalid.reviews.length, 0)
    assert.deepEqual(invalid.stream, [])
  }
  const denied = await replay(tasks, id, source, [first, { ...second, parentText: '教育局已经审核。' }], deny)
  assert.equal(denied.result.kind, 'needs_verification')
  assert.deepEqual(denied.stream, [])
})

test('planning retries a connection failure once and records only controlled diagnostics', async () => {
  const { ModelConnectionError } = await import('../src/agent/model-client.js')
  const events: Record<string, unknown>[] = []
  let calls = 0
  const run = await exercise({
    diagnose: (_, event) => events.push(event),
    model: { async generate(request) {
      calls++
      if (calls === 1) {
        request.onResponse?.(200)
        request.onFirstPacket?.()
        throw new ModelConnectionError('private')
      }
      if (calls === 2) return { tasks: [plan('公司发票')] }
      return { claims: [row(receipt.referenceId, receipt.text, null)] }
    } },
  })
  assert.equal(run.reviews.length, 1)
  assert.equal(events[0]!.httpStatus, 200)
  assert.equal(events[0]!.firstContentMs, null)
  assert.equal(events[0]!.errorKind, 'stream_error')
  assert.equal(events[1]!.stage, 'planningTransportRetry')
  assert.ok(!JSON.stringify(events).includes('private'))
  calls = 0
  await assert.rejects(exercise({ model: { async generate() {
    calls++
    throw new ModelConnectionError('private')
  } } }))
  assert.equal(calls, 2)
})

test('retrieval failure cannot erase an identified commitment risk', async () => {
  const task = { ...plan('保证免费', 'parent_message'), commitmentRisk: true }
  const run = await exercise({ search() { throw new Error('offline') } }, '', task)
  assert.equal(run.result.kind, 'needs_verification')
  assert.ok(run.result.conclusion?.includes('暂不能向家长作出保证'))
  assert.deepEqual(run.result.referenceIds, [])
  assert.equal(run.calls.length, 1)
})
