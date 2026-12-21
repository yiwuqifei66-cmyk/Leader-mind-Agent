import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { tsImport } from 'tsx/esm/api'
import type { MemoryItem } from '../src/personalApi.ts'

const { memoryOverview, MemoryGroup } = await tsImport('../src/MemoryOverview.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
}) as typeof import('../src/MemoryOverview.tsx')

const preference: MemoryItem = {
  id: 'one', status: 'active', kind: 'preference', scope: '通用', text: '尽量简短',
  version: 1, updatedAt: '2026-12-19', sources: [{ kind: 'message', quote: '原话', conversationId: 'source' }],
}
const fact: MemoryItem = { ...preference, id: 'two', kind: 'fact', text: '负责班务' }
const pending: MemoryItem = { ...preference, id: 'three', status: 'pending' }
const suspended: MemoryItem = { ...fact, id: 'four', status: 'suspended' }

test('计数按状态独立，切换分组或刷新列表不会沿用不存在的选择', () => {
  const items = [fact, preference, pending, suspended]
  const active = memoryOverview(items, 'active', pending.id)
  assert.equal(active.active, 2)
  assert.equal(active.review, 2)
  assert.deepEqual(active.preferences, [preference])
  assert.deepEqual(active.facts, [fact])
  assert.equal(active.selected, preference)
  const review = memoryOverview(items, 'review', suspended.id)
  assert.deepEqual(review.preferences, [pending])
  assert.deepEqual(review.facts, [suspended])
  assert.equal(review.selected, suspended)
  assert.equal(memoryOverview([], 'review', suspended.id).selected, undefined)
  assert.equal(memoryOverview([fact], 'active', preference.id).selected, fact)
})

function renderGroup(selected: MemoryItem) {
  return renderToStaticMarkup(createElement(MemoryGroup, {
    items: [selected], selected, pending: false,
    onSelect() {}, onEdit() {}, onRemove() {}, onOpenSource() {},
  }))
}

test('偏好示例说明用途，两种表达都先核对场次，保留来源与修改入口', () => {
  const markup = renderGroup(preference)
  assert.match(markup, /通用示例.*未调用模型/u)
  assert.match(markup, /普通表达.*先核对可预约的场次.*简洁表达.*先查场次/u)
  assert.match(markup, /原话.*查看来源.*修改.*删除/u)
  assert.doesNotMatch(markup, /待复核|忽略|确认候选/u)
})

test('待确认与复核项均有提示，背景不使用偏好示例', () => {
  const candidate = renderGroup(pending)
  assert.match(candidate, /核对并确认.*忽略.*尚未确认，不会用于回答/u)
  assert.doesNotMatch(candidate, /修改|删除/u)
  const review = renderGroup(suspended)
  assert.match(review, /待复核.*核对并确认.*暂无对应示例/u)
  assert.doesNotMatch(review, /普通表达|简洁表达/u)
})
