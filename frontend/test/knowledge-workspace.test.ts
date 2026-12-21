import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareUpload, visiblePreview } from '../src/KnowledgeWorkspace.tsx'
import { knowledgeApi } from '../src/personalApi.ts'

test('knowledge reader suppresses late responses, mismatched versions and stale content after access errors', () => {
  const selected = { id: 'current', version: '2', passageId: 'section' }
  const result = { id: 'current', version: 2, passages: [{ text: '合成资料' }] }
  assert.equal(visiblePreview(selected, result), result)
  assert.equal(visiblePreview(selected, undefined), undefined)
  assert.equal(visiblePreview(selected, { ...result, id: 'other' }), undefined)
  assert.equal(visiblePreview(selected, { ...result, version: 1 }), undefined)
  assert.equal(visiblePreview(selected, result, '暂无权限'), undefined)
})

test('knowledge reader forwards selected version, scope and abort signal to actual requests', async t => {
  const controller = new AbortController()
  const targets: URL[] = []
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    assert.equal(init.signal, controller.signal)
    targets.push(new URL(path, 'http://localhost'))
    return Response.json({})
  })
  await knowledgeApi.detail('doc', controller.signal, 'v2')
  await knowledgeApi.search('试听', controller.signal, 'personal')
  assert.equal(targets[0].searchParams.get('version'), 'v2')
  assert.equal(targets[1].searchParams.get('scope'), 'personal')
  assert.equal(targets[1].searchParams.get('q'), '试听')
})

test('upload queue accepts the size limit and rejects empty or oversized items without retry', () => {
  const prepare = (size: number) => prepareUpload(new File([new Uint8Array(size)], 'fixture.md'))
  const limit = 256 * 1024
  assert.equal(prepare(limit).state, 'uploading')
  for (const size of [0, limit + 1]) {
    const item = prepare(size)
    assert.equal(item.state, 'failed')
    assert.equal(item.retryable, false)
  }
})
