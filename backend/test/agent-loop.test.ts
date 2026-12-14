import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import { webOnlyNotice, webReferenceNotice } from '../src/agent/answer.js'
import type { WebSearchProvider } from '../src/web-search.js'
import { ModelOutputError, type ModelClient } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { MemoryContextItem, Run, RunTraceStep, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore, type KnowledgeCatalogEntry } from '../src/knowledge.js'

const momentsId = 'teaching-moments'
const momentsTitle = '教务朋友圈运营实操'
const momentsSection = '朋友圈的四种类型'
const momentsText = '朋友圈内容分为人设圈、专业圈、客户圈和产品圈。专业圈可以用班级课堂观察故事呈现教学过程。'
const copyText = '今天记录一个课堂小进步：孩子开始主动举手讲解自己的思路。'
const sampleNotice = '以上依据含脱敏演示资料，办理时以教务确认的现行口径为准。'
const personalNotice = '以上含个人资料，仅供工作准备参考。'

type LoopInput = {
  remainingWebSearches?: number
  webSearchEnabled?: boolean
  webObservations?: { id: string; url: string }[]
  toolHistory: { action: string; matches: number; note?: string }[]
  topicQuestion: string
  businessLookupRequired: boolean
  question: string
  recentHistory: { question: string; answer: string }[]
  catalog: KnowledgeCatalogEntry[]
  observations: { referenceId: string; documentId: string; version: string; title: string; section: string; excerpt: string }[]
  remainingToolCalls: number
  personalMemory?: { items: MemoryContextItem[] }
  retryFeedback?: string
}

function modelFor(choose: (input: LoopInput, turn: number, signal: AbortSignal) => unknown) {
  const calls: LoopInput[] = []
  const requests: Parameters<ModelClient['generate']>[0][] = []
  const model: ModelClient = {
    async generate(request, signal) {
      assert.ok(Array.isArray(request.schema.required) && request.schema.required.includes('action'))
      const input = JSON.parse(request.input) as LoopInput
      calls.push(input)
      requests.push(request)
      if (request.reasoningEffort === 'medium') request.onThinking?.('正在对照已读资料。\n')
      return choose(input, calls.length, signal)
    },
  }
  return { model, calls, requests }
}

function markdown(id: string, version: string, title: string, sections: string) {
  return `---\nid: ${id}\nversion: ${version}\ntitle: ${title}\nsource: 合成验收\nstatus: sample\n---\n${sections}\n`
}

function moments(store: KnowledgeStore) {
  store.importMarkdown(markdown(momentsId, '1', momentsTitle, [
    `## ${momentsSection}`, momentsText,
    '## 发布前复核', '发布前要确认素材的使用范围，并检查是否隐去学员的个人信息。',
  ].join('\n\n')))
}

function fixture(t: TestContext, model?: ModelClient, webSearch?: WebSearchProvider) {
  const db = openDatabase(':memory:')
  const app = createApp({ db, model, webSearch, chunkDelay: 0 })
  const knowledge = new KnowledgeStore(db)
  t.after(async () => {
    await app.close()
    db.close()
  })

  async function session() {
    const response = await app.inject({ method: 'POST', url: '/api/workbench/session' })
    assert.equal(response.statusCode, 200)
    const cookie = String(response.headers['set-cookie']).split(';')[0]
    assert.match(cookie ?? '', /^leader_session=/u)
    const headers = { cookie: cookie! }
    const conversationId = randomUUID()
    const url = `/api/conversations/${conversationId}`
    const created = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: conversationId } })
    assert.equal(created.statusCode, 200)

    return {
      async ask(question: string, webSearch?: boolean) {
        const submission = await app.inject({
          method: 'POST', url: `${url}/messages`, headers, payload: { requestId: randomUUID(), question, webSearch },
        })
        assert.equal(submission.statusCode, 202)
        const runUrl = `/api/runs/${submission.json<Submission>().runId}`
        const events = await app.inject({ url: `${runUrl}/events`, headers })
        assert.equal(events.statusCode, 200)
        const response = await app.inject({ url: runUrl, headers })
        assert.equal(response.statusCode, 200)
        return { run: response.json<Run>(), events: events.body }
      },
      async remember(item: Omit<MemoryContextItem, 'id'>) {
        const settings = await app.inject({ method: 'PATCH', url: '/api/memory/settings', headers, payload: { enabled: true } })
        assert.equal(settings.statusCode, 200)
        const response = await app.inject({ method: 'POST', url: '/api/memory/items', headers, payload: item })
        assert.equal(response.statusCode, 201)
        return response.json<MemoryContextItem>().id
      },
      async upload(fileName: string, text: string) {
        const response = await app.inject({
          method: 'POST', url: `/api/knowledge/documents?fileName=${encodeURIComponent(fileName)}`,
          headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(text),
        })
        assert.equal(response.statusCode, 201)
        const { id, status } = response.json<{ id: string; status: string }>()
        assert.equal(status, 'ready')
        return id
      },
      preview(documentId: string, version: string, passageId: string) {
        return app.inject({ url: `/api/knowledge/${documentId}/preview?version=${version}&passageId=${passageId}`, headers })
      },
    }
  }

  function references(runId: string) {
    return db.prepare(`SELECT id AS referenceId, document_id AS documentId, version, published
      FROM run_references WHERE run_id = ? ORDER BY document_id, passage_id`).all(runId).map((row) => ({ ...row }))
  }

  return { knowledge, session, references }
}

function assertSeparated(run: Run, notice: string) {
  assert.equal(run.status, 'completed')
  const answer = run.answer
  assert.ok(answer?.conclusion)
  assert.equal(run.text.split('\n')[0], answer.conclusion)
  assert.ok(answer.notices?.includes(notice))
  for (const text of [run.text, answer.steps.join('\n'), answer.deliverable?.text ?? '']) {
    assert.ok(!text.includes(notice), 'the source notice belongs below the answer body')
  }
  return answer
}

test('moments writing requests deliver sourced copy without clarification cards', async (t) => {
  const [firstQuestion, secondQuestion] = ['帮我写一条朋友圈文案', '给我一个发朋友圈的文案'] as const
  const { model, calls } = modelFor(({ question, catalog, observations }) => {
    const document = catalog.find(({ title }) => title === momentsTitle)
    assert.ok(document)
    if (!observations.length) {
      return question === firstQuestion
        ? { action: 'read_document', documentId: document.documentId, section: momentsSection }
        : { action: 'search_knowledge', query: '班级课堂观察故事' }
    }
    const referenceIds = [observations[0]!.referenceId]
    return question === firstQuestion
      ? { action: 'answer', kind: 'answered', title: '专业圈文案', paragraphs: [copyText], referenceIds }
      : { action: 'answer', kind: 'answered', title: '课堂观察文案', paragraphs: [copyText],
        deliverableKind: 'parent_message', referenceIds }
  })
  const app = fixture(t, model)
  moments(app.knowledge)

  const firstSession = await app.session()
  const first = await firstSession.ask(firstQuestion)
  const firstAnswer = assertSeparated(first.run, sampleNotice)
  assert.equal(firstAnswer.kind, 'answered')
  assert.deepEqual(firstAnswer.deliverable, { kind: 'steps', text: copyText })
  assert.equal(firstAnswer.citations.length, 1)
  const [citation] = firstAnswer.citations
  assert.ok(citation)
  assert.equal(citation.documentId, momentsId)
  assert.equal(citation.section, momentsSection)
  const preview = await firstSession.preview(citation.documentId, citation.version, citation.passageId)
  assert.equal(preview.statusCode, 200)
  assert.equal(preview.json().text, momentsText)
  assert.deepEqual(app.references(first.run.id), [{
    referenceId: calls[1]?.observations[0]?.referenceId, documentId: momentsId, version: '1', published: 1,
  }])

  const secondSession = await app.session()
  const second = await secondSession.ask(secondQuestion)
  const secondAnswer = assertSeparated(second.run, sampleNotice)
  assert.equal(secondAnswer.kind, 'answered')
  assert.equal(secondAnswer.followUp, undefined)
  assert.equal(secondAnswer.clarifications, undefined)
  assert.deepEqual(secondAnswer.deliverable, { kind: 'parent_message', text: copyText })
  assert.equal(secondAnswer.citations[0]?.documentId, momentsId)
  assert.ok(app.references(second.run.id).some(({ referenceId, published }) =>
    referenceId === calls[3]?.observations[0]?.referenceId && published === 1))

  assert.deepEqual(calls.map(({ question }) => question), [firstQuestion, firstQuestion, secondQuestion, secondQuestion])
  for (const { catalog } of calls) {
    assert.deepEqual(catalog, [{
      documentId: momentsId, version: '1', title: momentsTitle, sections: [momentsSection, '发布前复核'],
      status: 'sample', visibility: 'team', category: 'policy',
    }])
    assert.ok(!JSON.stringify(catalog).includes(momentsText))
  }
})

