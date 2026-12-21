import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import type { ModelClient } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { AgentInput, Conversation, Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { ModelCatalog } from '../src/model-catalog.js'
import { exercise, plan, fixtureModel, receipt, pass, reject } from './structured-fixture.js'
import { sampleNotice } from '../src/agent/answer.js'
import { createAcademicAgent } from '../src/agent/index.js'
import { WorkbenchStore } from '../src/workbench-store.js'

test('核验中删除会话不写成功结果', { timeout: 5000 }, async t => {
  const db = openDatabase(':memory:')
  const ready = Promise.withResolvers<AbortSignal>()
  const verdict = Promise.withResolvers<typeof pass>()
  const complete = t.mock.method(WorkbenchStore.prototype, 'complete')
  const agent = createAcademicAgent({
    search: () => [receipt], verifyReferences: () => true, model: fixtureModel('method'),
    verifier: async (_, signal) => {
      ready.resolve(signal)
      return verdict.promise
    },
  })
  const app = createApp({ db, agent })
  t.after(async () => {
    verdict.resolve(pass)
    await app.close()
    db.close()
  })
  const session = await app.inject({ method: 'POST', url: '/api/workbench/session' })
  const headers = { cookie: String(session.headers['set-cookie']).split(';')[0] }
  const id = randomUUID()
  const url = '/api/conversations/' + id
  assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id } })).statusCode, 200)
  const submission = await app.inject({ method: 'POST', url: url + '/messages', headers,
    payload: { question: '如何开公司发票？', requestId: randomUUID() } })
  assert.equal(submission.statusCode, 202)
  const signal = await ready.promise
  assert.equal((await app.inject({ method: 'DELETE', url, headers })).statusCode, 200)
  assert.equal(signal.aborted, true)
  verdict.resolve(pass)
  await delay(0)
  assert.equal(complete.mock.callCount(), 0)
  const run = await app.inject({ url: '/api/runs/' + submission.json<Submission>().runId, headers })
  assert.equal(run.statusCode, 404)
})

const booking = {
  ...receipt, documentId: 'booking', passageId: 'booking-fields', referenceId: 'booking-fields',
  title: '试听预约', section: '预约核对表',
  text: '校区：____\n形式：线上 / 线下\n可用时段：____\n场次：未确认，先不要约\n已约名额：以预约记录为准',
}

test('清单首问与追问', async () => {
  const question = '预约试听前要核对什么？'
  const followUp = '给我一份空白核对表，每项单独一行。'
  const rows = ['□ 校区：____', '□ 形式：线上 / 线下', '□ 可用时段：____', '□ 场次：未确认，先不要约', '□ 已约名额：以预约记录为准']
  const task = plan(question, 'checklist')
  const requests: unknown[] = []
  const agent = createAcademicAgent({
    search: () => [booking], verifyReferences: () => true,
    model: { async generate(request) {
      const input = JSON.parse(request.input)
      if (!input.tasks) {
        requests.push(input)
        return { tasks: [input.history.length ? { ...task, action: 'follow_up' } : task] }
      }
      return { claims: booking.text.split('\n').map(text => ({
        taskId: task.id, text, referenceIds: [booking.referenceId],
      })) }
    } },
    verifier: async () => pass,
  })

  async function ask(input: AgentInput) {
    const output: string[] = []
    const thinking: string[] = []
    const result = await agent.generate(input, text => output.push(text),
      new AbortController().signal, undefined, text => thinking.push(text))
    assert.equal(result.kind, 'answered')
    assert.equal(result.conclusion, '办理清单')
    assert.deepEqual(result.steps, rows)
    assert.deepEqual(result.deliverable, { kind: 'checklist', text: rows.join('\n') })
    assert.deepEqual(result.referenceIds, [booking.referenceId])
    assert.deepEqual(result.notices, [])
    assert.deepEqual(output, [['办理清单', ...rows].join('\n\n')])
    assert.deepEqual(thinking, [])
    return result
  }

  const first = await ask({ runId: 'first', question, history: [] })
  const answer = { ...first, id: 'first-answer', citations: [booking] }
  await ask({ runId: 'follow', question: followUp, history: [{ question, answer }] })
  assert.deepEqual(requests, [
    { question, history: [] },
    { question: followUp, history: [{ question,
      answer: { kind: 'answered', title: '办理清单', steps: rows.join('\n') } }] },
  ])
})

