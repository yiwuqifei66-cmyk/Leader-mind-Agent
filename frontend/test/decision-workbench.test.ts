import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { tsImport } from 'tsx/esm/api'
import { createActionDraft, createExperienceCandidate } from '../src/actionDraft.ts'
import { formatReplyForCopy, pendingClarification } from '../src/dialoguePresentation.ts'
import { availableReplyModels, canResendWithModel, createReplyStream, updateRun } from '../src/useWorkbench.ts'
import type { DisplayAnswer, DisplayExchange } from '../src/useWorkbench.ts'
import { streamingBacklogStart } from '../src/useStreamingText.ts'
import { deleteConversation, mergeRunTrace, subscribeRun } from '../src/workbenchApi.ts'
import type { Run, RunTraceStep } from '../src/workbenchApi.ts'

const { ExchangeView } = await tsImport('../src/ExchangeView.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
}) as typeof import('../src/ExchangeView.tsx')

const { ConversationHistory } = await tsImport('../src/ConversationHistory.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
}) as typeof import('../src/ConversationHistory.tsx')

test('only persisted server conversations have a separate more-actions button', () => {
  const markup = renderToStaticMarkup(createElement(ConversationHistory, {
    conversations: [{ id: 'server', title: '服务端对话' }, { id: 'draft', title: '本机草稿', localOnly: true }],
    legacyHistory: [{ id: 'legacy', title: '旧版对话' }],
    activeId: 'server', activeKind: 'server', onOpen: () => {}, onDelete: () => {},
  }))
  assert.equal([...markup.matchAll(/class="history-more"/g)].length, 1)
  assert.match(markup, /aria-current="true"[^>]*><span>服务端对话<\/span><\/button><button[^>]+aria-label="更多操作：服务端对话"[^>]+aria-expanded="false"/)
  assert.match(markup, /旧版浏览器记录.*旧版对话/)
  assert.doesNotMatch(markup, /更多操作：(本机草稿|旧版对话)/)
})

test('deleting a conversation uses the same-origin DELETE client and parses its JSON result', async (context) => {
  const deleted = { deleted: true, id: 'example/id' }
  const fetchMock = context.mock.method(globalThis, 'fetch', async () => Response.json(deleted))
  assert.deepEqual(await deleteConversation(deleted.id), deleted)
  assert.equal(fetchMock.mock.callCount(), 1)
  const [path, init] = fetchMock.mock.calls[0]!.arguments as unknown as [string, RequestInit]
  assert.equal(path, '/api/conversations/example%2Fid')
  assert.equal(init.method, 'DELETE')
  assert.equal(init.credentials, 'same-origin')
})

const sampleNotice = '以上依据含脱敏演示资料，办理时以教务确认的现行口径为准。'

function renderExchange(exchange: DisplayExchange) {
  const noop = () => {}
  return renderToStaticMarkup(createElement(ExchangeView, {
    exchange, conversationId: 'conversation', referencePanelId: 'reference-drawer', copied: false,
    onDraftChange: noop, onCopyDraft: noop, onCandidate: noop, onCopy: noop, onOpenCitation: noop, onFeedback: noop,
    onRetry: noop, onResend: noop, onDiscard: noop, onOpenMemory: noop, retryDisabled: false,
  }))
}

const at = '2026-11-30T04:00:00Z'
const retrieval: RunTraceStep = { stepIndex: 1, phase: 'retrieving', at }
const composing: RunTraceStep = { stepIndex: 2, phase: 'composing', at }

test('the model picker only offers local rules when no configured model is available', () => {
  const local = { id: 'local-rules', label: '本地规则' }
  const flash = { id: 'deepseek-flash', label: 'DeepSeek Flash', supportsImage: true as const }
  const pro = { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }
  assert.deepEqual(availableReplyModels([local, flash, pro]), [flash, pro])
  assert.deepEqual(availableReplyModels([local]), [local])
  assert.deepEqual(availableReplyModels([]), [])
  assert.equal(availableReplyModels(undefined), undefined)
})

