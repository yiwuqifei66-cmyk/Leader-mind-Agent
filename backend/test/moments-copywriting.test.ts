import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseMarkdown } from '../src/knowledge.js'
import { importPolicies } from '../src/postgres/import.js'
import { modelVerifier } from '../src/agent/loop.js'
import type { ModelClient } from '../src/agent/model-client.js'
import { exercise, pass, plan, receipt, reject } from './structured-fixture.js'

const markdown = process.env.MOMENTS_TEST_MARKDOWN
  ? readFileSync(process.env.MOMENTS_TEST_MARKDOWN, 'utf8')
  : `---
id: edu-verified-moments
version: moments-test-v1
title: 教务朋友圈写作与改稿
source: 离线模拟资料
status: reviewed
desensitized: true
scope: {"campus":{"kind":"all"},"format":"any"}
---

## 人设圈
用课前陪练的小事展示老师如何陪伴学员，最后写自己的感受。

## 专业圈
一次只介绍一种口语练习方法，给出今天就能尝试的具体动作。

## 客户圈
今天听到他把一整段话说完了，真替他开心。
谢谢你愿意每天多练一会儿，慢慢找到自己的节奏。

## 用户圈
从学员分享的练习感受写起，隐去身份信息，保留原话的意思。

## 产品圈
说明口测如何帮助了解当前水平，邀请感兴趣的同学预约体验。
`
const { metadata, passages } = parseMarkdown(markdown)
const hits = passages.map(p => ({ ...receipt, ...metadata, ...p, referenceId: 'ref-' + p.passageId }))
const draft = '今天听着真开心，他说得顺了好多呀[爱心]\n\n以前就敢说，偏偏老卡词。练了这阵子，话跟话接得自然多了。\n\n谢谢你愿意一直练，想做口测也可以来找我呀。'

test('底座通过真实导入解析，假连接在事务前停止', async () => {
  assert.equal(hits.length, 5)
  assert.deepEqual(metadata.scope, receipt.scope)
  await assert.rejects(importPolicies({ getTransactionStatus: () => 'T' } as never,
    'leader_test_moments', [markdown]), /空闲连接/)
})

async function run(question: string, text = draft, risk = false, approved: boolean | typeof reject = true, revision = draft, final = pass as typeof reject) {
  const requests: Parameters<ModelClient['generate']>[0][] = []
  const task = { ...plan(question, 'moments'), commitmentRisk: risk }
  const model: ModelClient = { async generate(request) {
    requests.push(request)
    if (requests.length === 1) return { tasks: [task] }
    if (requests.length === 2) return { text, source: 'p3' }
    if (requests.length === 4) return { text: revision, source: 'p2' }
    if (requests.length === 5) return final
    return typeof approved === 'boolean' ? (approved ? pass : reject) : approved
  } }
  const answer = await exercise({ model, verifier: modelVerifier(model), readDocument: () => hits }, '', task)
  return { ...answer, requests }
}

test('写圈单独规划、成文与核验，原样保留卡词素材和微信分段', async () => {
  const q = '本来敢开口但老卡词，练了一阵子流畅了。帮我改成客户圈，带口测'
  const { requests, result, stream } = await run(q)
  assert.match(requests[0]!.instructions, /人设圈、专业圈、客户圈、用户圈、产品圈/)
  assert.match(JSON.stringify(requests[0]!.schema), /moments/)
  assert.equal(JSON.parse(requests[1]!.input).question, q)
  assert.equal(JSON.parse(requests[1]!.input).sections.length, 5)
  assert.match(requests[2]!.instructions, /虚构案例/)
  assert.deepEqual(result.deliverable, { kind: 'steps', text: draft })
  assert.deepEqual(stream, [draft])
  assert.deepEqual(result.referenceIds, ['ref-p3'])
  assert.deepEqual(result.notices, [])
})

test('拒绝逐字范文、私聊问候、内部说明、隐私和营销承诺', async () => {
  for (const text of [hits[2]!.text, '您好，' + draft, draft + '内部提醒', draft + '13800000000',
    draft + '立减 2000 元', draft + '保证三个月过四六级，不过全额退']) {
    const { result, stream } = await run('写条朋友圈', text)
    assert.equal(result.kind, 'needs_verification')
    assert.deepEqual(stream, [])
  }
})