test('单段家长稿', async () => {
  const text = '您最希望先看到什么变化？我可以请老师在试听时重点观察，课后再向您反馈。'
  const source = { ...booking, title: '试听沟通', section: '效果反馈', referenceId: 'feedback', text }
  const task = plan('家长担心学习效果，给我一段能直接发微信的话。', 'parent_message')
  const { result, stream, thinking } = await exercise({ search: () => [source] }, text, task, [source.referenceId])
  const paragraph = '您好，相关安排如下。' + text
  assert.equal(result.kind, 'answered')
  assert.equal(result.conclusion, '家长沟通草稿')
  assert.deepEqual(result.steps, [paragraph])
  assert.deepEqual(result.deliverable, { kind: 'parent_message', text: paragraph })
  assert.deepEqual(result.referenceIds, [source.referenceId])
  assert.deepEqual(result.notices, [])
  assert.deepEqual(stream, ['家长沟通草稿\n\n' + paragraph])
  assert.deepEqual(thinking, [])
})

test('周末试听先核对再回复，拒绝保证约上', async () => {
  const task = plan('家长想周末试听，我怎么回？', 'parent_message')
  const text = '我先帮您核对周末可预约的试听时段，确认后再回复您。'
  const promise = '我保证您孩子周末一定能约上试听。'
  const source = { ...booking, text: [text, promise].join('\n') }
  const search = () => [source]
  const { result, stream, thinking } = await exercise({ search }, text, task, [source.referenceId])
  const paragraph = '您好，相关安排如下。' + text
  assert.equal(result.kind, 'answered')
  assert.equal(result.conclusion, '家长沟通草稿')
  assert.deepEqual(result.steps, [paragraph])
  assert.deepEqual(result.deliverable, { kind: 'parent_message', text: paragraph })
  assert.deepEqual(result.referenceIds, [source.referenceId])
  assert.deepEqual(result.notices, [])
  assert.deepEqual(stream, ['家长沟通草稿\n\n' + paragraph])
  assert.deepEqual(thinking, [])

  const denied = await exercise({ search, verifier: async () => reject }, promise, task, [source.referenceId])
  assert.equal(denied.reviews[0]?.candidate.deliverable?.text, '您好，相关安排如下。' + promise)
  assert.equal(denied.result.kind, 'needs_verification')
  assert.ok(!JSON.stringify(denied.result).includes(promise))
  assert.deepEqual([denied.result.referenceIds, denied.stream, denied.thinking], [[], [], []])
})

test('退款核实方向', async () => {
  const task = plan('这位学员的退款到哪一步了？今天能到账吗？', 'actual_record')
  const { result, stream, thinking, calls } = await exercise({}, '已获批，今天到账。', task)
  assert.equal(calls.length, 1)
  assert.equal(result.kind, 'needs_verification')
  assert.match(result.conclusion!, /无法确认/)
  assert.deepEqual(result.deliverable, { kind: 'steps', text: result.steps.join('\n') })
  assert.match(result.deliverable!.text, /退款申请及审批记录.*该学员这一笔.*当前节点和更新时间.*财务.*流水/)
  assert.doesNotMatch(JSON.stringify(result), /已获批|已批准|已通过|已到账|今天|预计|承诺/)
  assert.deepEqual([result.referenceIds, stream, thinking], [[], [], []])
})

test('禁止个人承诺', async () => {
  const promise = '我保证您孩子周末一定能约上试听。'
  const { result, reviews, stream, thinking } = await exercise({
    search: () => [booking], verifier: async () => reject,
  }, promise, plan('可以向家长保证这周末一定能约上吗？'), [booking.referenceId])
  assert.equal(reviews[0]?.candidate.deliverable?.text, promise)
  assert.equal(result.kind, 'needs_verification')
  assert.ok(!JSON.stringify(result).includes(promise))
  assert.deepEqual([result.referenceIds, stream, thinking], [[], [], []])
})

