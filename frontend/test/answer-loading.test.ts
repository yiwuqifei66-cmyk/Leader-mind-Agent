import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { tsImport } from 'tsx/esm/api'
import type { RunTraceStep } from '../src/workbenchApi.ts'

const { AnswerLoading } = await tsImport('../src/AnswerLoading.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
}) as typeof import('../src/AnswerLoading.tsx')

function render(phases: RunTraceStep['phase'][], interrupted = false) {
  const trace = phases.map((phase, index) => ({
    phase, stepIndex: index + 1, at: '2026-12-01T00:00:00Z',
  }))
  const html = renderToStaticMarkup(createElement(AnswerLoading, { trace, interrupted }))
  const states = Array.from(html.matchAll(/class="answer-loading-step" data-state="(\w+)"/g), match => match[1])
  return { html, states }
}

test('回答加载时按检索、核对和引用校验的真实阶段切换形象', () => {
  assert.match(render(['searching_web']).html, /data-stage="search"/)
  const checking = render(['retrieving', 'checking_scope'])
  assert.match(checking.html, /data-stage="check"/)
  assert.deepEqual(checking.states, ['done', 'done', 'now', 'idle'])
  assert.match(render(['verifying_citations']).html, /核验原文引用/)
})

test('直接回答不勾选跳过的阶段，断线不勾选尚未完成的阶段', () => {
  assert.deepEqual(render(['composing']).states, ['done', 'idle', 'idle', 'now'])
  const paused = render(['retrieving', 'checking_scope'], true)
  assert.match(paused.html, /data-paused="true"/)
  assert.deepEqual(paused.states, ['done', 'done', 'idle', 'idle'])
})
