import assert from 'node:assert/strict'
import test from 'node:test'
import { navigateReview, reviewLeave, reviewTarget } from '../src/reviewNavigation.ts'

test('W01 empty results clear actions and a pinned editor outside its filter is read-only for decisions', () => {
  const a = { id: 'a' }, b = { id: 'b' }
  assert.deepEqual(reviewTarget([a,b], [], 'a'), { page: undefined, visible: false })
  assert.deepEqual(reviewTarget([a,b], [b], 'a'), { page: b, visible: true })
  assert.deepEqual(reviewTarget([a,b], [b], 'a', 'a'), { page: a, visible: false })
  assert.deepEqual(reviewTarget([b], [b], 'a', 'a'), { page: undefined, visible: false })
})

test('W01 navigation waits for an explicit decision and a failed save need not continue', t => {
  const page = new EventTarget()
  Object.defineProperty(globalThis, 'window', { value: page, configurable: true })
  t.after(() => Reflect.deleteProperty(globalThis, 'window'))
  let proceed: () => void = () => assert.fail()
  let moves = 0
  page.addEventListener(reviewLeave, event => {
    event.preventDefault()
    proceed = (event as CustomEvent).detail
  }, { once: true })
  navigateReview(() => { moves++ })
  assert.equal(moves, 0)
  proceed()
  assert.equal(moves, 1)
  navigateReview(() => { moves++ })
  assert.equal(moves, 2)
})