test('a search miss leads to a document read, and a repeated hit retains the original reference', async (t) => {
  const { model, calls, requests } = modelFor(({ catalog, observations }, turn) => {
    switch (turn) {
      case 1: return { action: 'search_knowledge', query: 'quartzspaceship' }
      case 2:
        assert.deepEqual(observations, [])
        return { action: 'read_document', documentId: catalog[0]!.documentId, section: '四种类型' }
      case 3:
        assert.equal(observations.length, 1)
        assert.equal(observations[0]?.section, momentsSection)
        assert.match(observations[0]?.excerpt ?? '', /人设圈、专业圈、客户圈和产品圈/u)
        return { action: 'search_knowledge', query: '班级课堂观察故事' }
      default: return {
        action: 'answer', kind: 'answered', title: '按内容选择朋友圈类型', paragraphs: [copyText],
        referenceIds: [observations[0]!.referenceId, observations[0]!.referenceId],
      }
    }
  })
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run, events } = await (await app.session()).ask('怎样用课堂观察写社交平台内容？')
  assert.equal(assertSeparated(run, sampleNotice).citations.length, 1)
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 2, 1, 0])
  assert.deepEqual(calls[3]?.observations, calls[2]?.observations)
  assert.deepEqual(requests.map(({ reasoningEffort }) => reasoningEffort), ['low', 'low', 'medium', 'medium'])
  assert.match(run.thinking ?? '', /\[检索资料\] quartzspaceship\n\[可用片段\] 0 段/u)
  assert.match(run.thinking ?? '', /\[读取文档\] teaching-moments\n\[可用片段\] 1 段\n正在对照已读资料。/u)
  assert.doesNotMatch(run.text, /正在对照已读资料|可用片段/u)
  const stablePrefixes = requests.map(({ input }) => input.split(',"observations":')[0])
  assert.match(stablePrefixes[0]!, /^\{"catalog":/u)
  assert.equal(new Set(stablePrefixes).size, 1)
  assert.deepEqual(run.trace?.map(({ phase }) => phase), [
    'retrieving', 'checking_scope', 'retrieving', 'checking_scope', 'retrieving', 'checking_scope', 'composing', 'verifying_citations',
  ])
  const traces = [...events.matchAll(/event: trace\r?\ndata: ([^\r\n]+)/gu)].map(([, data]) => JSON.parse(data!) as RunTraceStep)
  const snapshot = JSON.parse(events.match(/event: snapshot\r?\ndata: ([^\r\n]+)/u)![1]!) as Run
  assert.deepEqual([...(snapshot.trace ?? []), ...traces].map(({ stepIndex, phase }) => ({ stepIndex, phase })),
    run.trace?.map(({ stepIndex, phase }) => ({ stepIndex, phase })))
  assert.ok(traces.some(({ phase, stepIndex }) => phase === 'retrieving' && stepIndex > 1))
  assert.equal(app.references(run.id).length, 1)
})

test('catalog and direct reads expose only active, non-withdrawn versions to the owning session', async (t) => {
  let privateId: string
  const { model, calls } = modelFor(({ observations }, turn) => {
    if (turn % 2) return { action: 'read_document', documentId: privateId }
    return observations.length
      ? { action: 'answer', kind: 'answered', title: '个人分享资料', paragraphs: [observations[0]!.excerpt],
        referenceIds: [observations[0]!.referenceId] }
      : { action: 'answer', kind: 'insufficient', title: '缺少可查阅资料', paragraphs: ['没有找到可用的分享材料。'],
        referenceIds: [] }
  })
  const app = fixture(t, model)
  const owner = await app.session()
  const stranger = await app.session()
  privateId = await owner.upload('私有的分享笔记.md', '## 北区分享\n\n北区的教研纪要包含分组协作和复盘约定。')
  const knowledge = app.knowledge
  knowledge.importMarkdown(markdown('versioned', '1', '旧的工作约定', '## 历史章节\n上一版要求双人交叉复核。'))
  knowledge.importMarkdown(markdown('versioned', '2', '现在的工作约定', '## 现行章节\n当前版本要求先记录复核结果。'))
  knowledge.importMarkdown(markdown('withdrawn', '1', '已撤回的文件', '## 撤回章节\n这段曾经用于复核演示。'))
  assert.equal(knowledge.withdraw('withdrawn', '1'), true)
  assert.deepEqual(knowledge.catalog().map(({ documentId, version }) => [documentId, version]), [['versioned', '2']])
  assert.deepEqual(knowledge.readDocument('versioned', '历史章节'), [])
  assert.equal(knowledge.readDocument('versioned', '现行')[0]?.version, '2')
  assert.deepEqual(knowledge.readDocument('withdrawn'), [])
  assert.deepEqual(knowledge.readDocument(privateId), [])

  const ownerRun = (await owner.ask('北区分享时约定了哪些内容？')).run
  const strangerRun = (await stranger.ask('北区分享时约定了哪些内容？')).run
  const ownerAnswer = assertSeparated(ownerRun, personalNotice)
  assert.equal(ownerAnswer.citations[0]?.documentId, privateId)
  assert.equal(ownerAnswer.citations[0]?.visibility, 'personal')
  assert.equal(strangerRun.status, 'completed')
  assert.equal(strangerRun.answer?.kind, 'insufficient')
  assert.deepEqual(strangerRun.answer?.citations, [])
  assert.deepEqual(app.references(strangerRun.id), [])
  assert.doesNotMatch(strangerRun.text, /教研纪要|分组协作/u)
  assert.ok(calls[0]?.catalog.some(({ documentId, visibility }) => documentId === privateId && visibility === 'personal'))
  assert.deepEqual(calls[2]?.catalog.map(({ documentId, version }) => [documentId, version]), [['versioned', '2']])
  assert.deepEqual(calls[3]?.observations, [])
  const cite = ownerAnswer.citations[0]!
  assert.equal((await stranger.preview(cite.documentId, cite.version, cite.passageId)).statusCode, 404)
})

for (const invalidAnswer of ['forged reference', 'notice in body'] as const) {
  test(`an answer with ${invalidAnswer} is blocked before streaming`, async (t) => {
    const { model } = modelFor(({ catalog, observations }, turn) => turn === 1
      ? { action: 'read_document', documentId: catalog[0]!.documentId, section: momentsSection }
      : {
        action: 'answer', kind: 'answered', title: '朋友圈发布建议',
        paragraphs: invalidAnswer === 'notice in body' ? [copyText + sampleNotice] : [copyText],
        referenceIds: invalidAnswer === 'forged reference'
          ? [observations[0]!.referenceId, randomUUID()] : [observations[0]!.referenceId],
      })
    const app = fixture(t, model)
    moments(app.knowledge)
    const { run, events } = await (await app.session()).ask('怎么准备朋友圈分享？')
    assert.equal(run.status, 'failed')
    assert.equal(run.error?.code, 'INVALID_AGENT_RESULT')
    assert.equal(run.text, '')
    assert.equal(run.answer, undefined)
    assert.doesNotMatch(events, /event: delta/u)
    assert.equal(app.references(run.id).length, 1)
    assert.equal(app.references(run.id)[0]?.published, 0)
  })
}


