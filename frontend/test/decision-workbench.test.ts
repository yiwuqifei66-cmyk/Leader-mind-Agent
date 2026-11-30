import assert from 'node:assert/strict'
import test from 'node:test'
import { createActionDraft, createExperienceCandidate } from '../src/actionDraft.ts'
import type { DisplayAnswer } from '../src/useWorkbench.ts'
import { mergeRunTrace, subscribeRun } from '../src/workbenchApi.ts'
import type { RunTraceStep } from '../src/workbenchApi.ts'

const at = '2026-11-30T04:00:00Z'
const retrieval: RunTraceStep = { stepIndex: 1, phase: 'retrieving', at }
const composing: RunTraceStep = { stepIndex: 2, phase: 'composing', at }

test('trace events keep the text stream open until a final reply', (context) => {
  class TestEventSource extends EventTarget {
    static current: TestEventSource
    closed = false

    constructor() {
      super()
      TestEventSource.current = this
    }

    close() { this.closed = true }

    send(type: string, payload: unknown) {
      this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) }))
    }
  }

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'EventSource', { value: TestEventSource, configurable: true })
  context.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'EventSource', descriptor)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })

  let text = ''
  let terminal = false
  let steps: RunTraceStep[] = []
  const disconnect = subscribeRun('test-run', () => { terminal = true }, ({ text: delta }) => { text += delta },
    () => assert.fail('Trace must not disconnect the stream'), (step) => { steps = mergeRunTrace(steps, [step]) })
  context.after(disconnect)
  const stream = TestEventSource.current

  stream.send('trace', { ...retrieval, runId: 'other-run' })
  stream.send('trace', { ...retrieval, runId: 'test-run' })
  stream.send('delta', { sequence: 1, text: '第一部分。' })
  stream.send('trace', { ...retrieval, runId: 'test-run' })
  stream.send('trace', { ...composing, at: 'invalid', runId: 'test-run' })
  stream.send('trace', { ...composing, runId: 'test-run' })
  stream.send('delta', { sequence: 2, text: '第二部分。' })
  assert.equal(stream.closed, false)
  assert.equal(text, '第一部分。第二部分。')
  assert.deepEqual(steps, [retrieval, composing])
  assert.deepEqual(mergeRunTrace(steps, [composing, retrieval]), steps)

  stream.send('final', { id: 'test-run', sequence: 3, status: 'completed', text })
  assert.equal(terminal, true)
  assert.equal(stream.closed, true)
})

test('action drafts preserve checklist line structure and candidates require versioned references', () => {
  const answer: DisplayAnswer = {
    id: 'answer-id', kind: 'answered', title: '核对事项', steps: ['第一行\n补充条件'],
    citations: [{ documentId: 'sample', version: '2.1', passageId: 'p1', title: '样例', section: '核对', status: 'sample' }],
  }

  assert.match(createActionDraft(answer), /- \[ \] 第一行\n  补充条件/)
  assert.deepEqual(createExperienceCandidate(answer, '测试场景', 'conversation', 'run')?.references,
    [{ documentId: 'sample', version: '2.1', passageId: 'p1' }])
  assert.equal(createExperienceCandidate({ ...answer, citations: [] }, '测试场景', 'conversation'), undefined)
  assert.equal(createExperienceCandidate({ ...answer, kind: 'insufficient' }, '测试场景', 'conversation'), undefined)
})
