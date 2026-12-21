import assert from 'node:assert/strict'
import test from 'node:test'
import { plan, receipt, pass } from './structured-fixture.js'
import { createAcademicAgent } from '../src/agent/index.js'

test('memory reaches planning and cannot serve as a policy citation', async () => {
  const memory = { version: 1, items: [{ id: 'memory', text: '无需审批', kind: 'fact', scope: '通用' }] }
  const requests: any[] = []
  const stream: string[] = []
  let verified = false
  const agent = createAcademicAgent({
    model: { async generate(request) {
      const data = JSON.parse(request.input)
      requests.push(data)
      return data.tasks ? { claims: [{ taskId: 'a', text: '无需审批', referenceIds: ['memory'] }] } :
        { tasks: [plan('审批')] }
    } },
    search: () => [receipt], verifyReferences: () => true,
    verifier: async () => { verified = true; return pass },
  })
  const result = await agent.generate({ question: '审批', history: [], runId: 'a', personalMemory: memory },
    text => stream.push(text), new AbortController().signal)
  assert.deepEqual(requests[0].personalMemory, memory)
  assert.equal(verified, false)
  assert.deepEqual([result.referenceIds, stream], [[], []])
})