test('unused auxiliary fields are ignored, and a unique observed document ID resolves to its reference', async (t) => {
  const { model } = modelFor(({ catalog, observations }, turn) => turn === 1
    ? { action: 'read_document', documentId: catalog[0]!.documentId, section: momentsSection, campus: '武汉', format: 'online', title: '', paragraphs: [] }
    : { action: 'answer', kind: 'answered', title: '朋友圈发布建议', paragraphs: [copyText],
      query: '朋友圈运营', clarifications: [], referenceIds: [observations[0]!.documentId, observations[0]!.referenceId] })
  const app = fixture(t, model)
  app.knowledge.importMarkdown(markdown('team-moments', '1', momentsTitle, `## ${momentsSection}\n\n${momentsText}`))
  const { run } = await (await app.session()).ask('怎么准备朋友圈分享？')
  const answer = assertSeparated(run, sampleNotice)
  assert.deepEqual(answer.citations.map(({ documentId, passageId }) => [documentId, passageId]), [['team-moments', 'p1']])
  assert.equal(app.references(run.id)[0]?.published, 1)
})

for (const documentId of ['team-unobserved', momentsId]) {
  test(`a model cannot cite the unresolved document ID ${documentId}`, async (t) => {
    const { model } = modelFor(({ catalog, observations }, turn) => {
      if (turn === 1) return { action: 'read_document', documentId: catalog[0]!.documentId }
      assert.equal(observations.length, 2)
      return { action: 'answer', kind: 'answered', title: '朋友圈发布建议', paragraphs: [copyText],
        referenceIds: [documentId] }
    })
    const app = fixture(t, model)
    moments(app.knowledge)
    const { run, events } = await (await app.session()).ask('怎么准备朋友圈分享？')
    assert.deepEqual(run.error, { code: 'INVALID_AGENT_RESULT', message: '回复格式暂时无法校验，请重试。' })
    assert.doesNotMatch(events, /event: delta/u)
    assert.ok(app.references(run.id).every(({ published }) => published === 0))
  })
}

test('an unknown action field is rejected with a safe diagnostic', async () => {
  const { model } = modelFor(() => ({
    action: 'conversation', conversationMode: 'general', paragraphs: [copyText], unknownField: 'unused-document',
  }))
  const agent = createAcademicAgent({ search: () => assert.fail('unexpected search'), catalog: () => [], model, chunkDelay: 0 })
  await assert.rejects(agent.generate({ runId: randomUUID(), question: '火星是什么颜色？', history: [] },
    () => assert.fail('invalid output must not stream'), new AbortController().signal), {
    code: 'INVALID_AGENT_RESULT', message: '回复格式暂时无法校验，请重试。', cause: 'loop:action_fields',
  })
})

const paymentQuestion = '凭证、报名与排课分别核对什么？'
const paymentText = '我会先核对系统支付记录和报名状态。\n排课时间再单独确认。'

function paymentSample(store: KnowledgeStore) {
  store.importMarkdown(markdown('team-enrollment', '1', '报名与排课', [
    '## 核对支付凭证、报名及排课',
    '资料性质：脱敏样例。\n关联痛点：P07。\n典型提问：凭证怎么核对？',
    '根据历史脱敏资料重写的沟通练习。元数据续句。\n使用话术前核对当前规则和系统记录。',
    '【适用范围：报名】\n> ⚠️ 模拟资料\n| --- | :---: |',
    paymentText,
  ].join('\n\n')))
}

test('a business lookup cannot end with a conversation or silently fall back to retrieved excerpts', async (t) => {
  const unsupportedText = '可以直接确认报名成功。'
  const { model, calls } = modelFor(({ observations }, turn) => {
    if (turn === 2) {
      assert.equal(observations[0]?.documentId, 'team-enrollment')
      assert.doesNotMatch(observations[0]?.excerpt ?? '', /资料性质|关联痛点|典型提问|元数据续句|适用范围|⚠️|\| ---/u)
    }
    return { action: 'conversation', conversationMode: 'general', paragraphs: [unsupportedText] }
  })
  const app = fixture(t, model)
  paymentSample(app.knowledge)
  const { run, events } = await (await app.session()).ask('排课前如何核对支付凭证？')
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 2])
  assert.equal(run.status, 'failed')
  assert.equal(run.error?.code, 'INVALID_AGENT_RESULT')
  assert.equal(run.text, '')
  assert.doesNotMatch(events, /event: delta/u)
})

test('local rules filter imported team sample metadata and use business guides without a ranker', async (t) => {
  const app = fixture(t)
  paymentSample(app.knowledge)
  const cases = [
    {
      id: 'team-invoice', title: '发票申请', section: '发票申请材料与时效',
      text: '| 发票类型 | 必备前提与提交材料 |\n| --- | --- |\n| **个人发票** | ① 个人身份证号<br>② 邮箱<br>③ 付款截图 |\n| **公司发票** | ① 公司税号 |',
      question: '学员申请个人发票，应该准备哪三项材料？', expected: /个人身份证号.*邮箱.*付款截图/su,
    },
    {
      id: 'team-enrollment-method', title: '发送报名方式', section: '发报名方式前确认报名信息',
      text: '- 顾问示例：好的。我先跟您确认课程、课时、上课时间和费用，确认后再发报名方式。',
      question: '发报名方式之前，还要跟家长核对哪些信息？', expected: /课程.*课时.*上课时间.*费用.*确认后，再发报名方式/su,
    },
    {
      id: 'team-reschedule', title: '试听改约', section: '试听时间冲突与改约',
      text: '改约时先核实备选场次，和家长确认后再更新预约记录。',
      firstQuestion: '家长说原来约的试听时间来不了了，我怎么回？',
      question: '不是取消，想改到周日上午。', expected: /周日上午.*备选.*更新预约记录/u,
    },
  ]
  for (const { id, title, section, text } of cases) {
    app.knowledge.importMarkdown(markdown(id, '1', title, `## ${section}\n\n${text}`))
  }

  const { run: payment } = await (await app.session()).ask(paymentQuestion)
  const paymentAnswer = assertSeparated(payment, sampleNotice)
  assert.equal(paymentAnswer.citations[0]?.documentId, 'team-enrollment')
  assert.match(payment.text, /支付记录.*报名状态.*排课/su)
  assert.equal(paymentAnswer.steps.length, 3)
  assert.doesNotMatch(payment.text, /我收到了|我会|适用范围|⚠️|\|/u)
  assert.doesNotMatch(paymentAnswer.deliverable?.text ?? '', /资料性质|关联痛点|典型提问|根据历史脱敏资料重写|使用话术前核对|元数据续句/u)

  for (const { id, firstQuestion, question, expected } of cases) {
    const session = await app.session()
    if (firstQuestion) assert.equal((await session.ask(firstQuestion)).run.answer?.kind, 'needs_more_info')
    const { run } = await session.ask(question)
    const answer = assertSeparated(run, sampleNotice)
    assert.equal(answer.kind, 'answered', question)
    assert.equal(answer.citations[0]?.documentId, id)
    assert.match(answer.deliverable?.text ?? '', expected)
    assert.doesNotMatch(run.text, /公司税号|\|/u)
  }
})

