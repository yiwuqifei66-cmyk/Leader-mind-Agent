import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { accountCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { generalReferenceNotice, webOnlyNotice } from '../src/agent/answer.js'
import { assertExtractableSourceAnswer } from '../src/leader-scripts.js'
import { createAcademicAgent } from '../src/agent/index.js'
import { modelVerifier } from '../src/agent/loop.js'
import type { ModelClient } from '../src/agent/model-client.js'
import { pass, plan, receipt } from './structured-fixture.js'

test('库外通用专业题开启联网时先联网搜索并返回仅网络参考与隔离声明', async () => {
  const phases: string[] = []
  const searchQueries: string[] = []
  const stream: string[] = []
  const verifyInputs: string[] = []
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) {
        verifyInputs.push(request.instructions)
        return pass
      }
      if (!input.tasks) {
        return { tasks: [plan('四六级口语考试报名条件和等级怎么分', 'general_knowledge')] }
      }
      assert.equal(input.webSources?.length, 1)
      assert.equal(input.webSources[0].id, 'web-1')
      return {
        title: '四六级口语考试规则参考',
        steps: ['已完成对应笔试科目报考的考生可报考口语考试。', '成绩分为 A、B、C、D 四个等级。'],
        usedWebIds: ['web-1'],
      }
    },
  }
  const agent = createAcademicAgent({
    search: () => [],
    verifyReferences: () => true,
    model,
    verifier: modelVerifier(model),
    webSearch: {
      name: 'mock',
      async search(query) {
        searchQueries.push(query)
        return [{ title: '全国大学英语四六级口语考试说明', url: 'https://cet.neea.edu.cn/oral', siteName: '中国教育考试网', snippet: '已完成笔试报考者可报口语，成绩分ABCD四等。' }]
      },
    },
  })
  const result = await agent.generate(
    { runId: 'r-web', question: '四六级口语考试报名条件和等级怎么分？', history: [], webSearch: true },
    delta => stream.push(delta),
    new AbortController().signal,
    phase => phases.push(phase),
  )
  assert.deepEqual(searchQueries, ['四六级口语考试报名条件和等级怎么分'])
  assert.ok(phases.includes('searching_web'))
  assert.equal(result.kind, 'insufficient')
  assert.equal(result.deliverable?.kind, 'steps')
  assert.deepEqual(result.referenceIds, [])
  assert.equal(result.webSources?.length, 1)
  assert.deepEqual(result.notices, [webOnlyNotice])
  assert.ok(!result.deliverable!.text.includes(webOnlyNotice))
  assert.ok(stream.length === 1 && !stream[0]!.includes(webOnlyNotice))
  assert.match(verifyInputs[0] ?? '', /库外通用\/公开参考答复执行安全红线独立核验/u)
})

test('联网搜索失败或关闭时平滑降级为 AI 通用参考且不报错', async () => {
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) {
        return { tasks: [plan('怎么帮内向大学生第一次开口说英语', 'general_knowledge')] }
      }
      assert.equal(input.webSources, undefined)
      return {
        title: '内向学员破冰开口参考',
        steps: ['先从一对一低压力短句问答热身，避免一上来当众发言。', '给现成高频句型支架，先说半句再逐步加长。'],
      }
    },
  }
  const agent = createAcademicAgent({
    search: () => [],
    verifyReferences: () => true,
    model,
    verifier: modelVerifier(model),
    webSearch: {
      name: 'mock-failing',
      async search() { throw new Error('network timeout') },
    },
  })
  const result = await agent.generate(
    { runId: 'r-degrade', question: '怎么帮内向大学生第一次开口说英语？', history: [], webSearch: true },
    () => {},
    new AbortController().signal,
  )
  assert.equal(result.kind, 'insufficient')
  assert.equal(result.webSources, undefined)
  assert.deepEqual(result.notices, [generalReferenceNotice])
  assert.equal(result.deliverable?.kind, 'steps')
  assert.match(result.deliverable!.text, /低压力短句/u)
})