test('resending checks image capability for both uploaded attachments and pending files', () => {
  const visionModel = { id: 'vision', label: '视觉模型', supportsImage: true }
  const textModel = { id: 'text', label: '文本模型' }
  const attachment = { attachmentId: 'photo', name: 'photo.jpg', mediaType: 'image/jpeg', size: 1 }
  const typeOnlyImage = new File(['image'], 'pending', { type: 'image/png' })
  const filenameOnlyImage = new File(['image'], 'pending.WEBP')
  const text = new File(['text'], 'notes.txt', { type: 'text/plain' })

  assert.equal(canResendWithModel(textModel, 'original', attachment), false)
  assert.equal(canResendWithModel(textModel, 'original', undefined, typeOnlyImage), false)
  assert.equal(canResendWithModel(textModel, 'original', undefined, filenameOnlyImage), false)
  assert.equal(canResendWithModel(visionModel, 'original', undefined, filenameOnlyImage), true)
  assert.equal(canResendWithModel(textModel, 'original', undefined, text), true)
  assert.equal(canResendWithModel(visionModel, 'vision', attachment), false)
  assert.equal(canResendWithModel(undefined, 'original', attachment), false)
})

test('reply stream ignores stale frames and preserves progress when restored', () => {
  const stream = createReplyStream(1, '首段🙂')
  const updates: string[] = []
  const unsubscribe = stream.subscribe(() => updates.push(stream.getSnapshot().text))
  stream.append(2, '续写')
  stream.append(2, '重复')
  stream.restore(1, '落后的快照')
  assert.deepEqual(stream.getSnapshot(), { sequence: 2, text: '首段🙂续写', restoredLength: '首段🙂'.length })

  stream.restore(3, '恢复正文🙂')
  stream.append(4, '结束')
  assert.deepEqual(stream.getSnapshot(), { sequence: 4, text: '恢复正文🙂结束', restoredLength: '恢复正文🙂'.length })
  unsubscribe()
  stream.append(5, '。')
  assert.deepEqual(updates, ['首段🙂续写', '恢复正文🙂', '恢复正文🙂结束'])
})

test('streaming backlog keeps at most twelve Unicode code points without splitting emoji', () => {
  const tail = '🙂'.repeat(12)
  assert.equal(streamingBacklogStart(''), 0)
  assert.equal(streamingBacklogStart('短答🙂'), 0)
  assert.equal(streamingBacklogStart('已显示🙂' + tail), '已显示🙂'.length)
})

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
  assert.deepEqual(createExperienceCandidate({ ...answer, conclusion: '先核对校区', steps: [...answer.steps, sampleNotice] },
    '测试场景', 'conversation', 'run')?.conclusion, { title: '先核对校区', steps: answer.steps })
  assert.equal(createExperienceCandidate({ ...answer, citations: [] }, '测试场景', 'conversation'), undefined)
  assert.equal(createExperienceCandidate({ ...answer, kind: 'insufficient' }, '测试场景', 'conversation'), undefined)
})

test('conversation paragraphs copy cleanly and only small talk keeps the previous clarification active', () => {
  const pending: DisplayExchange = { id: 'pending', question: '线上试听能排吗？', status: 'completed',
    answer: { kind: 'needs_more_info', title: '确认校区', steps: [], followUp: '哪个校区？', citations: [] } }
  const social: DisplayExchange = { id: 'social', question: '谢谢', status: 'completed',
    answer: { kind: 'conversation', conversationMode: 'social', title: '对话答复', steps: ['不客气。'], citations: [] } }
  const plain: DisplayExchange = { ...social, id: 'plain',
    answer: { kind: 'conversation', conversationMode: 'general', title: '对话答复', steps: ['第一段。', '第二段。'], citations: [] } }
  assert.equal(pendingClarification([pending, social]), pending)
  assert.equal(pendingClarification([pending, plain]), undefined)
  assert.equal(pendingClarification([pending, { ...social, status: 'running' }]), undefined)
  assert.equal(formatReplyForCopy(plain.answer!), '第一段。\n\n第二段。')
  assert.match(formatReplyForCopy(pending.answer!), /还需确认\n哪个校区/u)
})