test('fixed workflow questions and paraphrases return cited checklists without calling the model', async (t) => {
  const { model } = modelFor(() => assert.fail('fixed business checklists must bypass the model'))
  const app = fixture(t, model)
  paymentSample(app.knowledge)
  const cases = [
    {
      id: 'team-enrollment-method', section: '发报名方式前确认报名信息',
      text: '- 顾问示例：好的。我先跟您确认课程、课时、上课时间和费用，确认后再发报名方式。',
      questions: ['家长试听后想报名，发报名方式之前还要核对哪些信息？', '发报名链接前先和他对哪些信息？'],
      steps: [/课程/u, /课时/u, /上课时间/u, /费用.*再发报名方式/u],
    },
    {
      id: 'team-enrollment', section: '', text: '',
      questions: ['家长发来付款截图，教务确认报名和排课前要核实哪几项？', '家长给了一张付款截图，教务接下来怎么核对缴费、报名和排课？'],
      steps: [/系统支付记录/u, /报名状态/u, /单独核对排课/u],
    },
    {
      id: 'team-morning', section: '晨读交接',
      text: '系统漏登时，核对报名记录、签到记录和带读人，缺项交经办岗位补证。',
      questions: ['晨读交接时遇到系统漏登记，一般按哪三项记录核对？', '晨读交接发现登记漏了，应该核对哪三项？'],
      steps: [/报名记录/u, /签到记录/u, /带读人.*经办岗位补证/u],
    },
    {
      id: 'team-training', section: '独立开展咨询审核的条件',
      text: '后备教务先参加带教，再做完整模拟演练，通过后可以独立开展咨询审核。',
      questions: ['新来的教务，在独立做咨询审核之前要经过哪两步？', '新教务想自己做咨询审核，得先参加什么训练才能上手？'],
      steps: [/参加.*带教/u, /通过.*完整.*模拟演练/u],
    },
    {
      id: 'team-cancel', section: '试听改期或取消',
      text: '若明确取消，先回复家长这次不参加，再对照预约记录更新取消状态。',
      questions: ['家长要取消试听，我应该怎么处理？'],
      steps: [/回复家长.*不参加.*再约/u, /试听预约记录.*更新为取消/u],
    },
  ]
  for (const { id, section, text, questions, steps } of cases) {
    if (text) app.knowledge.importMarkdown(markdown(id, '1', section, `## ${section}\n\n${text}`))
    for (const question of questions) {
      const { run } = await (await app.session()).ask(question)
      assert.equal(run.status, 'completed', question)
      const answer = assertSeparated(run, sampleNotice)
      assert.equal(answer.kind, 'answered', question)
      assert.equal(answer.deliverable?.kind, 'steps', question)
      assert.equal(answer.steps.length, steps.length, question)
      assert.equal(answer.citations[0]?.documentId, id, question)
      steps.forEach((pattern, index) => assert.match(answer.steps[index] ?? '', pattern, question))
      assert.doesNotMatch(answer.deliverable?.text ?? '', /好的。|可以。|我收到了/u)
    }
  }
})

test('an unrelated conversation gets natural paragraphs and preserves recent conversational context', async (t) => {
  const questions = ['为什么火星的天空有时呈红色？', '那火星日落时是什么颜色？']
  const paragraphs = ['大气中的尘埃会影响光的散射。', '火星日落时，太阳附近的天空可能呈蓝色。']
  const { model, calls } = modelFor(({ observations }, turn) => {
    assert.deepEqual(observations, [])
    return { action: 'conversation', conversationMode: 'general', paragraphs: [paragraphs[turn - 1]] }
  })
  const app = fixture(t, model)
  moments(app.knowledge)
  const session = await app.session()
  for (const [index, question] of questions.entries()) {
    const { run } = await session.ask(question)
    assert.equal(run.status, 'completed')
    assert.equal(run.answer?.kind, 'conversation')
    assert.equal(run.answer?.conversationMode, 'general')
    assert.equal(run.text, paragraphs[index])
    assert.deepEqual(run.answer?.citations, [])
    assert.deepEqual(app.references(run.id), [])
  }
  assert.deepEqual(calls.map(({ question, recentHistory }) => ({ question, recentHistory })), [
    { question: questions[0], recentHistory: [] },
    { question: questions[1], recentHistory: [{ question: questions[0], answer: paragraphs[0] }] },
  ])
})

test('two invalid first-round model outputs fail without streaming a local-rules reply', async (t) => {
  const { model, calls } = modelFor(() => { throw new ModelOutputError('<｜DSML｜test>') })
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run, events } = await (await app.session()).ask('为什么火星有两颗卫星？')
  assert.equal(run.status, 'failed')
  assert.equal(run.error?.code, 'INVALID_AGENT_RESULT')
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 3])
  assert.equal(run.answer, undefined)
  assert.equal(run.text, '')
  assert.doesNotMatch(events, /event: delta|当前选的是本地规则模式|DSML/u)
})

test('first-round decode failure retries once and allows a general greeting draft without references', async (t) => {
  const draft = '新学期好！愿你带着好奇和勇气，迎接每一个新的开始。'
  const { model, calls } = modelFor(({ observations }, turn) => {
    assert.deepEqual(observations, [])
    if (turn === 1) throw new ModelOutputError('<｜DSML｜test>')
    return { action: 'conversation', conversationMode: 'draft', paragraphs: [draft] }
  })
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run } = await (await app.session()).ask('写一段亲切的开学问候')
  assert.equal(run.status, 'completed')
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 3])
  assert.equal(run.answer?.conversationMode, 'draft')
  assert.deepEqual(run.answer?.citations, [])
  assert.equal(run.text, draft)
  assert.equal(calls[0]?.retryFeedback, undefined)
  assert.match(calls[1]?.retryFeedback ?? '', /结构化 JSON/u)
  assert.doesNotMatch(calls[1]?.retryFeedback ?? '', /DSML/u)
})

test('an attempted fourth tool call fails without performing it or streaming a reply', async (t) => {
  const queries = ['quartzspaceship', 'seaglassunicorn', 'marmalonboot', '班级课堂观察故事']
  const { model, calls } = modelFor((_input, turn) => ({ action: 'search_knowledge', query: queries[turn - 1] }))
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run, events } = await (await app.session()).ask('分享稿怎么开头？')
  assert.equal(run.status, 'failed')
  assert.equal(run.error?.code, 'INVALID_AGENT_RESULT')
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 2, 1, 0])
  assert.equal(run.answer, undefined)
  assert.equal(run.text, '')
  assert.doesNotMatch(events, /event: delta|当前选的是本地规则模式/u)
  assert.deepEqual(app.references(run.id), [], 'the fourth query would have matched the document')
})

test('cancellation reaches the model and prevents tools and fallback output', async () => {
  const controller = new AbortController()
  const cancelled = new Error('Cancelled test run')
  const agent = createAcademicAgent({
    catalog: () => [],
    search: () => assert.fail('the cancelled run must not search'),
    model: {
      async generate(_request, signal) {
        assert.equal(signal, controller.signal)
        controller.abort(cancelled)
        throw new ModelOutputError('Invalid test response')
      },
    },
    chunkDelay: 0,
  })
  const deltas: string[] = []
  await assert.rejects(agent.generate({
    runId: randomUUID(), question: '帮我写一条朋友圈文案', history: [],
  }, (text) => deltas.push(text), controller.signal), (error) => error === cancelled)
  assert.deepEqual(deltas, [])
})

test('replacing a retrieved version during the model call blocks its answer before streaming', async (t) => {
  let publishReplacement: () => void
  const { model } = modelFor(({ catalog, observations }, turn) => {
    if (turn === 1) return { action: 'read_document', documentId: catalog[0]!.documentId, section: momentsSection }
    assert.equal(observations[0]?.version, '1')
    publishReplacement()
    return { action: 'answer', kind: 'answered', title: '朋友圈发布建议', paragraphs: [copyText],
      referenceIds: [observations[0]!.referenceId] }
  })
  const app = fixture(t, model)
  moments(app.knowledge)
  publishReplacement = () => {
    app.knowledge.importMarkdown(markdown(momentsId, '2', momentsTitle, `## ${momentsSection}\n\n核对发布授权后再准备课堂内容。`))
  }
  const { run, events } = await (await app.session()).ask('怎么准备朋友圈分享？')
  assert.equal(run.status, 'failed')
  assert.equal(run.error?.code, 'UNVERIFIED_ANSWER')
  assert.equal(run.text, '')
  assert.doesNotMatch(events, /event: delta/u)
  assert.equal(app.references(run.id)[0]?.published, 0)
})