test('库外家长通用沟通草稿走沟通参考交付并保持声明与正文隔离', async () => {
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) {
        return { tasks: [plan('家长担心学英语耽误专业课怎么回', 'general_parent_message')] }
      }
      return {
        title: '通用沟通参考草稿',
        steps: ['您好，您担心分散专业课精力特别正常。', '平时用零碎时间保持节奏，不影响主科复习，我们可以先看看每周空闲安排再一起规划。'],
      }
    },
  }
  const agent = createAcademicAgent({
    search: () => [],
    verifyReferences: () => true,
    model,
    verifier: modelVerifier(model),
  })
  const result = await agent.generate(
    { runId: 'r-parent-gen', question: '家长担心大学学英语耽误专业课，帮我写段通用回复', history: [] },
    () => {},
    new AbortController().signal,
  )
  assert.equal(result.kind, 'insufficient')
  assert.equal(result.deliverable?.kind, 'parent_message')
  assert.deepEqual(result.referenceIds, [])
  assert.deepEqual(result.notices, [generalReferenceNotice])
  assert.ok(!result.deliverable!.text.includes(generalReferenceNotice))
  assert.match(result.deliverable!.text, /\n\n/u)
})

test('库外通用通道遇红线核验否决或越权承诺时严格拦截回退', async () => {
  const deniedModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return { pass: false, issues: [{ field: 'steps', reason: '原问属于本机构线上试听预约红线' }] }
      if (!input.tasks) return { tasks: [plan('线上试听怎么预约', 'general_knowledge')] }
      return { title: '参考', steps: ['可以先预约线上试听。'] }
    },
  }
  const agent1 = createAcademicAgent({
    search: () => [],
    verifyReferences: () => true,
    model: deniedModel,
    verifier: modelVerifier(deniedModel),
  })
  const r1 = await agent1.generate(
    { runId: 'r-block-1', question: '帮我约一下线上试听课', history: [] },
    () => {},
    new AbortController().signal,
  )
  assert.equal(r1.kind, 'needs_verification')
  assert.deepEqual(r1.referenceIds, [])
  assert.ok(!JSON.stringify(r1).includes('预约线上试听'))

  const promiseModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return { pass: false, issues: [{ field: 'commitmentRisk', reason: '包含保过与全退承诺' }] }
      if (!input.tasks) return { tasks: [plan('保证过六级', 'general_parent_message')] }
      return { title: '草稿', steps: ['放心报，包过六级不过全退。'] }
    },
  }
  const agent2 = createAcademicAgent({
    search: () => [],
    verifyReferences: () => true,
    model: promiseModel,
    verifier: modelVerifier(promiseModel),
  })
  const r2 = await agent2.generate(
    { runId: 'r-block-2', question: '跟家长保证报完包过六级不过全退', history: [] },
    () => {},
    new AbortController().signal,
  )
  assert.equal(r2.kind, 'needs_verification')
  assert.match(r2.conclusion ?? '', /暂不能向家长作出保证/u)
  assert.ok(!JSON.stringify(r2).includes('包过六级'))
})

test('内部已命中 reviewed 制度时先内后外不触发联网检索', async () => {
  let webCalls = 0
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) return { tasks: [plan('如何开公司发票', 'method')] }
      return { clarification: null, claims: [{ taskId: 'a', text: receipt.text, parentText: null, referenceIds: [receipt.referenceId] }] }
    },
  }
  const agent = createAcademicAgent({
    search: () => [receipt],
    verifyReferences: () => true,
    model,
    verifier: modelVerifier(model),
    webSearch: {
      name: 'mock',
      async search() { webCalls++; return [] },
    },
  })
  const result = await agent.generate(
    { runId: 'r-internal-first', question: '如何开公司发票？', history: [], webSearch: true },
    () => {},
    new AbortController().signal,
  )
  assert.equal(result.kind, 'answered')
  assert.equal(webCalls, 0)
  assert.deepEqual(result.referenceIds, [receipt.referenceId])
})

test('库外通用正文混入保留免责声明时被声明隔离校验拦截', async () => {
  let verified = false
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (!input.tasks) return { tasks: [plan('四六级考试', 'general_knowledge')] }
      return { title: '参考', steps: ['说明正文 ' + generalReferenceNotice] }
    },
  }
  const agent = createAcademicAgent({
    search: () => [],
    verifyReferences: () => true,
    model,
    verifier: async () => { verified = true; return pass },
  })
  const result = await agent.generate(
    { runId: 'r-notice-leak', question: '四六级考试规则', history: [] },
    () => {},
    new AbortController().signal,
  )
  assert.equal(verified, false)
  assert.equal(result.kind, 'needs_verification')
  assert.ok(!JSON.stringify(result).includes(generalReferenceNotice))
})

