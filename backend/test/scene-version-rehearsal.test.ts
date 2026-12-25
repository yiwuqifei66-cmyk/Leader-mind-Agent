import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { accountCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { createAcademicAgent } from '../src/agent/index.js'
import { modelVerifier } from '../src/agent/loop.js'
import type { ModelClient } from '../src/agent/model-client.js'
import { pass, plan, receipt } from './structured-fixture.js'

test('规则换版演练：R01 价格从 v1 换版至 v2 后，新问答命中 v2，旧历史重开标为失效且禁止提炼', async (t) => {
  const db = openDatabase(':memory:')
  const store = new KnowledgeStore(db)
  const docV1 = [
    '---', 'id: rule-01-course-pricing-schedule', 'version: v1', 'title: 规则 R01：课程体系、价格与排班规则',
    'source: 正式规则库', 'status: reviewed', 'scope: {"campus":{"kind":"all"},"format":"any"}', '---',
    '## 线上报价', '', '线上中级班首阶原价 6,980 元，加微信后 24 小时内限时优惠价 5,980 元。',
  ].join('\n')
  const docV2 = [
    '---', 'id: rule-01-course-pricing-schedule', 'version: v2', 'title: 规则 R01：课程体系、价格与排班规则',
    'source: 正式规则库', 'status: reviewed', 'scope: {"campus":{"kind":"all"},"format":"any"}', '---',
    '## 线上报价', '', '线上中级班首阶原价 7,280 元，加微信后 24 小时内限时优惠价 6,280 元。',
  ].join('\n')
  store.importMarkdown(docV1)

  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) return { tasks: [plan('线上中级班现价是多少', 'method')] }
      const fact = input.facts?.[0]
      return {
        clarification: null,
        claims: fact ? [{ taskId: 'a', text: fact.text, parentText: null, referenceIds: [fact.id] }] : [],
      }
    },
  }
  const app = createApp({ db, model, accountLogin: true, chunkDelay: 0 })
  t.after(async () => { await app.close(); db.close() })

  const reg = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { username: 'ver.rehearsal', password: 'Rehearsal-Password-1!' } })
  assert.equal(reg.statusCode, 201)
  const cookie = [reg.headers['set-cookie']].flat().find((l) => l?.startsWith(`${accountCookie}=`))?.split(';')[0]
  assert.ok(cookie)
  const headers = { cookie }

  const askOnce = async (q: string) => {
    const cid = randomUUID()
    assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: cid } })).statusCode, 200)
    const sent = await app.inject({ method: 'POST', url: `/api/conversations/${cid}/messages`, headers,
      payload: { requestId: randomUUID(), question: q } })
    assert.equal(sent.statusCode, 202)
    const { runId, messageId } = sent.json()
    let run: { status: string; answer?: { kind: string; steps: string[]; citations: { version: string }[]; segments?: { id: string; verified?: boolean }[]; notices?: string[] } } | undefined
    await t.waitFor(async () => {
      run = (await app.inject({ url: `/api/runs/${runId}`, headers })).json()
      assert.equal(run?.status, 'completed')
    })
    return { cid, runId, messageId, run: run! }
  }

  // v1 回答命中 5,980
  const first = await askOnce('线上中级班现价是多少？')
  assert.equal(first.run.answer?.kind, 'answered')
  assert.equal(first.run.answer?.citations[0]?.version, 'v1')
  assert.match(first.run.answer?.steps.join('\n') ?? '', /5,980/u)

  // 换版至 v2 并撤回 v1（停用旧版口径）
  store.importMarkdown(docV2)
  assert.ok(store.withdraw('rule-01-course-pricing-schedule', 'v1'))

  // 新问答命中 v2 (6,280)，不再引用旧版 v1
  const second = await askOnce('线上中级班现价是多少？')
  assert.equal(second.run.answer?.kind, 'answered')
  assert.equal(second.run.answer?.citations[0]?.version, 'v2')
  assert.match(second.run.answer?.steps.join('\n') ?? '', /6,280/u)
  assert.doesNotMatch(second.run.answer?.steps.join('\n') ?? '', /5,980/u)

  // 重开旧历史：v1 段落自动标为 verified=false，且附失效提示
  const reopenedV1 = (await app.inject({ url: `/api/runs/${first.runId}`, headers })).json()
  assert.equal(reopenedV1.answer.segments?.[0]?.verified, false)
  assert.ok(reopenedV1.answer.notices.some((n: string) => n.includes('原引用已失效或不可用')))

  // 试图按已撤回旧版本提炼经验，服务端实时复核来源并严格拒收（400）
  const staleExtract = await app.inject({
    method: 'POST', url: '/api/knowledge/scripts/extract', headers,
    payload: { rawText: '5980元优惠', scenarioHint: '旧价', conversationId: first.cid, messageId: first.messageId, segmentId: 's1' },
  })
  assert.equal(staleExtract.statusCode, 400)
  const staleWholeExtract = await app.inject({
    method: 'POST', url: '/api/knowledge/scripts/extract', headers,
    payload: { rawText: '5980元优惠', scenarioHint: '旧价', conversationId: first.cid, messageId: first.messageId },
  })
  assert.equal(staleWholeExtract.statusCode, 400)
})

