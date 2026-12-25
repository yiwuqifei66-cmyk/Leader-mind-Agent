import assert from 'node:assert/strict'
import test from 'node:test'
import { generalReferenceNotice, webOnlyNotice } from '../src/agent/answer.js'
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

test('混合提问（库外通用子任务 + 内部制度子任务）协同交付并隔离网络来源与声明', async () => {
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) {
        return {
          tasks: [
            { ...plan('四六级口语考试时间', 'general_knowledge'), id: 'a' },
            { ...plan('如何开公司发票', 'method'), id: 'b' },
          ],
        }
      }
      assert.equal(input.webSources?.length, 1)
      return {
        clarification: null,
        claims: [
          { taskId: 'a', text: '全国大学英语四六级口语考试一般在每年5月和11月举行。', parentText: null, referenceIds: [] },
          { taskId: 'b', text: receipt.text, parentText: null, referenceIds: [receipt.referenceId] },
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
      async search() {
        return [{ title: '四六级口语时间通知', url: 'https://cet.neea.edu.cn/time', siteName: '考试院', snippet: '每年5月和11月开考。' }]
      },
    },
  })
  const result = await agent.generate(
    { runId: 'r-mixed', question: '四六级口语几月考？另外怎么开公司发票？', history: [], webSearch: true },
    () => {},
    new AbortController().signal,
  )
  assert.equal(result.kind, 'answered')
  assert.deepEqual(result.referenceIds, [receipt.referenceId])
  assert.equal(result.webSources?.length, 1)
  assert.equal(result.steps.length, 2)
  assert.ok(result.notices?.some(n => n.includes('外部网络参考')))
  assert.ok(!result.deliverable!.text.includes('外部网络参考'))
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