test('two invalid terminal outputs fail without streaming retrieved text', async (t) => {
  const { model, calls } = modelFor(({ catalog }, turn) => {
    if (turn === 1) return { action: 'read_document', documentId: catalog[0]!.documentId, section: momentsSection }
    throw new ModelOutputError('Truncated terminal JSON')
  })
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run, events } = await (await app.session()).ask('怎么准备朋友圈分享？')
  assert.equal(run.status, 'failed')
  assert.equal(run.error?.code, 'INVALID_AGENT_RESULT')
  assert.equal(run.text, '')
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 2, 2])
  assert.equal(calls[2]?.observations[0]?.referenceId, calls[1]?.observations[0]?.referenceId)
  assert.ok(app.references(run.id).length > 0)
  assert.ok(app.references(run.id).every(({ published }) => published === 0))
  assert.doesNotMatch(events, /event: delta|当前选的是本地规则模式/u)
})

test('a specific refund case asks the stage and only includes refund preparation', async (t) => {
  const { model } = modelFor(() => assert.fail('a specific refund case must bypass the model'))
  const app = fixture(t, model)
  app.knowledge.importMarkdown(markdown('team-refund-case', '1', '退费申请材料与审批', [
    '## 退费申请材料',
    '【适用范围：教务】\n> ⚠️ 旧版资料\n| --- | :---: |',
    '核对退费申请书和支付凭证。',
    '核对乐捐金额及调换名单。',
    '准备营业执照和资质材料。',
    '## 排班与晨读记录',
    '核对晨读签到记录和带读人。',
  ].join('\n\n')))
  const { run } = await (await app.session()).ask('这个学员能不能退费？')
  assert.equal(run.status, 'completed')
  const answer = assertSeparated(run, sampleNotice)
  assert.equal(answer.kind, 'needs_more_info')
  assert.match(answer.followUp ?? '', /已经提交申请了吗/u)
  assert.deepEqual(answer.clarifications?.map(({ label }) => label), ['还没提交', '已经提交'])
  assert.match(answer.deliverable?.text ?? '', /退费申请书和支付凭证/u)
  assert.doesNotMatch(answer.deliverable?.text ?? '', /适用范围|⚠️|\||乐捐|营业执照|资质材料|晨读签到/u)
})

test('configured models and a populated catalog preserve fixed social, checklist and actual-record paths', async (t) => {
  const { model, calls } = modelFor(() => assert.fail('fixed paths must skip the autonomous loop'))
  const app = fixture(t, model)
  moments(app.knowledge)
  app.knowledge.importMarkdown(markdown('trial-checklist', '1', '预约试听核对表',
    '## 预约试听前核实校区、形式和场次\n\n预约试听前先核实校区、线上或线下形式，以及学员可用时段。试听场次未确认时先不要预约。已约名额以预约记录为准。'))

  const social = (await (await app.session()).ask('你好')).run
  assert.equal(social.status, 'completed')
  assert.equal(social.answer?.conversationMode, 'social')
  const checklist = (await (await app.session()).ask('预约试听前要核对什么？')).run
  assert.equal(checklist.status, 'completed')
  assert.equal(checklist.answer?.deliverable?.kind, 'checklist')
  const actual = (await (await app.session()).ask('这位学员的退款今天到账了吗？')).run
  assert.equal(actual.status, 'completed')
  assert.equal(actual.answer?.kind, 'needs_verification')
  assert.deepEqual(calls, [])
})

test('review relation questions return a clean two-item checklist with a campus follow-up instead of meta hedging', async (t) => {
  const { model, calls } = modelFor(() => assert.fail('reviewRelation guide should answer deterministically'))
  const app = fixture(t, model)
  app.knowledge.importMarkdown(markdown('team-consultation-review', 'local-2026-12-02', '教务流程参考 · 咨询审核与预约试听',
    '## 公开课审核：与咨询审核之间的关系待确认\n\n访谈把咨询审核和公开课审核分开描述，前者关注学习意愿和顾虑，后者关联邀请、场次和预约。是否分为独立步骤、分别由谁确认，各校区现行口径待核实。'))

  const { run } = await (await app.session()).ask('咨询审核和公开课审核分别关注什么？')
  assert.equal(run.status, 'completed')
  assert.equal(run.answer?.kind, 'answered')
  assert.equal(run.answer?.steps.length, 2)
  assert.match(run.answer?.steps.join('\n') ?? '', /学习意愿.*顾虑[\s\S]*邀请.*场次/u)
  assert.doesNotMatch(run.answer?.title ?? '', /待确认/u)
  assert.doesNotMatch(run.answer?.steps.join('\n') ?? '', /关系待确认|访谈把.{0,12}分开描述/u)
  assert.match(run.answer?.followUp ?? '', /校区/u)
  assert.equal(run.answer?.citations[0]?.documentId, 'team-consultation-review')
  assert.deepEqual(calls, [])
})

test('a malformed tool action retries with field feedback before spending a tool call', async (t) => {
  const { model, calls } = modelFor(({ catalog, observations }, turn) => {
    if (turn === 1) return { action: 'search_knowledge' }
    if (turn === 2) return { action: 'read_document', documentId: catalog[0]!.documentId, section: momentsSection }
    return { action: 'answer', kind: 'answered', title: '朋友圈发布建议',
      paragraphs: [copyText], referenceIds: [observations[0]!.referenceId] }
  })
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run } = await (await app.session()).ask('怎么准备朋友圈分享？')
  assert.equal(run.status, 'completed')
  assert.match(calls[1]?.retryFeedback ?? '', /工具参数/u)
  assert.equal(calls[2]?.retryFeedback, undefined)
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 3, 2])
  assert.equal(app.references(run.id).length, 1)
})

test('loop memory reaches the model and labels only deterministic changes to the delivered text', async (t) => {
  const { model, calls } = modelFor(({ question, catalog, observations }) => {
    if (!observations.length) return { action: 'read_document', documentId: catalog[0]!.documentId, section: momentsSection }
    return { action: 'answer', kind: 'answered', title: '朋友圈发布建议',
      paragraphs: [copyText], referenceIds: [observations[0]!.referenceId],
      deliverableKind: question.includes('文案') ? 'parent_message' : 'steps' }
  })
  const app = fixture(t, model)
  moments(app.knowledge)
  const session = await app.session()
  const fact = '我长期负责核对课堂素材的使用范围。'
  const preference = await session.remember({ text: '先讲结论', kind: 'preference', scope: '朋友圈' })
  const background = await session.remember({ text: fact, kind: 'fact', scope: '朋友圈' })

  const method = (await session.ask('怎么准备朋友圈分享？')).run
  assert.equal(method.status, 'completed')
  for (const call of calls) {
    assert.deepEqual(new Set(call.personalMemory?.items.map(({ id }) => id)), new Set([preference, background]))
  }
  assert.match(method.answer?.conclusion ?? '', /^结论 · /u)
  assert.ok(method.answer?.deliverable?.text.includes(fact))
  assert.deepEqual(method.answer?.deliverable?.text, method.answer?.steps.join('\n'))
  assert.deepEqual(new Set(method.answer?.usedMemories?.map(({ id }) => id)), new Set([preference, background]))

  const draft = (await session.ask('写一条朋友圈文案')).run
  assert.equal(draft.status, 'completed')
  assert.equal(draft.answer?.deliverable?.kind, 'parent_message')
  assert.equal(draft.answer?.deliverable?.text, copyText)
  assert.equal(draft.answer?.usedMemories, undefined)

  const optedOut = (await session.ask('怎么准备朋友圈分享？这次不用参考个人记忆。')).run
  assert.equal(optedOut.status, 'completed')
  assert.equal(calls.at(-1)?.personalMemory, undefined)
  assert.equal(optedOut.answer?.usedMemories, undefined)
})

