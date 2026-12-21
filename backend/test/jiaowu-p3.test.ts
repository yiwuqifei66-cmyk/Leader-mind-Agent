import assert from 'node:assert/strict'
import test from 'node:test'
import { TeamKnowledge } from '../src/team-knowledge.js'
import { evaluateRetrieval } from '../src/agent/retrieval-evaluation.js'

test('offline ranking excludes samples and personal or empty passages across modes', () => {
  const base = { business: 'test', text: '教务交接核对信息', version: '1', status: 'reviewed', visibility: 'team' }
  const results = evaluateRetrieval([{ ...base, id: 'allowed' }, { ...base, id: 'private', visibility: 'personal' },
    { ...base, id: 'sample', status: 'sample' }, { ...base, id: 'empty', text: '如下。' }],
    [{ id: 'query', business: 'test', candidate: base.text, context: { topicQuestion: base.text }, applicable: ['allowed'] }])
  assert.equal(results.length, 5)
  for (const result of results) assert.deepEqual(result.correct, ['query'])
})

test('R2-03 team retrieval and ranking receive only the query', () => {
  for (const query of ['试听预约改约退款', '体验课预约时间冲突', '线上试听能否直接约', '试课留位', '普通咨询']) {
    const hints: unknown[] = []
    const adapter = Object.assign(Object.create(TeamKnowledge.prototype) as TeamKnowledge, {
      service: { retrieve(hint: object) { hints.push(hint); return { documents: [] } } },
      samples: { searchSamples: () => [] },
      prefer(items: unknown[], hint: object) { hints.push(hint); return items },
    })
    adapter.search(query)
    adapter.rank([], query)
    const expected = { query }
    assert.deepEqual(hints, [{ ...expected, viewer: { userId: 'workbench-reader', role: 'employee' },
      conditions: {}, purpose: 'mixed' }, expected])
  }
})