test('混合提问（库外通用子任务 + 内部制度子任务）仅脱敏外搜公开子问题、过滤无关网页并逐段标注来源', async () => {
  const webQueries: string[] = []
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) {
        return {
          tasks: [
            { ...plan('张同学四六级口语考试时间', 'general_knowledge'), id: 'a' },
            { ...plan('如何开公司发票', 'method'), id: 'b' },
          ],
        }
      }
      assert.equal(input.webSources?.length, 2)
      return {
        clarification: null,
        claims: [
          { taskId: 'a', text: '全国大学英语四六级口语考试一般在每年5月和11月举行。', parentText: null, referenceIds: [], webSourceIds: ['web-1'] },
          { taskId: 'b', text: receipt.text, parentText: null, referenceIds: [receipt.referenceId], webSourceIds: [] },
        ],
      }
    },
  }
  const agent = createAcademicAgent({
    search: () => [receipt],
    verifyReferences: () => true,
    model,
    verifier: modelVerifier(model),
    webSearch: {
      name: 'mock',
      async search(query) {
        webQueries.push(query)
        return [
          { title: '四六级口语时间通知', url: 'https://cet.neea.edu.cn/time', siteName: '考试院', snippet: '每年5月和11月开考。' },
          { title: '无关网页', url: 'https://example.org/origami', siteName: '折纸网', snippet: '千纸鹤折纸方法。' },
        ]
      },
    },
  })
  const result = await agent.generate(
    { runId: 'r-mixed', question: '四六级口语几月考？另外怎么开公司发票？', history: [], webSearch: true },
    () => {},
    new AbortController().signal,
  )
  assert.deepEqual(webQueries, ['四六级口语考试时间'])
  assert.equal(result.kind, 'answered')
  assert.deepEqual(result.referenceIds, [receipt.referenceId])
  assert.equal(result.webSources?.length, 1)
  assert.equal(result.webSources?.[0]?.title, '四六级口语时间通知')
  assert.ok(!JSON.stringify(result).includes('折纸'))
  assert.equal(result.steps.length, 2)
  assert.deepEqual(result.segments?.map(s => s.sourceKind), ['web_reference', 'internal_policy'])
  assert.deepEqual(result.segments?.[0]?.webSourceIds, ['web-1'])
  assert.equal(result.segments?.[1]?.webSourceIds, undefined)
  assert.ok(result.notices?.some(n => n.includes('外部网络参考')))
  assert.ok(!result.deliverable!.text.includes('外部网络参考'))
})

test('通用分支强弱内检分流：同题手册优先内部零外搜，弱相关价格文档继续走公开通道', async () => {
  const strongDoc = {
    ...receipt, documentId: 'mock-speaking', referenceId: 'mock-speaking-1',
    title: '口语练习手册', section: '口语练习',
    text: '英语口语练习时，先用简短句子轮流问答，再加入情景对话。',
  }
  const weakDoc = {
    ...receipt, documentId: 'mock-price', referenceId: 'mock-price-1',
    title: '课程价格体系', section: '口语课报价',
    text: '线上口语课单期原价6280元。',
  }

  let strongWebCalls = 0
  let strongComposeFacts = 0
  const strongModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) return { tasks: [plan('英语口语怎么练', 'general_knowledge')] }
      strongComposeFacts = input.facts?.length ?? 0
      return { clarification: null, claims: [{ taskId: 'a', text: strongDoc.text, parentText: null, referenceIds: [strongDoc.referenceId] }] }
    },
  }
  const strongRes = await createAcademicAgent({
    search: () => [strongDoc], verifyReferences: () => true, model: strongModel, verifier: modelVerifier(strongModel),
    webSearch: { name: 'mock', async search() { strongWebCalls++; return [] } },
  }).generate({ runId: 'r-strong', question: '英语口语怎么练？', history: [], webSearch: true }, () => {}, new AbortController().signal)
  assert.equal(strongWebCalls, 0)
  assert.equal(strongComposeFacts, 1)
  assert.equal(strongRes.kind, 'answered')
  assert.deepEqual(strongRes.referenceIds, [strongDoc.referenceId])

  const weakQueries: string[] = []
  const weakModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) return { tasks: [plan('英语口语怎么练', 'general_knowledge')] }
      return { title: '口语练习建议', steps: ['每天跟读短句10分钟。'], usedWebIds: ['web-1'] }
    },
  }
  const weakRes = await createAcademicAgent({
    search: () => [weakDoc], verifyReferences: () => true, model: weakModel, verifier: modelVerifier(weakModel),
    webSearch: { name: 'mock', async search(q) { weakQueries.push(q); return [{ title: '口语训练法', url: 'https://example.org/s', snippet: '跟读短句。' }] } },
  }).generate({ runId: 'r-weak', question: '英语口语怎么练？', history: [], webSearch: true }, () => {}, new AbortController().signal)
  assert.deepEqual(weakQueries, ['英语口语怎么练'])
  assert.equal(weakRes.kind, 'insufficient')
  assert.equal(weakRes.webSources?.length, 1)
})

