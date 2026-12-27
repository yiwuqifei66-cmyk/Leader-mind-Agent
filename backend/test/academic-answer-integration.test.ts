import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import Fastify from 'fastify'
import { RequestError, type Answer } from '../src/contracts.js'
import { renderAnswerForWorkbench, type AcademicAnswerRunner } from '../src/integration/academic-answer.js'
import { parseGrants, registerAcademicAnswerRoute } from '../src/integration/routes.js'

const token = 'a'.repeat(48)
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const baseGrant = {
  clientId: 'workbench-a1',
  tokenSha256: sha256(token),
  actions: ['list', 'search', 'read', 'answer'],
  documents: [{ documentId: 'rule-01-course-pricing-schedule', version: 'v1.0-formal' }],
}

const sampleAnswer: Answer = {
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'answered',
  title: '竞品对比与砍价沟通',
  conclusion: '先共情并说明核实边界',
  deliverable: {
    kind: 'parent_message',
    text: '家长您好，多对比几家是很正常的[爱心]。额外折扣我这边不能私下承诺，我先帮您核对一下目前有没有适用政策。',
  },
  steps: ['家长您好，多对比几家是很正常的[爱心]。额外折扣我这边不能私下承诺，我先帮您核对一下目前有没有适用政策。'],
  citations: [{
    documentId: 'team-edu-v1-objection-cards',
    version: 'v1.0-formal',
    passageId: 'p10',
    title: '异议应答卡集合',
    section: '异议应答卡 10 · 竞品对比与砍价',
    status: 'reviewed',
    category: 'leader_script',
    canonicalTitle: '话术 S01',
    canonicalSection: '异议应答卡 10 · 竞品对比与砍价',
  }],
  notices: ['以上含经验话术，办理事项以适用的现行制度为准。'],
}

test('parseGrants accepts answer action and registerAcademicAnswerRoute enforces auth, schema and error mapping', async t => {
  const logs: unknown[] = []
  const captured: { question: string; historyCount: number; docCount: number }[] = []
  let mode: 'ok' | 'timeout' | 'stale' | 'quota' | 'upstream' = 'ok'

  const runner: AcademicAnswerRunner = async (input, documents, signal) => {
    assert.equal(signal.aborted, false)
    captured.push({ question: input.question, historyCount: input.history?.length ?? 0, docCount: documents.length })
    if (mode === 'timeout') throw new RequestError(504, 'AGENT_TIMEOUT', '教务模型响应超时。')
    if (mode === 'stale') throw new RequestError(409, 'WIKI_CHANGED', '资料版本已变化。')
    if (mode === 'quota') throw new RequestError(402, 'MODEL_QUOTA_EXCEEDED', '模型余额不足。')
    if (mode === 'upstream') throw new RequestError(502, 'MODEL_UPSTREAM_ERROR', '上游模型异常。')
    return {
      runId: '00000000-0000-4000-8000-000000000002',
      modelId: 'deepseek-v4.1-flash-1214',
      answer: sampleAnswer,
      renderedText: renderAnswerForWorkbench(sampleAnswer, input.question),
    }
  }

  const readOnlyToken = 'b'.repeat(48)
  const grants = parseGrants(JSON.stringify([
    baseGrant,
    { clientId: 'read-only', tokenSha256: sha256(readOnlyToken), actions: ['search', 'read'], documents: baseGrant.documents },
  ]))
  const app = Fastify()
  registerAcademicAnswerRoute(app, grants, runner, event => logs.push(event))
  t.after(() => app.close())

  // 401 without token
  const unauth = await app.inject({
    method: 'POST', url: '/api/integration/v1/academic/answer',
    payload: { question: '家长嫌贵怎么办？' },
  })
  assert.equal(unauth.statusCode, 401)

  // 403 for read-only token
  const forbidden = await app.inject({
    method: 'POST', url: '/api/integration/v1/academic/answer',
    headers: { authorization: `Bearer ${readOnlyToken}` },
    payload: { question: '家长嫌贵怎么办？' },
  })
  assert.equal(forbidden.statusCode, 403)

  // 400 for extra fields / self-asserted role or documents
  const badField = await app.inject({
    method: 'POST', url: '/api/integration/v1/academic/answer',
    headers: { authorization: `Bearer ${token}` },
    payload: { question: '家长嫌贵怎么办？', documents: ['all'] },
  })
  assert.equal(badField.statusCode, 400)

  // 200 success with history
  const ok = await app.inject({
    method: 'POST', url: '/api/integration/v1/academic/answer',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      question: '家长拿竞品对比并砍价怎么回？',
      history: [{ question: '上一轮', answer: sampleAnswer }],
      webSearch: false,
    },
  })
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.headers['cache-control'], 'no-store')
  const body = ok.json()
  assert.equal(body.modelId, 'deepseek-v4.1-flash-1214')
  assert.equal(body.answer.kind, 'answered')
  assert.match(body.renderedText, /多对比几家/)
  assert.match(body.renderedText, /话术 S01 · 异议应答卡 10 · 竞品对比与砍价/)
  assert.doesNotMatch(body.renderedText, /team-edu-v1-objection-cards|p10|v1\.0-formal/)
  assert.deepEqual(captured, [{ question: '家长拿竞品对比并砍价怎么回？', historyCount: 1, docCount: 1 }])

  // Error mappings preserve 14eb0ff precision
  for (const [nextMode, expectedStatus, expectedCode] of [
    ['timeout', 504, 'AGENT_TIMEOUT'],
    ['stale', 409, 'STALE_REFERENCE'],
    ['quota', 402, 'MODEL_QUOTA_EXCEEDED'],
    ['upstream', 502, 'MODEL_UPSTREAM_ERROR'],
  ] as const) {
    mode = nextMode
    const res = await app.inject({
      method: 'POST', url: '/api/integration/v1/academic/answer',
      headers: { authorization: `Bearer ${token}` },
      payload: { question: '测试错误分类' },
    })
    assert.equal(res.statusCode, expectedStatus)
    assert.equal(res.json().code, expectedCode)
  }
  assert.ok(logs.length >= 6)
})

