import assert from 'node:assert/strict'
import test from 'node:test'
import { plan, receipt, pass, fixtureModel } from './structured-fixture.js'
import { createAcademicAgent } from '../src/agent/index.js'

for (const [question, action] of [['换成武汉校区', 'correct'], ['那线下呢', 'continue'], ['另问退费', 'new']]) {
  test('original and rewritten searches with history: ' + action, async () => {
    const history = [{ question: '公司发票有什么要求' }]
    const requests: any[] = []
    const queries: string[] = []
    const agent = createAcademicAgent({
      model: { async generate(request, signal) {
        const data = JSON.parse(request.input)
        requests.push(data)
        return data.tasks ? fixtureModel().generate(request, signal) :
          { tasks: [{ ...plan('独立问句'), action, scope: { campus: '武汉校区', format: 'offline' } }] }
      } },
      search: (_, query) => { queries.push(query); return [receipt] },
      verifier: async () => pass, verifyReferences: () => true,
    })
    const result = await agent.generate({ question, history, runId: 'a' }, () => {}, new AbortController().signal)
    assert.deepEqual(queries, [question, '独立问句'])
    assert.deepEqual(requests[0].history, history)
    assert.equal(requests[0].question, question)
    assert.equal(requests[1].tasks[0].action, action)
    assert.equal(requests[1].facts.length, 1)
    assert.deepEqual(result.referenceIds, [receipt.referenceId])
  })
}