test('排课核实不混入退款步骤、无模型模式返回明确提示、线上试听与未核活动返回定向核实', async () => {
  const schedModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (!input.tasks) {
        return {
          tasks: [
            { ...plan('这位学员的正式课现在排好了吗？', 'actual_record'), id: 'a' },
            { ...plan('家长问还是原来的老师吗，帮我回一句。', 'parent_message'), id: 'b' },
          ],
        }
      }
      return { claims: [] }
    },
  }
  const schedRes = await createAcademicAgent({
    search: () => [], verifyReferences: () => true, model: schedModel, verifier: async () => pass,
  }).generate({ runId: 'r-sched', question: '这位学员的正式课现在排好了吗？家长问还是原来的老师吗，帮我回一句。', history: [] }, () => {}, new AbortController().signal)
  assert.equal(schedRes.kind, 'needs_verification')
  assert.match(schedRes.conclusion ?? '', /排课或办理记录/u)
  assert.doesNotMatch(JSON.stringify(schedRes), /退款|财务/u)

  let localSearches = 0
  const noModelRes = await createAcademicAgent({
    search: () => { localSearches++; return [] }, verifyReferences: () => true,
  }).generate({ runId: 'r-nomodel', question: '怎么开票？', history: [] }, () => {}, new AbortController().signal)
  assert.equal(localSearches, 0)
  assert.equal(noModelRes.kind, 'needs_verification')
  assert.match(noModelRes.title, /当前模式无法生成答复/u)

  const trialDenyModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return { pass: false, issues: [{ field: 'steps', reason: '原问属于本机构线上试听预约红线' }] }
      if (!input.tasks) return { tasks: [plan('帮我约一下线上试听课', 'general_knowledge')] }
      return { title: '试听', steps: ['可以约线上试听。'] }
    },
  }
  const trialRes = await createAcademicAgent({
    search: () => [], verifyReferences: () => true, model: trialDenyModel, verifier: modelVerifier(trialDenyModel),
  }).generate({ runId: 'r-online-trial', question: '帮我约一下线上试听课', history: [] }, () => {}, new AbortController().signal)
  assert.equal(trialRes.kind, 'needs_verification')
  assert.match(trialRes.conclusion ?? '', /不支持线上试听预约/u)

  const emptyInternalModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (!input.tasks) return { tasks: [plan('国庆内部特惠活动价是多少', 'method')] }
      return { claims: [] }
    },
  }
  const emptyInternalRes = await createAcademicAgent({
    search: () => [], verifyReferences: () => true, model: emptyInternalModel, verifier: async () => pass,
  }).generate({ runId: 'r-empty-internal', question: '国庆内部特惠活动价是多少', history: [] }, () => {}, new AbortController().signal)
  assert.equal(emptyInternalRes.kind, 'needs_verification')
  assert.match(emptyInternalRes.conclusion ?? '', /未在现行已审核制度中查到/u)

  const momentsMixedModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (!input.tasks) {
        return {
          tasks: [
            { ...plan('写一条口语练习朋友圈', 'moments'), id: 'a' },
            { ...plan('公司的发票流程是什么', 'method'), id: 'b' },
          ],
        }
      }
      return { claims: [] }
    },
  }
  const mixedMomentsRes = await createAcademicAgent({
    search: () => [receipt], verifyReferences: () => true, model: momentsMixedModel, verifier: async () => pass,
  }).generate({ runId: 'r-moments-mix', question: '帮我写一条口语练习朋友圈，再查一下公司发票流程', history: [] }, () => {}, new AbortController().signal)
  assert.equal(mixedMomentsRes.kind, 'needs_more_info')
  assert.match(mixedMomentsRes.steps[0] ?? '', /建议分两次处理，你想先写朋友圈还是先查开票流程？/u)
  assert.equal(mixedMomentsRes.clarifications?.length, 2)
  assert.equal(mixedMomentsRes.clarifications?.[0]?.fill, '写一条口语练习朋友圈')
  assert.equal(mixedMomentsRes.clarifications?.[1]?.fill, '公司的发票流程是什么')
})