test('renderAnswerForWorkbench preserves strict length rewrite, segmented audiences and verification guidance', () => {
  const shortRewrite: Answer = {
    id: '00000000-0000-4000-8000-000000000010',
    kind: 'answered',
    title: '停推收尾',
    deliverable: { kind: 'parent_message', text: '好的家长，理解您的考虑，咱先不聊续班了，之后有需要随时找我。' },
    steps: ['好的家长，理解您的考虑，咱先不聊续班了，之后有需要随时找我。'],
    citations: sampleAnswer.citations,
  }
  const renderedShort = renderAnswerForWorkbench(shortRewrite, '改到50字以内，不要继续推销')
  assert.equal(renderedShort, shortRewrite.deliverable!.text)
  assert.ok([...renderedShort].length <= 50)

  const segmented: Answer = {
    id: '00000000-0000-4000-8000-000000000011',
    kind: 'answered',
    title: '双收信人',
    steps: ['家长段', '学员段'],
    segments: [
      { id: 's1', audience: 'parent', sourceKind: 'internal_policy', text: '家长您好，先核对班型。', verified: true },
      { id: 's2', audience: 'student', sourceKind: 'internal_policy', text: '同学你好，记得准备口测。', verified: true },
    ],
    citations: [],
  }
  const renderedSeg = renderAnswerForWorkbench(segmented, '分别给家长和学员写回复')
  assert.match(renderedSeg, /【家长回复 · 公司依据】/)
  assert.match(renderedSeg, /【学员回复 · 公司依据】/)

  const verifyAnswer: Answer = {
    id: '00000000-0000-4000-8000-000000000012',
    kind: 'needs_verification',
    title: '当前依据不足，暂时无法确认',
    conclusion: '无法查询具体学员退款进度。',
    steps: ['请前往业务系统核对退款申请单审批节点与财务流水。'],
    followUp: '核对财务流水与审批记录后回复家长。',
    citations: [],
  }
  const renderedVerify = renderAnswerForWorkbench(verifyAnswer, '查一下李明退款进度')
  assert.match(renderedVerify, /无法查询具体学员退款进度/)
  assert.match(renderedVerify, /人工核实方向：核对财务流水与审批记录后回复家长。/)
})
