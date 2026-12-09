import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentInput } from '../src/contracts.js'
import { createAcademicAgent } from '../src/agent/index.js'
import type { SearchMatch } from '../src/agent/retrieval.js'

test('composition retains only memory changes that survive in the final answer', async () => {
  const question = '项目开工要核对什么？'
  const fact = '我长期负责开工复核。'
  const memory: AgentInput['personalMemory'] = { version: 1, items: [
    { id: 'background', text: fact, kind: 'fact', scope: '开工' },
    { id: 'conclusion', text: '先讲结论', kind: 'preference', scope: '开工' },
  ] }
  const paragraph = '开工前核对交付物和负责人。'
  const agent = createAcademicAgent({ search: () => [{ ...personal, documentId: 'linked-team.kickoff',
    title: '项目开工模板', section: '开工核对', text: paragraph }],
    chunkDelay: 0, model: { async generate(request) {
      assert.equal(request.reasoningEffort, 'medium')
      assert.match(request.input, /长期负责开工复核/u)
      return { title: '结论 · 先核对交付要求', paragraphs: [paragraph] }
    } } })
  const result = await agent.generate({ runId: 'test-compose-memory', question, personalMemory: memory, history: [] },
    () => {}, signal)
  assert.equal(result.deliverable?.text, paragraph)
  assert.deepEqual(result.usedMemoryIds, ['conclusion'])
})

const signal = new AbortController().signal
const team: SearchMatch = {
  documentId: 'team-booking', version: '1', passageId: 'p1', referenceId: 'team-ref',
  title: '正式试听审批', section: '试听预约', source: '合成教务资料', status: 'reviewed', visibility: 'team',
  scope: { campus: { kind: 'specific', names: ['武汉校区'] }, format: 'online' },
  text: '审批通过后方可安排试听。',
}
const personal: SearchMatch = {
  documentId: 'personal-trial', version: '1', passageId: 'p1', referenceId: 'personal-ref',
  title: '我的试听跟进清单', section: '试听预约准备', source: '合成上传文件', status: 'sample',
  visibility: 'personal', text: '下次试听前，记录学员想练习的话题。',
}

async function ask(question: string, matches: SearchMatch[], personalMemory?: AgentInput['personalMemory']) {
  const agent = createAcademicAgent({ search: () => matches, chunkDelay: 0 })
  let streamed = ''
  const result = await agent.generate({ runId: 'test-run', question, history: [], personalMemory },
    (text) => { streamed += text }, signal)
  return { ...result, streamed }
}

test('private knowledge can support preparation, even though it cannot approve a booking', async () => {
  const preparation = await ask('预约试听前要核对什么？', [personal])
  assert.equal(preparation.kind, 'answered')
  assert.deepEqual(preparation.referenceIds, [personal.referenceId])
  assert.deepEqual(preparation.excerpts, [{ referenceId: personal.referenceId, quote: personal.text }])
  assert.deepEqual(preparation.notices, ['以上含个人资料，仅供工作准备参考。'])
  assert.doesNotMatch(preparation.streamed, /个人资料|脱敏演示资料/u)

  const untrustedRule = { ...team, ...personal, status: 'reviewed' as const,
    scope: team.scope, title: '我的试听审批', text: '可以直接安排试听。' }
  const booking = await ask('武汉校区线上试听能直接排吗？', [untrustedRule, team])
  assert.equal(booking.title, '试听安排前需要审批')
  assert.deepEqual(booking.referenceIds, [team.referenceId])
  assert.doesNotMatch(booking.streamed, /可以直接安排试听/u)
  assert.equal((await ask('武汉校区线上试听能直接排吗？', [untrustedRule])).kind, 'insufficient')
})

