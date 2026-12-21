import assert from 'node:assert/strict'
import test from 'node:test'
import { panelLayout, selectTurn, turnKey } from '../src/answerSelection'
import type { DisplayExchange } from '../src/useWorkbench'

const first: DisplayExchange = { id: 'm1', runId: 'r1', status: 'completed', question: '家长原时间来不了' }
const second: DisplayExchange = { id: 'm2', runId: 'r2', status: 'completed', question: '想改期' }
const selection = { conversation: 'a', latest: turnKey(second), selected: turnKey(first) }

test('selection stays with one conversation and run, including after reconnect', () => {
  const turns = [first, second]
  assert.equal(selectTurn('a', turns, null), second)
  assert.equal(selectTurn('a', turns.map(turn => ({ ...turn })), selection)?.id, first.id)
  assert.equal(selectTurn('b', turns, selection), second)
  const retry = { ...second, runId: 'retry' }
  assert.equal(selectTurn('a', [first, retry], selection), retry)
  assert.equal(selectTurn('a', [{ ...first, runId: 'new' }, second], selection), undefined)
})

test('pending, failed and retrying turns never borrow a previous answer', () => {
  for (const status of ['running', 'failed'] as const) {
    const next = { ...second, id: 'm3', status }
    assert.equal(selectTurn('a', [first, second, next], selection), undefined)
    assert.equal(selectTurn('a', [first, next], null), undefined)
  }
  assert.equal(selectTurn('a', [first, { ...second, retrying: true }], null), undefined)
})

test('panel layout keeps reading space without changing saved widths', () => {
  assert.deepEqual(panelLayout(1920, 264, 360), { historyDocked: true, referenceDocked: true })
  assert.deepEqual(panelLayout(1440, 420, 560), { historyDocked: false, referenceDocked: true })
  assert.deepEqual(panelLayout(1280, 264, 360), { historyDocked: true, referenceDocked: false })
  assert.deepEqual(panelLayout(768, 264, 360), { historyDocked: false, referenceDocked: false })
})