test('structured replies display the exact deliverable and keep notices with sources', () => {
  const base: DisplayAnswer = {
    id: 'answer-id', kind: 'answered', title: '旧版标题', steps: ['兼容历史的步骤'],
    notices: [sampleNotice],
    citations: [{ documentId: 'sample', version: '2.1', passageId: 'p1', title: '样例', section: '核对', status: 'sample' }],
  }
  const checklist = ['校区：', '形式：线上 / 线下', '可用时段：', '场次：未确认，先不要约', '已约名额：以预约记录为准'].join('\n')
  const parentMessage = '您最希望先看到什么变化？如果您愿意，我先看试听时间，结束后把孩子的表现反馈给您。'
  const steps = '先核对校区，再确认时段。'
  const answers: [DisplayAnswer, string, string][] = [
    [{ ...base, conclusion: '预约前先核对拟约信息', deliverable: { kind: 'checklist', text: checklist } }, checklist, '复制清单'],
    [{ ...base, conclusion: '先了解家长想看到的变化', deliverable: { kind: 'parent_message', text: parentMessage } }, parentMessage, '复制文案'],
    [{ ...base, conclusion: '先核对预约条件', deliverable: { kind: 'steps', text: steps } }, steps, '复制清单'],
  ]

  for (const [answer, body, copyLabel] of answers) {
    assert.equal(formatReplyForCopy(answer), body)
    assert.equal(createActionDraft(answer).includes(sampleNotice), false)
    const markup = renderExchange({ id: 'exchange', question: '请给我正文', status: 'completed', answer })
    assert.match(markup, new RegExp(`<h2>${answer.conclusion}</h2>`))
    assert.ok(markup.includes(body))
    assert.ok(markup.includes(copyLabel))
    assert.ok(markup.indexOf(body) < markup.indexOf('<footer'))
    assert.match(markup.slice(markup.indexOf('<footer')), /资料说明.*脱敏演示资料.*查看原文/su)
    assert.doesNotMatch(markup, /answer-step-number|兼容历史的步骤|旧版标题/u)
  }
})

test('legacy copies retain their format while action drafts omit stored source notices', () => {
  const personalNotice = '以上含个人资料，仅供工作准备参考。'
  const answer: DisplayAnswer = {
    kind: 'answered', title: '历史核对事项', steps: ['核对事项', sampleNotice, personalNotice], citations: [],
  }
  assert.equal(formatReplyForCopy(answer), [answer.title, '1. 核对事项', `2. ${sampleNotice}`, `3. ${personalNotice}`].join('\n'))
  assert.doesNotMatch(createActionDraft(answer), /脱敏演示资料|个人资料/u)
  const markup = renderExchange({ id: 'legacy', question: '旧问题', status: 'completed', answer })
  assert.ok(markup.indexOf('核对事项</span>') < markup.indexOf('<footer'))
  assert.match(markup.slice(markup.indexOf('<footer')), /脱敏演示资料.*个人资料/su)
})

test('retry replaces the earlier run and streams in its original exchange', () => {
  const conversationId = 'conversation'
  const failed: Run = {
    id: 'first-run', conversationId, messageId: 'first', status: 'failed', sequence: 1, text: '',
    error: { code: 'INVALID_AGENT_RESULT', message: '这次没能改成你要的格式。' },
  }
  const later: Run = {
    id: 'later-run', conversationId, messageId: 'later', status: 'completed', sequence: 2, text: '新话题已有答复。',
  }
  const detail = { id: conversationId, title: '对话', updatedAt: at, exchanges: [
    { id: 'first', question: '先前问题', run: failed },
    { id: 'later', question: '后续话题', run: later },
  ] }
  const starting = updateRun({ [conversationId]: detail }, conversationId, failed.id, (run) => ({
    ...run, id: 'retry-run', status: 'running', sequence: 0, error: undefined,
  }))
  const streaming = updateRun(starting, conversationId, 'retry-run', (run) => ({
    ...run, sequence: 1, text: '正在生成原卡片正文',
  }))
  const completed = updateRun(streaming, conversationId, 'retry-run', (run) => ({
    ...run, sequence: 2, status: 'completed', text: '先前问题重新答复。',
  }))

  assert.match(renderExchange({ id: 'first', question: '先前问题', status: 'failed', retryable: true }), />重试<\/button>/u)
  for (const [state, reply] of [[streaming, '正在生成原卡片正文'], [completed, '先前问题重新答复。']] as const) {
    const exchanges = state[conversationId]!.exchanges
    assert.deepEqual(exchanges.map(({ id, run }) => [id, run.id]), [['first', 'retry-run'], ['later', 'later-run']])
    assert.equal(exchanges[1], detail.exchanges[1])
    const transcript = exchanges.map(({ id, question, run }) => renderExchange(
      { id, question, status: run.status, text: run.text, runId: run.id },
    )).join('')
    assert.match(transcript, new RegExp(`先前问题.*${reply}.*后续话题.*新话题已有答复。`, 'su'))
  }
})