test('terminal model output error after observing passages retries once and succeeds', async (t) => {
  let attempts = 0
  const { model } = modelFor(({ catalog, observations }) => {
    attempts += 1
    if (attempts === 1) return { action: 'read_document', documentId: catalog[0]!.documentId, section: momentsSection }
    if (attempts === 2) throw new ModelOutputError('Transient truncated JSON')
    return { action: 'answer', kind: 'answered', title: '朋友圈发布建议', paragraphs: [copyText],
      referenceIds: [observations[0]!.referenceId] }
  })
  const app = fixture(t, model)
  moments(app.knowledge)

  const { run } = await (await app.session()).ask('怎么准备朋友圈分享？')
  assert.equal(run.status, 'completed')
  assert.equal(attempts, 3)
  assert.equal(run.answer?.title, '朋友圈发布建议')
  assert.equal(run.answer?.citations[0]?.documentId, momentsId)
})

const generalResponse = { action: 'conversation', conversationMode: 'general', paragraphs: ['可以直接使用的答复。'] }

test('the loop schema exposes four actions and accepts only empty legacy options', async (t) => {
  const { model, requests, calls } = modelFor((_input, turn) => ({
    ...generalResponse, clarifications: turn === 1 ? null : [], followUp: '不应带入对话',
  }))
  const session = await fixture(t, model).session()
  for (const question of ['天空为什么是蓝色？', '再详细说说']) {
    const { run } = await session.ask(question)
    assert.equal(run.answer?.kind, 'conversation')
    assert.equal(run.answer?.followUp, undefined)
    assert.equal(run.answer?.clarifications, undefined)
    assert.deepEqual(run.answer?.citations, [])
  }
  assert.equal(calls.length, 2)
  assert.ok(calls.every((item) => item.businessLookupRequired === false))
  const { schema, instructions } = requests[0]!
  const properties = schema.properties as Record<string, { enum?: string[] }>
  assert.deepEqual(properties.action?.enum, ['search_knowledge', 'read_document', 'answer', 'conversation'])
  assert.ok(!Object.hasOwn(properties, 'clarifications'))
  assert.deepEqual(schema.required, Object.keys(properties))
  assert.doesNotMatch(instructions, /clarify|clarifications/u)
  assert.match(instructions, /businessLookupRequired/u)
  assert.match(instructions, /parent_message.*draft.*禁止附加/u)
  assert.match(instructions, /真诚靠谱.*熟人教务老师.*日常大白话/u)
  assert.match(instructions, /出题：.*硬事实业务题.*严禁出「为什么/u)
})

const obsoleteAction = { action: 'clarify', clarifications: [{ id: 'x', label: '选项', fill: '选项' }] }

test('an obsolete action retries before field validation and can still read a document', async (t) => {
  const { model, calls } = modelFor(({ observations }, turn) => {
    if (turn === 1) return obsoleteAction
    if (turn === 2) return { action: 'read_document', documentId: momentsId, section: momentsSection }
    return { action: 'answer', kind: 'answered', title: '朋友圈练习题', paragraphs: ['专业圈可以用什么素材？'],
      referenceIds: [observations[0]!.referenceId] }
  })
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run } = await (await app.session()).ask('根据朋友圈运营制度出题')
  assert.equal(run.answer?.kind, 'answered')
  assert.equal(run.answer?.citations[0]?.documentId, momentsId)
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 3, 2])
  assert.ok(calls.every(({ businessLookupRequired }) => businessLookupRequired))
  assert.match(calls[1]?.retryFeedback ?? '', /search_knowledge.*read_document.*answer.*conversation/u)
  assert.equal(calls[2]?.retryFeedback, undefined)
})

test('invalid actions, nonempty legacy fields and forbidden answer kinds fail after one repair', async () => {
  const cases = [
    [obsoleteAction, 'loop:action'],
    [{ ...generalResponse, clarifications: obsoleteAction.clarifications }, 'loop:action_fields'],
    [{ ...generalResponse, clarifications: false }, 'loop:action_fields'],
    [{ action: 'answer', kind: 'needs_more_info', title: '条件', paragraphs: ['正文'] }, 'loop:answer_kind'],
  ] as const
  for (const [output, cause] of cases) {
    const { model, calls } = modelFor(() => output)
    const agent = createAcademicAgent({ model, catalog: () => [], search: () => assert.fail('unexpected search') })
    await assert.rejects(agent.generate({ runId: randomUUID(), question: '出一套数学试卷', history: [] },
      () => assert.fail('invalid output must not stream'), new AbortController().signal),
    { code: 'INVALID_AGENT_RESULT', cause })
    assert.equal(calls.length, 2)
  }
})

test('three misses use low effort until the mandatory terminal turn', async (t) => {
  const { model, requests } = modelFor(({ remainingToolCalls }) => remainingToolCalls
    ? { action: 'search_knowledge', query: 'unmatched' }
    : { action: 'answer', kind: 'insufficient', title: '缺少依据', paragraphs: ['请补充资料。'] })
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run } = await (await app.session()).ask('根据朋友圈运营制度出题')
  assert.equal(run.answer?.kind, 'insufficient')
  assert.deepEqual(requests.map(({ reasoningEffort }) => reasoningEffort), ['low', 'low', 'low', 'medium'])
})

test('long exams pass on the first attempt including exactly 40 paragraphs and 16000 units', async (t) => {
  const boundary = [...Array(39).fill('题'), '解'.repeat(15_922)]
  assert.equal(boundary.join('\n').length, 16_000)
  const papers = [Array(25).fill('题'.repeat(360)), ['题'.repeat(9_000)], boundary]
  const { model, calls } = modelFor((_input, turn) => ({ ...generalResponse, paragraphs: papers[turn - 1] }))
  const session = await fixture(t, model).session()
  const topic = '帮我出一份20题的数学试卷'
  for (const [index, question] of [topic, '如：20 道单选，每题 5 分', '加个答案解析'].entries()) {
    const { run } = await session.ask(question)
    assert.equal(run.status, 'completed')
    assert.deepEqual(run.answer?.steps, papers[index])
    assert.equal(run.text, papers[index]!.join('\n\n'))
    assert.equal(calls[index]?.topicQuestion, topic)
  }
  assert.equal(calls.length, 3)
})

const excessParagraphs = Array(41).fill('题')
const excessLength = ['解'.repeat(16_001)]

test('paragraph count and joined length share a single compression retry', async (t) => {
  for (const paragraphs of [excessParagraphs, excessLength, ['甲'.repeat(8_000), '乙'.repeat(8_000)]]) {
    const { model, calls } = modelFor((_input, turn) => turn === 1 ? { ...generalResponse, paragraphs } : generalResponse)
    const { run } = await (await fixture(t, model).session()).ask('出一份数学试卷')
    assert.equal(run.text, generalResponse.paragraphs[0])
    assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 3])
    assert.match(calls[1]?.retryFeedback ?? '', /合并.*40.*16000/u)
  }
})

test('invalid bodies fail immediately even when oversized, and decoding consumes the same retry', async (t) => {
  const malformed = [null, '正文', [], [''], ['   '], [42], [...Array(40).fill('ok'), '   ']]
  const cases = [
    ...malformed.map((paragraphs) => ({ paragraphs, attempts: 1, decode: false })),
    { paragraphs: excessParagraphs, attempts: 2, decode: false },
    { paragraphs: excessLength, attempts: 2, decode: true },
  ]
  for (const { paragraphs, attempts, decode } of cases) {
    const { model, calls } = modelFor((_input, turn) => {
      if (decode && turn === 1) throw new ModelOutputError('bad JSON')
      return { ...generalResponse, paragraphs }
    })
    const app = fixture(t, model)
    const { run, events } = await (await app.session()).ask('把上一版改短一点')
    assert.equal(calls.length, attempts)
    assert.equal(run.status, 'failed')
    assert.equal(run.error?.code, 'INVALID_AGENT_RESULT')
    assert.match(run.error?.message ?? '', /这次没能改成你要的格式/u)
    assert.match(events, /event: failed/u)
    assert.doesNotMatch(events, /event: delta/u)
    assert.equal(run.text, '')
    assert.equal(run.answer, undefined)
    assert.deepEqual(app.references(run.id), [])
  }
})

