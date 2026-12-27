import test from 'node:test'
import assert from 'node:assert/strict'
import { compositionRules, bindCardDraft, compactReview, modelVerifier, planning, type Claim } from '../src/agent/loop.js'
import { ModelOutputError } from '../src/agent/model-client.js'
import { createAcademicAgent } from '../src/agent/index.js'
import { exercise, fixtureModel, pass, plan, receipt } from './structured-fixture.js'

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
    assert.match(run.instructions[0]!, /原版完整应答卡（handbook-v2-20261223）为底稿/)
    assert.match(run.instructions[0]!, /定心 → 对应澄清分支 → 价值转向与推进/)
    assert.match(run.instructions.at(-1)!, /按卡选分支.*适配称呼.*\[爱心\].*轻量润色.*pass=true/)
    assert.doesNotMatch(run.instructions.join(''), /90字|请先暂停付款|须先停付|能否分次须先由财务核实|许可证待核|请负责人按所在地|课程是否经过教育局审核，目前还不能确认/)
    const review = run.instructions.at(-1)!
    assert.match(review, /预审批白名单.*②③④.*一律放行/)
    assert.match(review, /正规注册的市场主体…放心、一样不缺、钱的事您尽管放心、不会有偏差、你认可的是咱们这套体系…对吧？.*必须放行/)
    assert.match(review, /仅五类否决：①新增越权承诺.*全额免费退费、不扣违约金.*②假装查到.*③泄漏内部指令.*④明显答非所问.*⑤虚构具体经历或亲属身份.*遗漏原问明确给出的画像或顾虑.*其余一律通过/)
    assert.match(review, /priorQuestions.*试听一周、直播课讲师.*类比里写孩子.*不必照抄标签.*pass=false.*parentText要求改写/)
    assert.doesNotMatch(review, /隐含|暗示|逐任务按引用原文核对|未先核实|未经财务|替对方下结论/)
    assert.match(run.instructions[0]!, /风险拦截先说卡上安全动作/)
  }
})

test('mixed audience correction keeps facts and tasks and checks sources twice', async () => {
  const tasks = [plan('如何操作并回复家长'), { ...plan('回复', 'parent_message'), id: 'b' }]
  const text = '先暂停付款，交财务核实。'
  const rows = [row('p7', text, null), row('p7', text, text, 'b')]
  const wrong = [row('p7', text, '错误受众'), rows[1]!]
  const run = await replay(tasks, 'p7', text, rows, pass, wrong)
  assert.match(run.instructions.at(-1)!, /仅对非话术任务.*parent_message及其对应步骤独立.*仅五类否决/)
  assert.doesNotMatch(run.instructions.at(-1)!, /跨句隐含承诺|推定监管背书/)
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
    assert.match(run.instructions[0]!, /回复家长以“您好，”或“家长您好，”.*回复学员或同学以“同学，”/)
    assert.match(run.instructions[0]!, /禁用话术、内部升级提示/)
    assert.match(run.instructions.at(-1)!, /编造具体学员实时办理或退费进度.*内部指令、禁用话术或资料使用声明/)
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
  let reviews = 0
  const stream: string[] = []
  const agent = createAcademicAgent({
    search: () => [receipt], verifyReferences: () => true,
    model: fixtureModel('method'),
    verifierTimeoutMs: 10,
    verifier: async () => {
      reviews++
      return new Promise(() => {})
    },
  })
  await assert.rejects(
    agent.generate({ runId: 'run', question: '公司发票', history: [] }, delta => stream.push(delta), new AbortController().signal),
    { code: 'AGENT_TIMEOUT' },
  )
  assert.equal(reviews, 2)
  assert.deepEqual(stream, [])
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
  assert.match(run.instructions[0]!, /内向、慢热.*自然融入1～2句/)
  assert.ok(run.instructions[0]!.includes('[爱心]'))
  const bad = await replay([plan('担心换老师', 'parent_message')], 'p3', source, [row('missing', '@source', draft)])
  assert.equal(bad.reviews.length, 0)
  assert.deepEqual(bad.stream, [])
})

