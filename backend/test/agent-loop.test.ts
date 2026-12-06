import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createAcademicAgent } from '../src/agent/index.js'
import { ModelOutputError, type ModelClient } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { Run, Submission } from '../src/contracts.js'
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
  question: string
  recentHistory: { question: string; answer: string }[]
  catalog: KnowledgeCatalogEntry[]
  observations: { referenceId: string; documentId: string; version: string; title: string; section: string; excerpt: string }[]
  remainingToolCalls: number
}

function modelFor(choose: (input: LoopInput, turn: number, signal: AbortSignal) => unknown) {
  const calls: LoopInput[] = []
  const model: ModelClient = {
    async generate(request, signal) {
      assert.ok(Array.isArray(request.schema.required) && request.schema.required.includes('action'))
      const input = JSON.parse(request.input) as LoopInput
      calls.push(input)
      return choose(input, calls.length, signal)
    },
  }
  return { model, calls }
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

function fixture(t: TestContext, model: ModelClient) {
  const db = openDatabase(':memory:')
  const app = createApp({ db, model, chunkDelay: 0 })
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
      async ask(question: string) {
        const submission = await app.inject({
          method: 'POST', url: `${url}/messages`, headers, payload: { requestId: randomUUID(), question },
        })
        assert.equal(submission.statusCode, 202)
        const runUrl = `/api/runs/${submission.json<Submission>().runId}`
        const events = await app.inject({ url: `${runUrl}/events`, headers })
        assert.equal(events.statusCode, 200)
        const response = await app.inject({ url: runUrl, headers })
        assert.equal(response.statusCode, 200)
        return { run: response.json<Run>(), events: events.body }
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

test('moments writing requests use the catalog for an answer or a sourced clarification', async (t) => {
  const quickOptions = ['人设圈', '专业圈', '客户圈', '产品圈'].map((label, index) => ({
    id: `moments-type-${index + 1}`, label, fill: `写一条${label}文案`,
  }))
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
      : { action: 'clarify', title: '先选朋友圈类型', paragraphs: ['资料里有四种朋友圈写法。'],
        followUp: '你想发哪一类朋友圈？', clarifications: quickOptions, referenceIds }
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
  assert.equal(secondAnswer.kind, 'needs_more_info')
  assert.equal(secondAnswer.followUp, '你想发哪一类朋友圈？')
  assert.deepEqual(secondAnswer.clarifications, quickOptions)
  assert.equal(secondAnswer.citations[0]?.documentId, momentsId)
  assert.ok(app.references(second.run.id).some(({ referenceId, published }) =>
    referenceId === calls[3]?.observations[0]?.referenceId && published === 1))

  assert.deepEqual(calls.map(({ question }) => question), [firstQuestion, firstQuestion, secondQuestion, secondQuestion])
  for (const { catalog } of calls) {
    assert.deepEqual(catalog, [{
      documentId: momentsId, version: '1', title: momentsTitle, sections: [momentsSection, '发布前复核'],
      status: 'sample', visibility: 'team',
    }])
    assert.ok(!JSON.stringify(catalog).includes(momentsText))
  }
})

test('a search miss leads to a document read, and a repeated hit retains the original reference', async (t) => {
  const { model, calls } = modelFor(({ catalog, observations }, turn) => {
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
  const { run } = await (await app.session()).ask('怎样用课堂观察写社交平台内容？')
  assert.equal(assertSeparated(run, sampleNotice).citations.length, 1)
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 2, 1, 0])
  assert.deepEqual(calls[3]?.observations, calls[2]?.observations)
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

test('invalid structured model output falls back without streaming model content', async (t) => {
  const { model, calls } = modelFor(() => { throw new ModelOutputError('Invalid test response') })
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run } = await (await app.session()).ask('为什么火星有两颗卫星？')
  assert.equal(run.status, 'completed')
  assert.equal(calls.length, 1)
  assert.deepEqual(run.answer?.citations, [])
  assert.doesNotMatch(run.text, /Invalid test response/u)
})

test('an attempted fourth tool call falls back without performing it', async (t) => {
  const queries = ['quartzspaceship', 'seaglassunicorn', 'marmalonboot', '班级课堂观察故事']
  const { model, calls } = modelFor((_input, turn) => ({ action: 'search_knowledge', query: queries[turn - 1] }))
  const app = fixture(t, model)
  moments(app.knowledge)
  const { run } = await (await app.session()).ask('分享稿怎么开头？')
  assert.equal(run.status, 'completed')
  assert.deepEqual(calls.map(({ remainingToolCalls }) => remainingToolCalls), [3, 2, 1, 0])
  assert.deepEqual(run.answer?.citations, [])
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