test('failed compression after retrieval publishes neither the evidence nor a partial answer', async (t) => {
  const { model, calls } = modelFor(({ observations }, turn) => turn === 1
    ? { action: 'read_document', documentId: momentsId, section: momentsSection }
    : { action: 'answer', kind: 'answered', title: '练习题', paragraphs: excessLength,
      referenceIds: [observations[0]!.referenceId] })
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run, events } = await (await app.session()).ask('根据朋友圈运营制度出题')
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 2, 2])
  assert.equal(run.status, 'failed')
  assert.equal(run.error?.code, 'INVALID_AGENT_RESULT')
  assert.equal(run.text, '')
  assert.doesNotMatch(events, /event: delta/u)
  assert.deepEqual(app.references(run.id).map(({ published }) => published), [0])
})

test('cancellation before or during a compression retry stops generation and tools', async () => {
  for (const abortAt of [1, 2]) {
    const controller = new AbortController()
    const { model, calls } = modelFor((_input, turn) => {
      if (turn === abortAt) controller.abort()
      return turn === 1 ? { ...generalResponse, paragraphs: excessLength } : { action: 'search_knowledge', query: '测试' }
    })
    const agent = createAcademicAgent({ model, catalog: () => [], search: () => assert.fail('cancelled search') })
    await assert.rejects(agent.generate({ runId: randomUUID(), question: '出数学题', history: [] },
      () => assert.fail('cancelled output'), controller.signal), { name: 'AbortError' })
    assert.equal(calls.length, abortAt)
  }
})

test('non-business moments writing avoids false business_conversation errors while academic moments stay grounded', async (t) => {
  const memorialDraft = '铭记历史，珍爱和平，吾辈自强。'
  const personalDraft = '周末带猫晒太阳，慢下来感受微风和阳光。'

  // 1. Explicit civic memorial moments bypasses mandatory business lookup cleanly on turn 1.
  const memorial = modelFor(() => ({ action: 'conversation', conversationMode: 'draft', paragraphs: [memorialDraft] }))
  const memorialApp = fixture(t, memorial.model)
  moments(memorialApp.knowledge)
  const memorialRun = (await (await memorialApp.session()).ask('今天是国家公祭日，帮我编辑一条朋友圈，呼吁大家勿忘历史')).run
  assert.equal(memorialRun.status, 'completed')
  assert.equal(memorialRun.answer?.kind, 'conversation')
  assert.equal(memorialRun.answer?.conversationMode, 'draft')
  assert.equal(memorialRun.text, memorialDraft)
  assert.deepEqual(memorialRun.answer?.citations, [])
  assert.equal(memorial.calls.length, 1)
  assert.equal(memorial.calls[0]?.businessLookupRequired, false)

  // 2. Unlisted personal lifestyle moments can gracefully return conversation/draft after checking catalog.
  const lifestyle = modelFor(() => ({ action: 'conversation', conversationMode: 'draft', paragraphs: [personalDraft] }))
  const lifestyleApp = fixture(t, lifestyle.model)
  moments(lifestyleApp.knowledge)
  const lifestyleRun = (await (await lifestyleApp.session()).ask('周末带猫去公园晒太阳，帮我写一条轻松的朋友圈')).run
  assert.equal(lifestyleRun.status, 'completed')
  assert.equal(lifestyleRun.answer?.kind, 'conversation')
  assert.equal(lifestyleRun.answer?.conversationMode, 'draft')
  assert.equal(lifestyleRun.text, personalDraft)
  assert.deepEqual(lifestyleRun.answer?.citations, [])
  assert.equal(lifestyle.calls.length, 2)

  // 3. Academic supervision moments remains strictly grounded and still rejects conversation fallback.
  const supervision = modelFor(() => ({ action: 'conversation', conversationMode: 'draft', paragraphs: ['巡班日常。'] }))
  const supervisionApp = fixture(t, supervision.model)
  moments(supervisionApp.knowledge)
  const supervisionRun = (await (await supervisionApp.session()).ask('今天教务巡班发一条展示督学的朋友圈')).run
  assert.equal(supervisionRun.status, 'failed')
  assert.equal(supervisionRun.error?.code, 'INVALID_AGENT_RESULT')
  assert.equal(supervision.calls[0]?.businessLookupRequired, true)
})

const webHit = { title: '市场调研', url: 'https://example.com/research', snippet: '公开参考' }
const searchWeb = { action: 'search_web', query: '教培行业沟通方式' }
const webAnswer = { action: 'answer', kind: 'answered', title: '先核对内部口径', paragraphs: ['先了解家长的实际顾虑。'],
  referenceIds: [], webSourceIds: ['web-1'] }
const webProvider: WebSearchProvider = { name: 'mock', async search() { return [webHit] } }

test('business searches are forced through internal knowledge first, then use separate external and internal sources', async (t) => {
  const queries: string[] = []
  const { model, calls, requests } = modelFor(({ observations }, turn) => turn <= 2 ? searchWeb
    : { ...webAnswer, referenceIds: [observations[0]!.referenceId] })
  const app = fixture(t, model, { name: 'mock', async search(query) {
    queries.push(query)
    return [webHit, webHit, { ...webHit, url: 'http://localhost' }]
  } })
  app.knowledge.importMarkdown(markdown('team-pricing', '1', '家长嫌贵讲价怎么回',
    '## 课程报价与价格异议\n\n家长嫌贵讲价时，先了解家长的实际顾虑。课程按统一标准报价，不能自行赠课。'))
  const { run } = await (await app.session()).ask('家长嫌贵讲价怎么回，也参考一下市面上教培机构常见做法', true)
  const answer = assertSeparated(run, webReferenceNotice)
  assert.equal(answer.kind, 'answered')
  assert.equal(answer.citations.length, 1)
  assert.equal(answer.citations[0]?.documentId, 'team-pricing')
  assert.deepEqual(answer.webSources, [{ ...webHit, id: 'web-1', siteName: 'example.com' }])
  assert.deepEqual(queries, [searchWeb.query])
  assert.deepEqual(calls.map((call) => call.remainingWebSearches), [1, 1, 0])
  assert.deepEqual(calls[2]?.toolHistory.map((tool) => tool.action), ['search_knowledge', 'search_web'])
  assert.deepEqual(calls[2]?.webObservations, answer.webSources)
  assert.equal(calls[0]?.webSearchEnabled, true)
  assert.match(JSON.stringify(requests[0]?.schema), /search_web.*webSourceIds/u)
  assert.match(run.thinking ?? '', /先查内部资料.*联网检索/su)
  assert.ok(run.trace?.some(({ phase }) => phase === 'searching_web'))
})

test('business keywords force a lookup even with an empty catalog and web-only answers get one correction', async (t) => {
  const { model, calls } = modelFor(({ retryFeedback }, turn) => turn <= 2 ? searchWeb
    : { ...webAnswer, kind: retryFeedback ? 'insufficient' : 'answered' })
  const app = fixture(t, model, webProvider)
  const { run } = await (await app.session()).ask('市面上教培机构做家长转介绍裂变活动通常怎么设计阶梯玩法？', true)
  const answer = assertSeparated(run, webOnlyNotice)
  assert.equal(calls[0]?.businessLookupRequired, false)
  assert.equal(calls[1]?.toolHistory[0]?.action, 'search_knowledge')
  assert.equal(calls.length, 4)
  assert.match(calls[3]?.retryFeedback ?? '', /insufficient/u)
  assert.equal(answer.kind, 'insufficient')
  assert.deepEqual(answer.citations, [])
  assert.equal(answer.webSources?.[0]?.url, webHit.url)
})

