import test from 'node:test'
import assert from 'node:assert/strict'
import { highlights, traceProblem, type TraceSource } from '../src/wikiTrace'

const source: TraceSource = {
  id: 'a', title: '接待记录', version: '1', text: '🚩先登记后确认。[A] [a]',
  ranges: [
    { start: 4, end: 8, quote: '记后确认', sourceIndex: 1, passageId: 'p2' },
    { start: 2, end: 5, quote: '先登记', sourceIndex: 0, passageId: 'p1' },
  ],
}

test('按 UTF-16 偏移合并交叉引用，保留原始顺序', () => {
  assert.deepEqual(highlights(source, ''), [{ start: 2, end: 8 }])
  assert.equal(source.ranges[0]?.start, 4)
  assert.equal(traceProblem({ status: 'verified', sources: [source] }, 2), '')
})

test('按原样搜索特殊字符，忽略大小写并支持清空', () => {
  assert.deepEqual(highlights(source, '[a]'), [{ start: 9, end: 12 }, { start: 13, end: 16 }])
  assert.deepEqual(highlights(source, '.*'), [])
  assert.deepEqual(highlights(source, '   '), highlights(source, ''))
})

test('引用不全、位置错误、文字不符及原文状态异常均拦截发布', () => {
  for (const status of ['missing', 'ambiguous', 'changed'] as const) {
    assert.ok(traceProblem({ status, sources: [source] }))
  }
  assert.ok(traceProblem(undefined))
  assert.ok(traceProblem({ status: 'verified', sources: [] }))
  assert.ok(traceProblem({ status: 'verified', sources: [source] }, 3))
  for (const invalid of [{ start: -1 }, { end: 999 }, { quote: '不同内容' }, { sourceIndex: 3 }]) {
    const ranges = source.ranges.map(range => ({ ...range, ...invalid }))
    assert.ok(traceProblem({ status: 'verified', sources: [{ ...source, ranges }] }, 2))
  }
})