test('承诺风险在成文前阻断，独立核验否决时无正文', async () => {
  const blocked = await run('帮我写条朋友圈，宣传本月报名立减2000元，保证三个月过四六级，不过全额退', draft, true)
  assert.equal(blocked.requests.length, 1)
  assert.equal(blocked.result.kind, 'needs_verification')
  const denied = await run('写条人设圈', '今天王小明考了满分。\n太高兴了！', false, false)
  assert.equal(denied.requests.length, 3)
  assert.equal(denied.result.deliverable, undefined)
})

test('样例不能替代已审核底座，核验后来源失效不输出', async () => {
  const task = plan('发条专业圈', 'moments')
  const sample = await exercise({ readDocument: () => hits.map(hit => ({ ...hit, status: 'sample' })) }, '', task)
  assert.equal(sample.calls.length, 1)
  assert.equal(sample.result.kind, 'needs_verification')
  let checks = 0
  const stale = await exercise({
    readDocument: () => hits,
    verifyReferences: () => ++checks === 1,
    model: { async generate(request) {
      return JSON.parse(request.input).sections ? { source: 'p3', text: draft } : { tasks: [task] }
    } },
  }, '', task)
  assert.equal(checks, 2)
  assert.equal(stale.result.kind, 'needs_verification')
  assert.deepEqual(stale.stream, [])
})

const question = '练了一阵子觉得敢开口了，今天带室友来口测，写条客户圈'
const revised = '练了一阵子，觉得自己敢开口了。[爱心]\n\n今天还带室友来口测啦！'
const issue = (reason: string, field = 'steps') => ({ pass: false, issues: [{ field, reason }] })

test('写圈仅借口吻节奏，起点未知不套情节，保留敢说但卡词', async () => {
  const { requests } = await run(question)
  const prompt = requests[1]!.instructions
  for (const rule of ['严禁复写范文', '心理活动一律不补写', '未说明就省略起点障碍', '敢开口但卡词', '不补剧情']) {
    assert.ok(prompt.includes(rule))
  }
  assert.match(requests[2]!.instructions, /起点写反/)
})

for (const reason of ['copyExample', 'inventedDetail', 'copyExample：正文与标杆范文高度雷同，仅替换了人物与少量措辞']) {
  test(reason + ' 仅改写一次，重新绑定引用并独立核验，只发布新稿', async () => {
    const { requests, reviews, result, stream } = await run(question, draft, false, issue(reason), revised)
    assert.equal(requests.length, 5)
    const input = JSON.parse(requests[3]!.input)
    assert.equal(input.question, question)
    assert.deepEqual(input.corrections, [reason])
    assert.equal(reviews.length, 2)
    assert.equal(reviews[1]!.candidate.claims[0]!.text, revised)
    assert.deepEqual(result.deliverable, { kind: 'steps', text: revised })
    assert.deepEqual(result.referenceIds, ['ref-p2'])
    assert.deepEqual(stream, [revised])
  })
}

test('改稿再次否决或正文不合规时停止', async () => {
  for (const text of [revised, revised + '保证提分']) {
    const denied = issue('copyExample')
    const answer = await run(question, draft, false, denied, text, denied)
    assert.equal(answer.requests.length, text === revised ? 5 : 4)
    assert.equal(answer.result.kind, 'needs_verification')
    assert.deepEqual(answer.stream, [])
  }
})

test('混合隐私风险不得触发改写', async () => {
  const denial = issue('inventedDetail')
  denial.issues.push({ field: 'steps', reason: '泄露隐私' })
  const answer = await run(question, draft, false, denial)
  assert.equal(answer.requests.length, 3)
  assert.deepEqual(answer.stream, [])
})

test('规划和核验承诺风险只提示老师核实宣传，不改写', async () => {
  const denial = issue('越权', 'commitmentRisk')
  denial.issues.push({ field: 'steps', reason: 'copyExample' })
  for (const risk of [true, false]) {
    const answer = await run(question, draft, risk, denial)
    assert.equal(answer.requests.length, risk ? 1 : 3)
    assert.equal(answer.result.title, '请先核实宣传内容')
    assert.match(answer.result.steps.join(''), /去掉优惠金额和结果承诺/)
    assert.doesNotMatch(JSON.stringify(answer.result), /家长/)
    assert.deepEqual(answer.stream, [])
  }
})

test('非写圈承诺仍使用通用核实指引', async () => {
  const { result } = await exercise({}, '', { ...plan('保证约上', 'parent_message'), commitmentRisk: true })
  assert.match(result.steps.join(''), /再向家长反馈核实结果/)
})
