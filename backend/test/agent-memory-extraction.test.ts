import assert from 'node:assert/strict'
import test from 'node:test'
import { extractPersonalMemory } from '../src/agent/memory-extraction.js'
import type { ModelClient } from '../src/agent/model-client.js'

const signal = new AbortController().signal

test('one-source extraction retains exact user evidence for durable low-risk preferences', async () => {
  const report = '我以后给领导汇报都先讲结论。'
  const project = '我今后项目开工前先列验收场景。'
  const result = await extractPersonalMemory({ signal, messages: [
    { id: 'report', text: `${report}\n${report}\n我这次给外教用英文。` },
    { id: 'project', text: project },
    { id: 'quoted', text: '他当时说：「我今后汇报先讲背景。」' },
    { id: 'conditional', text: '如果我负责汇报，就先讲背景。' },
    { id: 'sensitive', text: '我以后汇报先讲背景，密码是模拟内容。' },
  ] })
  assert.deepEqual(result.candidates, [
    { sourceId: 'project', text: '项目开工前先列验收场景', scope: '项目启动', kind: 'preference', quote: project, confidence: 'explicit' },
    { sourceId: 'report', text: '先讲结论', scope: '工作汇报', kind: 'preference', quote: report, confidence: 'explicit' },
  ])
  assert.ok(result.summary.includes(report))
  assert.deepEqual(await extractPersonalMemory({ signal, messages: [{ id: 'temporary', text: '我这次只用中文。' }] }),
    { summary: '', candidates: [] })
  const secondSource = await extractPersonalMemory({ signal, messages: [{ id: 'report-2', text: '我平时向领导汇报先说结论。' }] })
  assert.equal(secondSource.candidates[0]?.text, '先讲结论')
  assert.equal(secondSource.candidates[0]?.scope, '工作汇报')
  const conflict = await extractPersonalMemory({ signal, messages: [{ id: 'report-3', text: '我今后汇报先交代背景。' }] })
  assert.equal(conflict.candidates[0]?.text, '先交代背景')
  assert.equal(conflict.candidates[0]?.scope, '工作汇报')
})

test('model suggestions require an original complete user quote', async () => {
  const quote = '我长期负责晨读交接。'
  const template = { text: quote, sourceId: 'known', quote, scope: '晨读交接', kind: 'fact', confidence: 'inferred' }
  const model: ModelClient = { async generate(request) {
    assert.equal(request.reasoningEffort, 'low')
    assert.match(request.input, /晨读交接/u)
    assert.doesNotMatch(request.input, /这次|密码/u)
    return { summary: '模型生成的无依据摘要', candidates: [
      template, { ...template, sourceId: 'invented' }, { ...template, quote: '负责晨读交接' },
    ] }
  } }
  const result = await extractPersonalMemory({ signal, model, messages: [
    { id: 'known', text: quote }, { id: 'temporary', text: '我这次只用中文。' },
  ] })
  assert.deepEqual(result, { summary: quote, candidates: [{ ...template, text: quote, confidence: 'inferred' }] })
  await assert.rejects(extractPersonalMemory({ signal, messages: [{ id: 'known', text: quote }],
    model: { async generate() { return { summary: '无效' } } } }), { code: 'INVALID_MEMORY_EXTRACTION' })
})

test('extraction preserves verified wording and confidence in a mixed-validity batch', async () => {
  const factQuote = '我长期负责晨读交接。'
  const preferenceQuote = '我更喜欢把晨读交接写成两段。'
  const fact = { text: '长期负责晨读交接', kind: 'fact', scope: '晨读交接', sourceId: 'role',
    quote: factQuote, confidence: 'explicit' }
  const preference = { text: '晨读交接分两段写', kind: 'preference', scope: '晨读交接', sourceId: 'format',
    quote: preferenceQuote, confidence: 'inferred' }
  const result = await extractPersonalMemory({ signal, messages: [
    { id: 'role', text: factQuote }, { id: 'format', text: preferenceQuote },
  ], model: { async generate() {
    return { summary: '', candidates: [null, { ...fact, text: '' }, fact,
      { ...fact, confidence: 'unknown' }, { ...fact, quote: '负责晨读交接' }, preference] }
  } } })
  assert.deepEqual(result, { summary: `${factQuote}\n${preferenceQuote}`, candidates: [fact, preference] })
})