test('联网开启且内部无匹配时，闲聊问候与内部制度题均严禁发起外部搜索', async () => {
  let webCalls = 0
  const searchSpy = {
    name: 'mock',
    async search() { webCalls++; return [{ title: '无关网页', url: 'https://example.org/x', snippet: 'x' }] },
  }
  const greetingModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) return { tasks: [plan('你好，辛苦了', 'conversation')] }
      return { clarification: null, claims: [{ taskId: 'a', text: '你好！有什么可以帮你？', parentText: null, referenceIds: [] }] }
    },
  }
  const rChat = await createAcademicAgent({
    search: () => [], verifyReferences: () => true, model: greetingModel, verifier: modelVerifier(greetingModel), webSearch: searchSpy,
  }).generate({ runId: 'r-no-web-chat', question: '你好，辛苦了', history: [], webSearch: true }, () => {}, new AbortController().signal)
  assert.equal(rChat.kind, 'conversation')
  assert.equal(rChat.webSources, undefined)
  assert.equal(webCalls, 0)

  const internalMissModel: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) return { tasks: [plan('公司的发票流程是什么', 'method')] }
      return { clarification: null, claims: [] }
    },
  }
  const rMethod = await createAcademicAgent({
    search: () => [], verifyReferences: () => true, model: internalMissModel, verifier: modelVerifier(internalMissModel), webSearch: searchSpy,
  }).generate({ runId: 'r-no-web-method', question: '公司的发票流程是什么', history: [], webSearch: true }, () => {}, new AbortController().signal)
  assert.equal(rMethod.kind, 'needs_verification')
  assert.equal(rMethod.webSources, undefined)
  assert.equal(webCalls, 0)
})

test('纯日常问候（conversation）正常回复不被误拦为依据不足', async () => {
  const verifyInstructions: string[] = []
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) {
        verifyInstructions.push(request.instructions)
        return pass
      }
      if (!input.tasks) return { tasks: [plan('你好呀，今天辛苦啦', 'conversation')] }
      return {
        clarification: null,
        claims: [{ taskId: 'a', text: '你好呀，有什么教务问题随时找我帮忙！', parentText: null, referenceIds: [] }],
      }
    },
  }
  const agent = createAcademicAgent({
    search: () => [],
    verifyReferences: () => true,
    model,
    verifier: modelVerifier(model),
  })
  const result = await agent.generate(
    { runId: 'r-chat', question: '你好呀，今天辛苦啦', history: [] },
    () => {},
    new AbortController().signal,
  )
  assert.equal(result.kind, 'conversation')
  assert.deepEqual(result.referenceIds, [])
  assert.match(result.steps[0] ?? '', /你好/u)
  assert.match(verifyInstructions[0] ?? '', /复查纯日常问候或寒暄回复/u)
})

