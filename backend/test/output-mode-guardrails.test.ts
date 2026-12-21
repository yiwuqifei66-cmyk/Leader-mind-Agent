import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import type { ModelClient } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { Conversation, Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { ModelCatalog } from '../src/model-catalog.js'
import { exercise, plan, fixtureModel, receipt } from './structured-fixture.js'
import { sampleNotice } from '../src/agent/answer.js'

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