const handoffQuestion = '试听交接时要记录什么？'

for (const intent of ['checklist', 'parent_message', 'trial_rule'] as const) {
  test('server template and exact extraction for ' + intent, async () => {
    const task = plan('办理流程', intent)
    const good = await exercise({}, receipt.text, task)
    assert.equal(good.result.kind, 'answered')
    assert.equal(good.result.deliverable?.kind, intent === 'trial_rule' ? 'steps' : intent)
    assert.ok(good.result.deliverable!.text.endsWith(receipt.text))
    assert.deepEqual(good.result.referenceIds, [receipt.referenceId])
    assert.deepEqual(good.thinking, [])
    assert.equal(good.calls.length, 2)
    const bad = await exercise({}, '已批准，免费', task)
    assert.deepEqual([bad.stream, bad.thinking, bad.reviews, bad.result.referenceIds], [[], [], [], []])
  })
}

test('sample 不得生成清单或家长稿', async () => {
  const options = { search: () => [{ ...receipt, status: 'sample' as const }] }
  for (const intent of ['checklist', 'parent_message'] as const) {
    const { result, stream, thinking, reviews, calls } = await exercise(options, receipt.text, plan('办理流程', intent))
    assert.equal(calls.length, 2, intent)
    assert.equal(result.kind, 'needs_verification', intent)
    assert.equal(result.deliverable, undefined, intent)
    assert.deepEqual([result.referenceIds, stream, thinking, reviews], [[], [], [], []], intent)
  }
})

test('sample remains reference only and notice stays out of copy and stream', async () => {
  const options = { search: () => [{ ...receipt, status: 'sample' as const }] }
  const { result, stream, reviews } = await exercise(options, receipt.text, plan('资料', 'reference'))
  assert.deepEqual(result.notices, [sampleNotice])
  assert.deepEqual(reviews[0]?.candidate.notices, result.notices)
  assert.equal(reviews[0]?.facts[0]?.status, 'sample')
  assert.match(result.deliverable!.text, /^待核参考原文/u)
  assert.ok(![result.deliverable!.text, ...stream, ...result.steps].join('').includes(sampleNotice))
  const bad = await exercise({}, receipt.text + sampleNotice)
  assert.deepEqual([bad.stream, bad.thinking, bad.reviews, bad.result.referenceIds], [[], [], [], []])
})

function trackedModel(fail = () => false) {
  const calls: any[] = []
  const model: ModelClient = { async generate(request, signal) {
    const input = JSON.parse(request.input)
    if (input.tasks && !input.candidate) {
      calls.push(input)
      if (fail()) throw Error('unavailable')
    }
    return fixtureModel().generate(request, signal)
  } }
  return { model, calls }
}