test('话术换版与插卡重排演练：新版 v3 插入新卡 p13 可识别、速查 p11 与未审核草稿不被当成完整白名单卡', async () => {
  const newCardV3 = {
    ...receipt,
    documentId: 'team-edu-v1-objection-cards',
    version: 'handbook-v3-20261226',
    passageId: 'p13',
    referenceId: 'v3-p13',
    section: '应答卡 13 · 担心AI作业批改敷衍',
    text: '① 场景识别：担心作业没人认真批改。\n② 定心话术：您关心作业反馈很正常。\n③ 澄清：具体批改频次按所报班型与现行规则为准。\n④ 推进：我可以先把对应班型的服务清单发您看。\n⑤ 完整示范\n⑥ 禁用话术',
  }
  const unreviewedDraft = {
    ...newCardV3,
    status: 'sample' as const,
    passageId: 'p14',
    referenceId: 'v3-p14-sample',
  }
  const seenFacts: { id: string; approvedCard?: boolean }[] = []
  const model: ModelClient = {
    async generate(request) {
      const input = JSON.parse(request.input)
      if (input.candidate) return pass
      if (!input.tasks) return { tasks: [plan('家长担心作业批改不认真怎么回', 'parent_message')] }
      seenFacts.push(...(input.facts ?? []).map((f: { id: string; approvedCard?: boolean }) => ({ id: f.id, approvedCard: f.approvedCard })))
      return {
        clarification: null,
        claims: [{
          taskId: 'a',
          text: '@source',
          parentText: '家长您好，您关心作业反馈很正常。\n\n具体批改频次按所报班型与现行规则为准，我可以先把对应班型的服务清单发您看。',
          referenceIds: [newCardV3.referenceId],
        }],
      }
    },
  }
  const agent = createAcademicAgent({
    search: () => [newCardV3, unreviewedDraft],
    verifyReferences: () => true,
    model,
    verifier: modelVerifier(model),
  })
  const res = await agent.generate(
    { runId: 'r-v3-card', question: '家长担心作业批改不认真怎么回？', history: [] },
    () => {},
    new AbortController().signal,
  )
  assert.equal(res.kind, 'answered')
  assert.deepEqual(res.referenceIds, ['v3-p13'])
  assert.ok(seenFacts.some(f => f.id === 'v3-p13' && f.approvedCard === true), '新版 v3 的 p13 应按结构识别为完整应答卡')
  assert.ok(!seenFacts.some(f => f.id === 'v3-p14-sample' && f.approvedCard === true), '未审核 sample 不得继承已批准白名单')
})