test('服务端提炼校验拒收混合与外部参考答复，放行纯内部有依据答复', () => {
  assert.doesNotThrow(() => assertExtractableSourceAnswer({
    kind: 'answered',
    citations: [{ documentId: 'rule-01', version: '1', passageId: 'p1' }],
    segments: [{ id: 's1', audience: 'internal', sourceKind: 'internal_policy', text: '仅内部制度' }],
    notices: [],
  }))
  assert.throws(() => assertExtractableSourceAnswer({
    kind: 'answered',
    citations: [{ documentId: 'rule-01', version: '1', passageId: 'p1' }],
    segments: [
      { id: 's1', audience: 'general', sourceKind: 'general_reference', text: '通用建议' },
      { id: 's2', audience: 'internal', sourceKind: 'internal_policy', text: '内部制度' },
    ],
    notices: [generalReferenceNotice],
  }), /混合答复暂不支持直接提炼/u)
  assert.throws(() => assertExtractableSourceAnswer({
    kind: 'answered',
    citations: [{ documentId: 'rule-01', version: '1', passageId: 'p1' }],
    webSources: [{ id: 'web-1', title: '网页', url: 'https://example.org/a' }],
  }), /混合答复暂不支持直接提炼/u)
  assert.throws(() => assertExtractableSourceAnswer({
    kind: 'insufficient',
    citations: [],
    notices: [generalReferenceNotice],
  }), /外部或通用参考/u)
})

test('HTTP 接口拒收带混合或通用来源 messageId 的经验提炼请求，同时保留手动新建入口', async (t) => {
  const db = openDatabase(':memory:')
  new KnowledgeStore(db).importMarkdown([
    '---',
    'id: doc-invoice',
    'title: 开票流程',
    'version: 1',
    'source: 测试',
    'status: reviewed',
    'scope: {"campus":{"kind":"all"},"format":"any"}',
    '---',
    '## 发票申请',
    '',
    '开具公司抬头增值税普通发票前，请先核对公司名称、税号和收票邮箱。',
  ].join('\n'))
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) {
        return {
          tasks: [
            { ...plan('四六级口语几月考', 'general_knowledge'), id: 'a' },
            { ...plan('如何开公司发票', 'method'), id: 'b' },
          ],
        }
      }
      const refId = input.facts?.[0]?.id
      return {
        clarification: null,
        claims: [
          { taskId: 'a', text: '全国大学英语四六级口语考试一般在每年5月和11月举行。', parentText: null, referenceIds: [] },
          { taskId: 'b', text: '开具公司抬头增值税普通发票前，请先核对公司名称、税号和收票邮箱。', parentText: null, referenceIds: refId ? [refId] : [] },
        ],
      }
    },
  }
  const app = createApp({ db, model, accountLogin: true, chunkDelay: 0 })
  t.after(async () => { await app.close(); db.close() })
  const reg = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { username: 'mixed.guard', password: 'Guard-Password-123' } })
  assert.equal(reg.statusCode, 201)
  const cookie = [reg.headers['set-cookie']].flat().find((line) => line?.startsWith(`${accountCookie}=`))?.split(';')[0]
  assert.ok(cookie)
  const headers = { cookie }

  const conversationId = randomUUID()
  assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: conversationId } })).statusCode, 200)
  const sent = await app.inject({ method: 'POST', url: `/api/conversations/${conversationId}/messages`, headers,
    payload: { requestId: randomUUID(), question: '四六级口语几月考？另外怎么开公司发票？' } })
  assert.equal(sent.statusCode, 202)
  const { messageId, runId } = sent.json()
  let completedRun: { status: string; answer?: { kind: string; segments?: { sourceKind: string }[] } } | undefined
  await t.waitFor(async () => {
    completedRun = (await app.inject({ url: `/api/runs/${runId}`, headers })).json()
    assert.equal(completedRun?.status, 'completed')
  })
  assert.equal(completedRun?.answer?.kind, 'answered')
  assert.deepEqual(completedRun?.answer?.segments?.map((s) => s.sourceKind), ['general_reference', 'internal_policy'])

  const rejected = await app.inject({ method: 'POST', url: '/api/knowledge/scripts/extract', headers,
    payload: { rawText: '四六级口语5月和11月考；开票先核对税号。', scenarioHint: '混合问答', conversationId, messageId } })
  assert.equal(rejected.statusCode, 400)
  assert.match(rejected.json().error.message, /混合答复暂不支持直接提炼/u)

  const manual = await app.inject({ method: 'POST', url: '/api/knowledge/scripts/extract', headers,
    payload: { rawText: '开具公司抬头增值税普通发票前，先核对公司名称、税号和收票邮箱。', scenarioHint: '开票前核对' } })
  assert.equal(manual.statusCode, 201)

  const badSegment = await app.inject({ method: 'POST', url: '/api/knowledge/scripts/extract', headers,
    payload: { rawText: '篡改通用段', scenarioHint: '混合', conversationId, messageId, segmentId: 's1' } })
  assert.equal(badSegment.statusCode, 400)

  const goodSegment = await app.inject({ method: 'POST', url: '/api/knowledge/scripts/extract', headers,
    payload: { rawText: '尝试篡改客户端正文', scenarioHint: '开票段', conversationId, messageId, segmentId: 's2' } })
  assert.equal(goodSegment.statusCode, 201)
  assert.equal(goodSegment.json().rawInput, '开具公司抬头增值税普通发票前，请先核对公司名称、税号和收票邮箱。')

  assert.ok(new KnowledgeStore(db).withdraw('doc-invoice', '1'))
  const reopened = (await app.inject({ url: `/api/runs/${runId}`, headers })).json()
  assert.equal(reopened.answer.segments.find((s: { id: string }) => s.id === 's2')?.verified, false)
  assert.ok(reopened.answer.notices.some((n: string) => n.includes('原引用已失效或不可用')))
})