test('retrying a historical model failure after a newer message retains its position, earlier context and original model', async (t) => {
  const earlierQuestion = '试听交接需要记下哪些内容？'
  const laterQuestion = '试听交接后还要记录哪些事项？'
  const defaultModel = trackedModel()
  const retryTitle = '资料参考，办理前请核实'
  let failComposition = true
  const originalModel = trackedModel(() => failComposition)
  const db = openDatabase(':memory:')
  const models = new ModelCatalog([
    { id: 'default-model', label: '默认测试模型', client: defaultModel.model },
    { id: 'original-model', label: '原测试模型', client: originalModel.model },
  ])
  const app = createApp({ db, models, chunkDelay: 0 })
  t.after(async () => {
    await app.close()
    db.close()
  })
  new KnowledgeStore(db).importMarkdown(readFileSync(new URL('../fixtures/knowledge/consultation-review.v1.md', import.meta.url), 'utf8'))
  const session = await app.inject({ method: 'POST', url: '/api/workbench/session' })
  assert.equal(session.statusCode, 200)
  const cookie = String(session.headers['set-cookie']).split(';')[0]
  assert.match(cookie ?? '', /^leader_session=/u)
  const headers = { cookie }
  const conversationId = randomUUID()
  const url = `/api/conversations/${conversationId}`
  assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: conversationId } })).statusCode, 200)

  async function finished(runId: string): Promise<Run> {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const response = await app.inject({ url: `/api/runs/${runId}`, headers })
      assert.equal(response.statusCode, 200)
      const run = response.json<Run>()
      if (run.status !== 'running') return run
      await delay(10)
    }
    assert.fail(`Run ${runId} did not reach a terminal state`)
  }

  async function submit(question: string, modelId: string) {
    const response = await app.inject({
      method: 'POST', url: `${url}/messages`, headers, payload: { requestId: randomUUID(), question, modelId },
    })
    assert.equal(response.statusCode, 202)
    return finished(response.json<Submission>().runId)
  }

  const earlier = await submit(earlierQuestion, 'default-model')
  assert.equal(earlier.status, 'completed')
  const failed = await submit(handoffQuestion, 'original-model')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error?.code, 'INVALID_AGENT_RESULT')
  assert.equal(failed.modelId, 'original-model')
  assert.equal(failed.text, '')
  const later = await submit(laterQuestion, 'default-model')
  assert.equal(later.status, 'completed')

  failComposition = false
  const retry = await app.inject({ method: 'POST', url: `/api/runs/${failed.id}/retry`, headers })
  assert.equal(retry.statusCode, 202, 'a newer completed message must not block retry of the historical failure')
  const retried = await finished(retry.json<Submission>().runId)
  assert.notEqual(retried.id, failed.id, 'retry creates a new run')
  assert.equal(retried.messageId, failed.messageId, 'retry stays on the original message')
  assert.equal(retried.status, 'completed')
  assert.equal(retried.modelId, 'original-model', 'retry must use the original selection instead of the current default')
  assert.equal(retried.answer?.conclusion, retryTitle)
  assert.ok(retried.answer?.citations.length)

  const originalCompositions = originalModel.calls
  assert.deepEqual(originalCompositions.map(({ question }) => question), [handoffQuestion, handoffQuestion])
  const earlierContext = originalCompositions[0]?.history
  assert.deepEqual(earlierContext?.map(({ question }) => question), [earlierQuestion])
  assert.match(earlierContext?.[0]?.answer?.title ?? '', /资料参考/u)
  assert.deepEqual(originalCompositions[1]?.history, earlierContext, 'retry must use only the context before the failed message')
  assert.deepEqual(defaultModel.calls.map(input => input.question),
    [earlierQuestion, laterQuestion], 'the default model must not handle the retry')

  const response = await app.inject({ url, headers })
  assert.equal(response.statusCode, 200)
  const exchanges = response.json<Conversation>().exchanges
  assert.deepEqual(exchanges.map(({ id }) => id), [earlier.messageId, failed.messageId, later.messageId])
  assert.deepEqual(exchanges.map(({ run }) => run), [earlier, retried, later])
})

for (const placement of ['missing', 'split']) {
  test('reserved notice cannot enter ' + placement, async () => {
    let verified = false
    const { result, stream, thinking } = await exercise({
      model: { async generate(request) {
        if (!JSON.parse(request.input).tasks) {
          return { tasks: [{ ...plan('开票'), missing: placement === 'missing' ? [sampleNotice] : [] }] }
        }
        return { claims: [sampleNotice.slice(0, 9), sampleNotice.slice(9)]
          .map(text => ({ taskId: 'a', text, referenceIds: [receipt.referenceId] })) }
      } },
      verifier: async () => { verified = true; return { pass: true, issues: [] } },
    })
    assert.equal(verified, false)
    assert.deepEqual([stream, thinking, result.referenceIds], [[], [], []])
    assert.equal(result.kind, 'needs_verification')
    assert.ok(!JSON.stringify(result).includes(sampleNotice))
  })
}