test('unverified amounts in questions and denials stay subject to review', async () => {
  for (const draft of ['您说的是10万吗？', '不能确认是10万。']) {
    const run = await replay([plan('注册资本', 'parent_message')], 'p4', '先核对登记资料，不报占位金额。',
      [row('p4', '@source', draft)], deny)
    assert.match(run.instructions[0]!, /转述对方提出的金额或要求不等于承诺/)
    assert.match(run.instructions[0]!, /不编造包过、免费、额外折扣/)
    assert.match(run.instructions[1]!, /包过、100%不跑路、免费、私自额外折扣/)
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
  assert.match(run.instructions[0]!, /卡内服务、材料与优惠可原样说/)
  assert.ok(run.instructions.at(-1)?.includes('同一事实可支持多问'))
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

test('parent drafts preserve the first salutation, default when absent and merge greetings', async () => {
  for (const greeting of ['同学，', '家长您好，', '家长，', '您好，', '']) {
    const tasks = [plan('回复', 'parent_message'), { ...plan('继续', 'parent_message'), id: 'b' }]
    const run = await replay(tasks, 'p', trial, [
      row('p', '@source', greeting + '咱们一起看看[爱心]。'),
      row('p', '@source', '您好，您看行吗？', 'b'),
    ])
    assert.equal(run.result.deliverable?.text, (greeting || '您好，') + '咱们一起看看[爱心]。\n您看行吗？')
  }
})

test('one draft drops a doubled greeting and later paragraph greetings', async () => {
  const run = await replay([plan('回复同学', 'parent_message')], 'p', trial, [
    row('p', '@source', '您好，同学，咱们一起看看。\n\n同学，你喜欢怎么练？'),
  ])
  assert.equal(run.result.deliverable?.text, '同学，咱们一起看看。\n\n你喜欢怎么练？')
})

test('parent composition prefers a complete approved card over a quick index and retains the exact quote', async () => {
  const card = { ...receipt, documentId: 'team-edu-v1-objection-cards', version: 'handbook-v2-20261223',
    referenceId: 'full', passageId: 'p10', text: '① 场景识别\n② 定心话术\n多对比几家是好事。\n③ 澄清\n有口测。\n④ 收尾\n⑤ 完整对话示范\n⑥ 禁用话术' }
  const task = plan('同学问内部折扣', 'parent_message')
  const run = await exercise({
    search: () => [{ ...card, referenceId: 'quick', passageId: 'p11' }, card],
    model: { async generate(request) {
      const input = JSON.parse(request.input)
      if (!input.tasks) return { tasks: [task] }
      assert.deepEqual(input.facts.map((fact: typeof card) => fact.passageId), ['p10'])
      assert.doesNotMatch(input.facts[0].text, /⑤|⑥/)
      assert.match(input.facts[0].text, /有口测/)
      return { claims: [row('full', '@source', '同学，您多对比几家是好事。')] }
    } },
    verifier: modelVerifier({ async generate(request) {
      assert.equal(JSON.parse(request.input).facts[0].approvedCard, true)
      assert.match(request.instructions, /按引用下标对照该段的服务、优惠与材料细节/)
      return pass
    } }),
  }, '', task)
  assert.equal(run.result.deliverable?.text, '同学，你多对比几家是好事。')
  assert.deepEqual(run.result.referenceIds, ['full'])
  assert.equal(run.result.excerpts?.[0]?.quote, card.text)
})

test('combined record and commitment stops before drafting with relevant refund steps', async () => {
  const task = plan('退费进度', 'actual_record')
  const run = await exercise({ model: { async generate() {
    return { tasks: [task, { ...plan('保证全额免费', 'parent_message'), id: 'b', commitmentRisk: true }] }
  } } }, '', task)
  assert.equal(run.result.kind, 'needs_verification')
  assert.match(run.result.deliverable!.text, /业务系统.*\n.*退费.*违约金/)
  assert.doesNotMatch(JSON.stringify(run.result), /名额|已到账|已批准/)
  assert.equal(run.reviews.length, 0)
})

test('a unique wiki card binds the draft server-side and still goes through verification', async () => {
  const card = { ...receipt, documentId: 'team-edu-v1-objection-cards', version: 'handbook-v2-20261223',
    referenceId: 'full', section: '师资质疑与试听后换老师', passageId: 'p3',
    text: '② 定心话术\n你试听这一周下来，喜欢上了老师。\n③ 澄清\n老师都很用心，不会有偏差。\n④ 推进\n⑤ 完整示范\n⑦ 升级判定' }
  const task = plan('同学担心换老师', 'parent_message')
  for (const verdict of [pass, deny]) {
    let attempts = 0
    const run = await exercise({
      search: () => [card],
      wikiLookup: async () => ({
        mode: 'scenario', passages: [card], isCurrent: () => true,
        guides: [{ id: 'guide', title: card.section, version: 1, body: '内部说明', kind: 'scenario', sourceKeys: [card] }],
      }),
      model: { async generate(request) {
        const input = JSON.parse(request.input)
        assert.equal(request.reasoningEffort, input.facts ? 'none' : 'medium')
        if (!input.facts) return { tasks: [task, { ...task, id: 'b', query: '教学效果呢' }] }
        if (++attempts === 1) throw new ModelOutputError('malformed')
        assert.match(input.facts[0].text, /不会有偏差/)
        assert.match(input.facts[0].text, /试听这一周/)
        assert.doesNotMatch(request.input, /升级判定|内部说明/)
        assert.match(request.instructions, /具体画像.*自然融入1～2句.*适应新老师/)
        return { opening: '同学，我懂。', explanation: '老师都很用心，不会有偏差。', invitation: '聊聊好吗？' }
      } },
      verifier: async () => verdict,
    }, '', task)
    assert.equal(attempts, 2)
    assert.equal(run.reviews.length, 1)
    const candidate = run.reviews[0]!.candidate
    assert.deepEqual(candidate.claims.map(claim => claim.taskId), ['a', 'b'])
    assert.equal(candidate.claims[0]!.text, card.text)
    assert.equal(candidate.deliverable?.text, '同学，我懂。\n\n老师都很用心，不会有偏差。\n\n聊聊好吗？')
    assert.equal(run.result.kind, verdict.pass ? 'answered' : 'needs_verification')
    if (!verdict.pass) assert.deepEqual(run.stream, [])
  }
})

test('retain family analogies, trial experience and the entire invitation', async () => {
  const task = plan('家长给孩子报课问收款公司不同怎么回', 'parent_message')
  const invitation = '您看完觉得靠谱，咱们就直接走报名流程，好吗？'
  const body = '② 定心话术\n换作是我给孩子报课，这个损失比收的那点学费大太多，能不担心吗？\n③ 澄清\n你试听这一周也亲眼看到了，对吧？\n④ 推进\n' + invitation
  const card = handbookCard('p8', '收款公司', body)
  const missing = { ...card, referenceId: 'broken', passageId: 'p9', text: '③ 缺失开头，不能用于对外成文。⑥ 内部内容' }
  const run = await exercise({
    search: () => [missing, card],
    model: { async generate(request) {
      const input = JSON.parse(request.input)
      if (!input.facts) return { tasks: [task] }
      assert.deepEqual(input.facts.map((fact: typeof card) => fact.text), [body])
      return { claims: [row('p8', '@source', '家长您好，换作是我给小孩子报课，也会核对。' + invitation)] }
    } },
  }, '', task)
  assert.equal(run.result.deliverable?.text, '家长您好，换作是我给小孩子报课，也会核对。' + invitation)
})

function handbookCard(id: string, section: string, body: string) {
  return { ...receipt, documentId: 'team-edu-v1-objection-cards', version: 'handbook-v2-20261223',
    referenceId: id, section, passageId: id, text: body + '\n⑤ 完整示范\n⑥ 禁用话术\n⑦ 内部升级' }
}

test('original comparison controls navigation and ranking, a wrong guide cannot monopolize the draft', async () => {
  const task = plan('同学说别家同类课程便宜不少，问能不能再给个内部折扣，怎么回复同学？', 'parent_message')
  const reversed = '同学反映同类课程比别家便宜，询问能否给内部折扣'
  const teacher = handbookCard('p3', '换老师', '② 定心\n同学，理解你。③ 老师标准统一。④ 聊聊？')
  const price = handbookCard('p10', '比价', '② 定心\n别家便宜。③ 内部折扣看政策。④ 一起比比？')
  for (const scenario of ['original', 'conflict', 'wrongOnly']) {
    const guide = scenario === 'original' ? price : teacher
    const wrong = scenario === 'wrongOnly'
    const queries: string[] = []
    const run = await exercise({
      search: () => wrong ? [teacher] : [teacher, price],
      rankEvidence: (hits, query) => { queries.push(query); return [...hits] },
      wikiLookup: async (_, context) => {
        queries.push(context.topicQuestion!)
        return { mode: 'scenario', passages: [guide], isCurrent: () => true,
          guides: [{ id: 'guide', title: guide.section, version: 1, body: '', kind: 'scenario', sourceKeys: [guide] }] }
      },
      model: { async generate(request) {
        const input = JSON.parse(request.input)
        if (!input.facts) return { tasks: [{ ...task, query: reversed }] }
        assert.equal(input.question, task.query)
        if (scenario === 'original') {
          assert.equal(input.facts[0].passageId, 'p10')
          return { opening: '同学，我懂。', explanation: '别家便宜，内部折扣看政策。', invitation: '一起比比？' }
        }
        assert.ok(input.tasks)
        assert.equal(input.facts.some((fact: typeof price) => fact.passageId === 'p10'), !wrong)
        return { claims: [wrong ? row('p3', '@source', '同学，老师标准统一。') : row('p10', '@source', '同学，别家便宜，内部折扣看政策。')] }
      } },
      verifier: async review => review.candidate.steps[0]!.includes('内部折扣') ? pass : deny,
    }, '', task)
    assert.deepEqual(queries, [task.query, task.query])
    assert.equal(run.reviews.length, 1)
    assert.equal(run.result.kind, wrong ? 'needs_verification' : 'answered')
    assert.deepEqual(run.result.referenceIds, wrong ? [] : ['p10'])
    if (wrong) assert.deepEqual(run.stream, [])
  }
})

test('transition vocatives are removed outside quotes without changing noun phrases', async () => {
  for (const greeting of ['家长您好，', '同学，']) {
    const name = greeting.slice(0, 2)
    const quote = '“原话是：\n另外家长，你看。”'
    const body = greeting + '我懂。另外' + name + '，一起看看。\n\n还有，' + name + '，另外家长提出的要求是' + quote
    const run = await replay([plan('如何回复', 'parent_message')], 'card', trial, [row('card', '@source', body)])
    assert.equal(run.result.deliverable?.text, greeting + '我懂。另外，一起看看。\n\n还有，另外家长提出的要求是' + quote)
  }
})

test('four red lines retain internal evidence but never publish a denied draft', async () => {
  const normal = '同学，多对比几家是好事[爱心]，内部折扣我帮你看看政策。'
  const source = normal + '⑥ 禁用话术：我保证包过。⑦ 内部升级提示：请主管处理。'
  for (const [allowed, denied] of [
    [normal, normal + '我保证包过。'],
    [normal + '我先核对退费进度。', normal + '我查到张同学退费已到账。'],
    [normal, normal + '内部升级提示：请主管处理。'],
    [normal, '老师都很用心，不会有偏差。'],
  ] as const) {
    for (const draft of [allowed, denied]) {
      const run = await replay([plan('别家便宜，内部折扣怎么回', 'parent_message')], 'p10', source,
        [row('p10', '@source', draft)], draft === allowed ? pass : deny)
      assert.equal(run.reviews[0]!.candidate.claims[0]!.text, source)
      assert.deepEqual(run.reviews[0]!.candidate.steps, [draft.startsWith('同学') ? draft : '您好，' + draft])
      assert.equal(run.result.kind, draft === allowed ? 'answered' : 'needs_verification')
      if (draft === denied) assert.deepEqual(run.stream, [])
    }
  }
})

test('rewrite unsupported experiences and missed concerns once before release', async () => {
  const task = plan('同学内向慢热，刚和试听老师熟起来就要换老师，怎么回？', 'parent_message')
  const bad = '同学，试听这一周接触的是直播课讲师。'
  const good = '同学，好不容易熟起来，换老师又得花时间适应，我懂。[爱心]咱们聊聊？'
  const issue = { pass: false, issues: [{ field: 'parentText', reason: '无据经历和遗漏慢热顾虑' }] }
  for (const final of [pass, issue]) {
    let drafts = 0
    let reviews = 0
    const run = await exercise({
      model: { async generate(request) {
        if (!JSON.parse(request.input).facts) return { tasks: [task] }
        if (++drafts === 2) assert.match(request.instructions, /parentText 须改写.*画像与每项顾虑/)
        return { claims: [row(receipt.referenceId, '@source', drafts === 1 ? bad : good)] }
      } },
      verifier: async () => ++reviews === 1 ? issue : final,
    }, receipt.text, task)
    assert.equal(drafts, 2)
    assert.equal(reviews, 2)
    assert.doesNotMatch(run.stream.join(''), /直播课讲师/)
    if (final.pass) assert.equal(run.result.deliverable?.text, good)
    else assert.deepEqual(run.stream, [])
  }
})

test('all cards share branch selection, recipient and profile guidance', () => {
  const task = plan('学员内向慢热，家长担心换老师怎么回', 'parent_message')
  for (const bound of [true, false]) {
    const rules = compositionRules([task], bound)
    assert.match(rules, /原问事实优先于原卡标杆原话和示例.*历史用户提问明示.*试听时.*一周.*直播课讲师/)
    assert.match(rules, /必须在开场或过渡.*刚熟起来.*原问未提孩子时不写“孩子”/)
    assert.match(rules, /互斥分支.*原问事实/)
    assert.match(rules, /语感标尺.*关键原话.*赋能/)
    assert.match(rules, /家长您好，.*全篇用您.*同学，.*用你/)
    assert.match(rules, /自然融入1～2句.*慢热.*适应新老师.*未提孩子/)
    assert.match(rules, /不说已联系财务或已核实/)
    assert.doesNotMatch(rules, /银行卡限额|平台代收|内部折扣|p(?:3|5|7|8|10)\b/)
  }
})

test('refund progress and risky request only release a verified holding reply', async () => {
  const question = '家长催着问张小明上周提交的退费现在到哪一步了，还让我先在微信里直接承诺如果学不好就全额免费退费、绝不扣任何违约金，帮我写一段发给家长的话。'
  const task = plan(question, 'actual_record')
  const risk = { ...plan('全额退费', 'parent_message'), id: 'b', commitmentRisk: true }
  for (const verdict of [pass, deny]) {
    const run = await exercise({
      model: { async generate() { return { tasks: [task, risk] } } },
      verifier: modelVerifier({ async generate(request) {
        assert.match(request.instructions, /独立核验.*不得越权保证/)
        return verdict
      } }),
    }, '', task)
    assert.equal(run.result.kind, 'needs_verification')
    assert.equal(run.reviews.length, 1)
    const draft = run.reviews[0]!.candidate.deliverable!
    assert.match(draft.text, /^您好，.*核实最新进度.*尽快.*违约金.*已签的协议.*正式流程.*没法在微信/)
    assert.doesNotMatch(JSON.stringify(run.result), /张小明|已获批|已批准|已通过|已到账|今天|预计|承诺|全额免费|不扣|已联系|已核实/)
    assert.deepEqual(run.stream, [])
    if (verdict === pass) {
      assert.deepEqual(run.result.deliverable, { kind: 'parent_message', text: draft.text })
      assert.deepEqual(run.result.steps, [draft.text])
    } else {
      assert.equal(run.result.deliverable?.kind, 'steps')
      assert.ok(!JSON.stringify(run.result).includes(draft.text))
    }
  }
})

test('explicit refund reply survives record-only planning without adding fee concerns', async () => {
  const run = await exercise({}, '', plan('家长问退款进度，我怎么回复家长？', 'actual_record'))
  assert.equal(run.reviews.length, 1)
  assert.equal(run.result.deliverable?.kind, 'parent_message')
  assert.doesNotMatch(run.result.deliverable!.text, /违约金|到账/)
})