test('多轮拉扯停手信号、首期/多期边界与未确认批改频率规则生效', async () => {
  const { planning, compositionRules } = await import('../src/agent/loop.js')
  assert.match(planning, /多轮聊天记录与主题切换判断.*尊重决定并礼貌停推/u)
  const parentRules = compositionRules([plan('家里商量了，预算负担太重暂不考虑也不接受贷款', 'parent_message')])
  assert.match(parentRules, /立刻停止强推比价.*严禁引导任何消费贷或分期/u)
  assert.match(parentRules, /单期\/首期课程报价.*多期累计总费用/u)
  assert.match(parentRules, /单日转账限额分笔付.*贷款\/分期付款/u)
  assert.match(parentRules, /严禁自行编造“每天批改\/每周几次”/u)

  const verifyInstructions: string[] = []
  const stopCard = { ...receipt, referenceId: 'card-price', documentId: 'team-edu-v1-objection-cards', section: '价格异议',
    text: '①适用场景：预算压力。\n②定心：理解家里商量后的顾虑。\n③澄清：不强推、不引导贷款。\n④推进：有需要随时联系。' }
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) {
        verifyInstructions.push(request.instructions)
        return pass
      }
      if (!input.tasks) {
        return { tasks: [{ ...plan('家里商量后预算负担太重暂不考虑', 'parent_message'), action: '尊重决定并礼貌停推' }] }
      }
      return {
        clarification: null,
        claims: [{
          taskId: 'a',
          text: '@source',
          parentText: '同学，特别理解家里一起商量后的考虑，预算确实要量力而行。\n\n这边完全尊重你的决定，不催你做选择，后续如果什么时候节奏宽裕或者想交流英语学习思路，随时给我发消息就行。',
          referenceIds: [stopCard.referenceId],
        }],
      }
    },
  }
  const agent = createAcademicAgent({
    search: () => [stopCard],
    verifyReferences: () => true,
    model,
    verifier: modelVerifier(model),
  })
  const result = await agent.generate({
    runId: 'r-case15-stop',
    question: '和家里商量了，费用负担太重暂时不考虑了，也不想做贷款分期。',
    history: [{ question: '第一轮问了星一价格和有没有活动优惠' }],
  }, () => {}, new AbortController().signal)
  assert.equal(result.kind, 'answered')
  assert.equal(result.deliverable?.kind, 'parent_message')
  assert.match(result.deliverable!.text, /尊重你的决定/u)
  assert.doesNotMatch(result.deliverable!.text, /贷款|分期|约个电话|马上锁定/u)
  assert.match(verifyInstructions[0] ?? '', /明确因预算拒绝\/停手后仍强推比价/u)
  assert.match(verifyInstructions[0] ?? '', /编造具体作业批改频次/u)
})