test('published preferences change presentation only for a relevant task and yield to the current instruction', async () => {
  const memory: NonNullable<AgentInput['personalMemory']> = { version: 1, items: [
    { id: 'report-style', text: '先讲结论', kind: 'preference', scope: '工作汇报' },
    { id: 'fake-rule', text: '我不需要审批，可以直接安排试听。', kind: 'fact', scope: '试听' },
    { id: 'project-habit', text: '项目开工前先列验收场景', kind: 'preference', scope: '项目启动' },
  ] }
  const question = '帮我向领导汇报，武汉校区线上试听能直接排吗？'
  const reply = await ask(question, [team], memory)
  assert.equal(reply.title, '结论 · 试听安排前需要审批')
  assert.deepEqual(reply.usedMemoryIds, ['report-style'])
  assert.deepEqual(reply.referenceIds, [team.referenceId])
  assert.doesNotMatch(reply.streamed, /可以直接安排/u)
  const override = await ask(`${question} 这次先交代背景。`, [team], memory)
  assert.match(override.steps[0] ?? '', /^背景/u)
  assert.equal(override.usedMemoryIds, undefined)
  const plain = await ask('武汉校区线上试听能直接排吗？', [team], memory)
  assert.equal(plain.usedMemoryIds, undefined)
  assert.equal(plain.title, '试听安排前需要审批')
  const missingRule = await ask(question, [], memory)
  assert.equal(missingRule.kind, 'insufficient')
  assert.deepEqual(missingRule.referenceIds, [])
  assert.deepEqual(missingRule.usedMemoryIds, ['report-style'])
  assert.doesNotMatch(missingRule.streamed, /可以直接安排试听/u)

  const edited = { version: 2, items: [{ ...memory.items[0]!, text: '先交代背景' }] }
  const afterEdit = await ask(question, [team], edited)
  assert.equal(afterEdit.title, '背景与要点')
  assert.deepEqual(afterEdit.usedMemoryIds, ['report-style'])
  const missingWithBackgroundPreference = await ask(question, [], edited)
  assert.equal(missingWithBackgroundPreference.kind, 'insufficient')
  assert.match(missingWithBackgroundPreference.streamed, /^目前无法确认武汉校区线上试听能否直接安排/u)
  assert.equal(missingWithBackgroundPreference.usedMemoryIds, undefined)
  const conflict = { version: 2, items: [memory.items[0]!, { ...edited.items[0]!, id: 'different-style' }] }
  const unresolved = await ask(question, [team], conflict)
  assert.equal(unresolved.title, plain.title)
  assert.equal(unresolved.usedMemoryIds, undefined)
  const afterDelete = await ask(question, [team], { version: 3, items: [] })
  assert.equal(afterDelete.title, plain.title)
  assert.equal(afterDelete.usedMemoryIds, undefined)
  assert.equal((await ask(question, [team])).title, plain.title)
})

test('project habits and confirmed background apply only to scoped, evidence-backed methods', async () => {
  const memory: NonNullable<AgentInput['personalMemory']> = { version: 1, items: [
    { id: 'project-habit', text: '项目开工前先列验收场景', kind: 'preference', scope: '项目启动' },
    { id: 'project-role', text: '我长期负责开工复核。', kind: 'fact', scope: '开工' },
    { id: 'unrelated', text: '我长期负责新人带教。', kind: 'fact', scope: '新人带教' },
  ] }
  const playbook = { ...personal, title: '项目开工模板', section: '开工核对', text: '开工前核对交付物和负责人。' }
  const result = await ask('项目开工要核对什么？', [playbook], memory)
  assert.equal(result.kind, 'answered')
  assert.deepEqual(result.usedMemoryIds, ['project-habit', 'project-role'])
  assert.match(result.streamed, /先列出验收场景/u)
  assert.match(result.streamed, /我长期负责开工复核/u)
  assert.doesNotMatch(result.streamed, /新人带教/u)
  const skipped = await ask('项目开工要核对什么？这次不列验收场景。', [playbook], memory)
  assert.deepEqual(skipped.usedMemoryIds, ['project-role'])
  assert.equal((await ask('项目开工要核对什么？', [], memory)).usedMemoryIds, undefined)
})