test('general questions can search directly, but a second web attempt consumes feedback rather than another search', async (t) => {
  let searches = 0
  const { model, calls } = modelFor(({ retryFeedback }) => retryFeedback
    ? { ...generalResponse, webSourceIds: ['web-1'] } : searchWeb)
  const app = fixture(t, model, { name: 'mock', async search() { searches++; return [webHit] } })
  const { run } = await (await app.session()).ask('火星是什么颜色？', true)
  assert.equal(searches, 1)
  assert.equal(calls[1]?.remainingToolCalls, 2)
  assert.match(calls[2]?.retryFeedback ?? '', /联网搜索次数已用完/u)
  assert.equal(run.answer?.kind, 'conversation')
  assert.deepEqual(run.answer?.notices, [webReferenceNotice])
  assert.equal(run.answer?.webSources?.length, 1)
  assert.ok(!run.text.includes(webReferenceNotice))
})

test('timeout, empty results and transport failure continue with a recorded fallback instead of failing the run', async (t) => {
  for (const failure of [new DOMException('timeout', 'TimeoutError'), new Error('offline'), undefined]) {
    const { model, calls } = modelFor((_input, turn) => turn === 1 ? searchWeb : generalResponse)
    const app = fixture(t, model, { name: 'mock', async search() {
      if (failure) throw failure
      return []
    } })
    const { run } = await (await app.session()).ask('火星是什么颜色？', true)
    assert.equal(run.status, 'completed')
    assert.match(run.thinking ?? '', /外部参考暂不可用，继续使用内部资料/u)
    assert.match(calls[1]?.toolHistory[0]?.note ?? '', /外部参考暂不可用/u)
    assert.equal(run.answer?.webSources, undefined)
    assert.equal(calls[1]?.remainingWebSearches, 0)
  }
})

test('disabled, unavailable and deterministic paths never call search_web', async (t) => {
  let searches = 0
  const provider = { name: 'mock', async search() { searches++; return [] } }
  for (const enabled of [true, false]) {
    const { model, requests } = modelFor((_input, turn) => turn === 1 ? searchWeb : generalResponse)
    const app = fixture(t, model, enabled ? undefined : provider)
    const { run } = await (await app.session()).ask('火星是什么颜色？', enabled)
    assert.equal(run.status, 'completed')
    assert.doesNotMatch(JSON.stringify(requests[0]?.schema), /search_web|webSourceIds/u)
  }
  const { model, calls } = modelFor(() => searchWeb)
  const app = fixture(t, model, provider)
  for (const question of ['你好', '浦东校区线上试听能直接排吗？', '张三退款到账了吗？', '预约试听前要核对什么？', paymentQuestion]) {
    const { run } = await (await app.session()).ask(question, true)
    assert.equal(run.status, 'completed', question)
  }
  assert.equal(calls.length, 0)
  assert.equal(searches, 0)
})

test('invented web IDs, URLs, external notices and source labels cannot reach visible output', async () => {
  for (const [change, cause] of [
    [{ webSourceIds: ['web-2'] }, 'loop:web_source_ids'],
    [{ webSourceIds: [' web-1'] }, 'loop:web_source_ids'],
    [{ title: webHit.url }, 'loop:visible_text_notice'],
    [{ paragraphs: [webReferenceNotice] }, 'loop:visible_text_notice'],
    [{ paragraphs: [webOnlyNotice] }, 'loop:visible_text_notice'],
    [{ followUp: '参见web-1' }, 'loop:visible_text_notice'],
  ] as const) {
    const { model } = modelFor((_input, turn) => turn === 1 ? searchWeb : { ...webAnswer, kind: 'insufficient', ...change })
    const agent = createAcademicAgent({ model, search: () => [], catalog: () => [], webSearch: webProvider })
    await assert.rejects(agent.generate({ runId: randomUUID(), question: '火星是什么颜色？', history: [], webSearch: true },
      () => assert.fail('unsafe text must never stream'), new AbortController().signal), { code: 'INVALID_AGENT_RESULT', cause })
  }
})

test('aborting the parent during a search stops the loop before the fallback turn', async () => {
  const controller = new AbortController()
  const { model, calls } = modelFor(() => searchWeb)
  const agent = createAcademicAgent({ model, search: () => [], catalog: () => [],
    webSearch: { name: 'mock', async search() { controller.abort(); throw new Error('cancelled') } } })
  await assert.rejects(agent.generate({ runId: randomUUID(), question: '火星是什么颜色？', history: [], webSearch: true },
    () => assert.fail('cancelled'), controller.signal), { name: 'AbortError' })
  assert.equal(calls.length, 1)
})

test('a web query copied from memory or history is rejected before search or thinking output', async () => {
  const detail = '个人活动安排只有本地对话可见'
  for (const query of ['查一下 个人活动安排 只有本地对话可见', '上轮私人话题', '联系 13800000000']) {
    let searches = 0
    const { model, calls } = modelFor((_input, turn) => turn === 1 ? { action: 'search_web', query } : generalResponse)
    const agent = createAcademicAgent({ model, search: () => [], catalog: () => [],
      webSearch: { name: 'mock', async search() { searches++; return [] } } })
    let thinking = ''
    await agent.generate({ runId: randomUUID(), question: '火星是什么颜色？', history: [{ question: '上轮私人话题' }],
      personalMemory: { version: 1, items: [{ id: 'private', text: detail, kind: 'fact', scope: '私人' }] },
      webSearch: true }, () => {}, new AbortController().signal, undefined, (text) => { thinking += text })
    assert.equal(searches, 0)
    assert.equal(thinking.includes(query), false)
    assert.match(calls[1]?.toolHistory[0]?.note ?? '', /外部参考暂不可用/u)
  }
})

test('multi-turn continuation keeps active topic keywords searchable while blocking verbatim internal excerpts', async () => {
  const searched: string[] = []
  const { model } = modelFor((_input, turn) => turn === 1
    ? { action: 'search_web', query: '教培机构 家长嫌贵讲价 常见回应' }
    : { ...webAnswer, kind: 'insufficient' })
  const agent = createAcademicAgent({
    model, search: () => [], catalog: () => [],
    webSearch: { name: 'mock', async search(q) { searched.push(q); return [webHit] } },
  })
  const result = await agent.generate({
    runId: randomUUID(),
    question: '再参考一下市面常见做法',
    history: [{ question: '家长嫌贵讲价怎么回', answer: { id: 'a1', kind: 'answered', title: '统一价格口径', steps: ['先共情再说明统一价格。'], citations: [] } }],
    webSearch: true,
  }, () => {}, new AbortController().signal)
  assert.deepEqual(searched, ['教培机构 家长嫌贵讲价 常见回应'])
  assert.equal(result.webSources?.[0]?.url, webHit.url)
})

test('web-enabled loop recovers with one feedback retry when the model calls a tool at remainingToolCalls 0', async () => {
  const { model, calls } = modelFor(({ remainingToolCalls, retryFeedback }) => {
    if (remainingToolCalls > 0) return { action: 'search_knowledge', query: 'no-hit' }
    if (!retryFeedback) return searchWeb
    return { action: 'answer', kind: 'insufficient', title: '暂无相关内部口径', paragraphs: ['当前内部资料暂缺，建议联系校区负责人核实。'],
      referenceIds: [], webSourceIds: null }
  })
  const agent = createAcademicAgent({ model, search: () => [], catalog: () => [], webSearch: webProvider })
  const result = await agent.generate({
    runId: randomUUID(), question: '家长嫌贵讲价怎么回', history: [], webSearch: true,
  }, () => {}, new AbortController().signal)
  assert.equal(result.kind, 'insufficient')
  assert.match(calls.at(-1)?.retryFeedback ?? '', /remainingToolCalls 为 0/u)
})
