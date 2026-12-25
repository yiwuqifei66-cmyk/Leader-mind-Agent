import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { tsImport } from 'tsx/esm/api'
import { createActionDraft, createExperienceCandidate } from '../src/actionDraft.ts'
import { copyActionDescriptor, formatReplyForCopy, pendingClarification } from '../src/dialoguePresentation.ts'
import { clearAccountDrafts, clearConversationDraft, draftKey, loadDraft, saveDraft, shouldConfirmAttachmentSwitch, shouldConfirmDraftOverwrite } from '../src/draftStore.ts'
import { availableReplyModels, canResendWithModel, createReplyStream, updateRun } from '../src/useWorkbench.ts'
import type { DisplayAnswer, DisplayExchange } from '../src/useWorkbench.ts'
import { advanceStreamingPosition, streamingCharacterInterval, streamingPosition } from '../src/useStreamingText.ts'
import { deleteConversation, mergeRunTrace, sendMessage, subscribeRun } from '../src/workbenchApi.ts'
import type { Run, RunTraceStep } from '../src/workbenchApi.ts'

const { ExchangeView } = await tsImport('../src/ExchangeView.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
}) as typeof import('../src/ExchangeView.tsx')

const { ConversationHistory } = await tsImport('../src/ConversationHistory.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
}) as typeof import('../src/ConversationHistory.tsx')

const { KnowledgeWorkspace } = await tsImport('../src/KnowledgeWorkspace.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
}) as typeof import('../src/KnowledgeWorkspace.tsx')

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
    onCandidate: noop, onCopy: noop, onOpenCitation: noop, onFeedback: noop,
    onRetry: noop, onResend: noop, onDiscard: noop, onOpenMemory: noop, retryDisabled: false,
  }))
}

const at = '2026-11-30T04:00:00Z'
const retrieval: RunTraceStep = { stepIndex: 1, phase: 'retrieving', at }
const composing: RunTraceStep = { stepIndex: 2, phase: 'composing', at }

test('the model picker keeps local rules alongside configured models', () => {
  const local = { id: 'local-rules', label: '本地规则' }
  const flash = { id: 'deepseek-flash', label: 'DeepSeek Flash', supportsImage: true as const }
  const pro = { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }
  assert.deepEqual(availableReplyModels([local, flash, pro]), [local, flash, pro])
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

test('playback keeps all queued text and advances through Unicode code points', () => {
  const text = '短答🙂' + '后'.repeat(250)
  assert.equal(streamingPosition('', 0, 0, false), 0)
  assert.equal(streamingPosition(text, 0, 0, false), 0)
  assert.equal(streamingPosition(text, 0, '短答🙂'.length, false), '短答🙂'.length)
  assert.equal(advanceStreamingPosition(text, 0, 3), '短答🙂'.length)
  assert.equal(advanceStreamingPosition('甲\ud83d', 0, 2), 1)
  assert.equal(advanceStreamingPosition('甲🙂', 1, 1), 3)
  assert.equal(streamingPosition('甲🙂', 0, 2, false), 3)
  assert.equal(streamingPosition(text, 1, 0, true), text.length)
  assert.equal(streamingCharacterInterval(50), 25)
  assert.equal(streamingCharacterInterval(250) * 250, 5_000)
})

test('thinking snapshot and delta cursors advance independently of the answer', () => {
  const stream = createReplyStream(1, '正文', '首段', 1)
  stream.appendThinking(2, '思考')
  stream.appendThinking(2, '重复')
  stream.append(2, '续写')
  stream.restore(1, '旧正文', '首段思考与恢复内容', 3)
  stream.restore(2, '正文续写', '旧思考', 2)
  stream.appendThinking(3, '重复恢复')
  stream.appendThinking(4, '继续')
  assert.deepEqual(stream.getSnapshot(), {
    sequence: 2, text: '正文续写', restoredLength: '正文'.length,
    thinkingSequence: 4, thinking: '首段思考与恢复内容继续',
  })
})

test('live final keeps playback available while history renders the full card without exposing thinking at any stage', (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const media = { matches: false }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { matchMedia: () => media } })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  const deliverable = { kind: 'checklist' as const, text: '确认校区\n确认时段🙂' }
  const answer: DisplayAnswer = { title: '预约核对', kind: 'answered', steps: [], deliverable,
    notices: [sampleNotice], citations: [] }
  const thinking = '正在查看资料'
  const text = answer.title + '\n\n' + deliverable.text
  const replyStream = createReplyStream(1, answer.title, thinking, 1)
  const live: DisplayExchange = { id: 'live', question: '怎么核对？', status: 'completed', text,
    answer, thinking, replyStream, isLiveCompletion: true }
  const initial = renderExchange({ ...live, answer: undefined, status: 'running', text: '',
    replyStream: createReplyStream(0, '', thinking, 1) })
  const hiddenThinking = /answer-thinking|思考过程|已思考|正在查看资料/u
  assert.match(initial, /class="answer-loading"/u)
  assert.doesNotMatch(initial, hiddenThinking)
  const pending = renderExchange(live)
  assert.match(pending, /streaming-answer">预约核对/u)
  assert.match(pending, /立即显示全部/u)
  assert.doesNotMatch(pending, /确认时段|复制清单/u)
  const historic = renderExchange({ ...live, isLiveCompletion: false })
  assert.doesNotMatch(pending, hiddenThinking)
  assert.doesNotMatch(historic, hiddenThinking)
  assert.match(historic, /确认时段🙂.*复制清单/su)
  assert.doesNotMatch(historic, /立即显示全部/u)
  assert.doesNotMatch(renderExchange({ ...live, isLiveCompletion: false, thinking: undefined }), /answer-thinking/u)
  assert.equal(formatReplyForCopy(answer), deliverable.text)
  media.matches = true
  assert.match(renderExchange(live), /确认时段🙂.*复制清单/su)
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
  let liveFinal = false
  let thinking = ''
  let steps: RunTraceStep[] = []
  const disconnect = subscribeRun('test-run', (_run, isFinal) => { terminal = true; liveFinal = isFinal }, ({ text: delta }) => { text += delta },
    () => assert.fail('Trace must not disconnect the stream'), (step) => { steps = mergeRunTrace(steps, [step]) },
    ({ text: delta }) => { thinking += delta })
  context.after(disconnect)
  const stream = TestEventSource.current

  stream.send('trace', { ...retrieval, runId: 'other-run' })
  stream.send('trace', { ...retrieval, runId: 'test-run' })
  stream.send('thinking', { sequence: 1, text: '查阅依据' })
  assert.equal(thinking, '查阅依据')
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
  assert.equal(liveFinal, true)
  assert.equal(stream.closed, true)
  const closeHistory = subscribeRun('test-run', (_run, isFinal) => { liveFinal = isFinal },
    () => {}, () => {}, () => {})
  context.after(closeHistory)
  TestEventSource.current.send('snapshot', { id: 'test-run', sequence: 3, status: 'completed', text })
  assert.equal(liveFinal, false)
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
    [{ ...base, conclusion: '先了解家长想看到的变化', deliverable: { kind: 'parent_message', text: parentMessage } }, parentMessage, '复制家长回复'],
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

test('legacy copies retain their numbering and omit stored source notices', () => {
  const personalNotice = '以上含个人资料，仅供工作准备参考。'
  const answer: DisplayAnswer = {
    kind: 'answered', title: '历史核对事项', steps: ['核对事项', sampleNotice, personalNotice], citations: [],
  }
  assert.equal(formatReplyForCopy(answer), [answer.title, '1. 核对事项'].join('\n'))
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

test('chat citations display canonical handbook metadata instead of internal corpus slice titles', () => {
  const answer: DisplayAnswer = {
    id: 'canon-answer',
    kind: 'answered',
    title: '先核对退费材料',
    conclusion: '先核对退费材料',
    steps: ['核对协议编号与收据截图。'],
    citations: [{
      documentId: 'team-edu-workbook-k05',
      version: '1',
      passageId: 'p1',
      title: '退费材料预检 · K05',
      section: '退费材料预检',
      status: 'sample',
      visibility: 'team',
      downloadable: true,
      canonicalDocumentId: 'handbook-finance-refund',
      canonicalTitle: '收款开票、学习机申请与退费转课规范',
      canonicalTopic: 'finance',
      canonicalSection: '学习机、退款与转课办理',
      canonicalDownloadable: true,
      canonicalFileName: '退费规范原件.pdf',
    }],
  }
  const markup = renderExchange({ id: 'canon-ex', question: '退费材料要核对什么？', status: 'completed', answer })
  assert.match(markup, /收款开票、学习机申请与退费转课规范/u)
  assert.match(markup, /收费退费与转课/u)
  assert.match(markup, /aria-label="下载 退费规范原件\.pdf"/u)
  assert.doesNotMatch(markup, /退费材料预检 · K05/u)
})

test('knowledge workspace shows only personal view for members and adds team canonical tab for leaders', () => {
  const memberMarkup = renderToStaticMarkup(createElement(KnowledgeWorkspace, { role: 'member' }))
  assert.match(memberMarkup, /搜索我的个人资料与话术/u)
  assert.doesNotMatch(memberMarkup, /团队资料管理/u)

  const leaderMarkup = renderToStaticMarkup(createElement(KnowledgeWorkspace, { role: 'leader' }))
  assert.match(leaderMarkup, /我的资料/u)
  assert.match(leaderMarkup, /团队资料管理/u)
})

test('message submission sends the explicit web choice while legacy requests omit it', async (t) => {
  const requests: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (_path, init) => {
    requests.push(JSON.parse(init.body))
    return Response.json({ messageId: 'message', runId: 'run' })
  })
  for (const webSearch of [false, true, undefined]) {
    await sendMessage('id', 'request', 'question', undefined, undefined, webSearch)
  }
  const base = { requestId: 'request', question: 'question' }
  assert.deepEqual(requests, [{ ...base, webSearch: false }, { ...base, webSearch: true }, base])
})

test('mixed internal and parent segments copy only the external reply, and mixed-source cards show partial badge without candidate', () => {
  const internalText = '经办老师先核对排课表中的带班安排。'
  const parentText = '家长您好，我先核对一下带班安排，再回复您。'
  const mixedAudience: DisplayAnswer = {
    id: 'mix-aud', kind: 'answered', title: '教务答复',
    steps: [internalText, parentText],
    deliverable: { kind: 'steps', text: `${internalText}\n${parentText}` },
    segments: [
      { id: 's1', audience: 'internal', sourceKind: 'internal_policy', text: internalText, referenceIds: ['r1'], verified: true },
      { id: 's2', audience: 'parent', sourceKind: 'internal_policy', text: parentText, referenceIds: ['r1'], verified: true },
    ],
    citations: [{ documentId: 'doc', version: '1', passageId: 'p1', title: '排课手册', section: '核对', status: 'reviewed' }],
  }
  assert.equal(formatReplyForCopy(mixedAudience), parentText)
  const audHtml = renderExchange({ id: 'm1', question: '怎么核对并回复家长', status: 'completed', answer: mixedAudience })
  assert.match(audHtml, /复制家长回复/u)

  const mixedSource: DisplayAnswer = {
    id: 'mix-src', kind: 'answered', title: '资料参考，办理前请核实',
    steps: ['先从简短句子开始练习。', '公司开票需公对公转账。'],
    deliverable: { kind: 'steps', text: '先从简短句子开始练习。\n公司开票需公对公转账。' },
    segments: [
      { id: 's1', audience: 'general', sourceKind: 'general_reference', text: '先从简短句子开始练习。', verified: true },
      { id: 's2', audience: 'internal', sourceKind: 'internal_policy', text: '公司开票需公对公转账。', referenceIds: ['r1'], verified: true },
    ],
    notices: ['内部知识库暂缺对应正式条款，以上为通用专业知识与思路参考，非本机构内部规定；涉及报价、退费、协议、资质及具体学员办理，请以公司现行制度或主管确认为准。'],
    citations: [{ documentId: 'rule-02', version: '1', passageId: 'p1', title: '发票规则', section: '开票', status: 'reviewed' }],
  }
  const srcHtml = renderExchange({ id: 'm2', question: '口语怎么练？开票怎么走？', status: 'completed', answer: mixedSource })
  assert.match(srcHtml, /部分有内部依据/u)
  assert.match(srcHtml, /通用参考 · 非公司制度/u)
  assert.match(srcHtml, /内部依据 · 公司制度/u)
  assert.doesNotMatch(srcHtml, /有据可答|沉淀为候选经验/u)
  assert.equal(createExperienceCandidate(mixedSource, '口语与开票', 'conv'), undefined)

  const stalePolicy: DisplayAnswer = {
    id: 'stale-1', kind: 'answered', title: '旧口径',
    steps: ['家长您好，按旧方案执行。'],
    deliverable: { kind: 'parent_message', text: '家长您好，按旧方案执行。' },
    segments: [
      { id: 's1', audience: 'parent', sourceKind: 'internal_policy', text: '家长您好，按旧方案执行。', verified: false },
    ],
    citations: [],
    notices: ['原引用已失效或不可用，请重新核实。'],
  }
  assert.equal(formatReplyForCopy(stalePolicy), '')
  assert.equal(createExperienceCandidate(stalePolicy, '旧口径', 'conv'), undefined)
  const staleHtml = renderExchange({ id: 'stale-ex', question: '旧口径', status: 'completed', answer: stalePolicy })
  assert.doesNotMatch(staleHtml, /复制/u)

  const longChatQuestion = '家长：第一句很长的聊天记录\n老师：回复了一段\n家长：13800138000 微信号 abcdefg ' + '很长的内容'.repeat(40)
  const cleanInternal: DisplayAnswer = {
    id: 'clean-1', kind: 'answered', title: '开票指引',
    steps: ['公对公转账可开专票。'],
    deliverable: { kind: 'steps', text: '公对公转账可开专票。' },
    segments: [{ id: 's1', audience: 'internal', sourceKind: 'internal_policy', text: '公对公转账可开专票。', verified: true }],
    citations: [{ documentId: 'r02', version: '1', passageId: 'p1', title: '开票规则', section: '发票', status: 'reviewed' }],
  }
  const cand = createExperienceCandidate(cleanInternal, longChatQuestion, 'conv', 'run1')
  assert.ok(cand)
  assert.ok(cand!.situation.length <= 120)
  assert.doesNotMatch(cand!.situation, /13800138000/u)
})

test('draftStore retains drafts per account and conversation, guards overwrite and attachment switch, and clears on delete or logout', () => {
  const store = new Map<string, string>()
  const kA1 = draftKey('acct-a', 'server', 'conv-1')
  const kA2 = draftKey('acct-a', 'server', 'conv-2')
  const kANew = draftKey('acct-a', 'server', '')
  const kB1 = draftKey('acct-b', 'server', 'conv-1')
  saveDraft(store, kA1, '第一条草稿')
  saveDraft(store, kA2, '第二条草稿')
  saveDraft(store, kANew, '新对话草稿')
  saveDraft(store, kB1, '另一账号草稿')
  assert.equal(loadDraft(store, kA1), '第一条草稿')
  assert.equal(loadDraft(store, kA2), '第二条草稿')
  assert.equal(loadDraft(store, kANew), '新对话草稿')
  assert.equal(loadDraft(store, kB1), '另一账号草稿')

  assert.equal(shouldConfirmDraftOverwrite('', '示例'), false)
  assert.equal(shouldConfirmDraftOverwrite('已有草稿', '示例'), true)
  assert.equal(shouldConfirmDraftOverwrite('示例', '示例'), false)
  assert.equal(shouldConfirmAttachmentSwitch(true, false), true)
  assert.equal(shouldConfirmAttachmentSwitch(true, true), false)
  assert.equal(shouldConfirmAttachmentSwitch(false, false), false)

  clearConversationDraft(store, 'acct-a', 'conv-1')
  assert.equal(loadDraft(store, kA1), '')
  assert.equal(loadDraft(store, kA2), '第二条草稿')
  assert.equal(loadDraft(store, kB1), '另一账号草稿')

  clearAccountDrafts(store, 'acct-a')
  assert.equal(loadDraft(store, kA2), '')
  assert.equal(loadDraft(store, kANew), '')
  assert.equal(loadDraft(store, kB1), '另一账号草稿')
})

test('copyActionDescriptor distinguishes parent, student, moments, checklist, and reference consistently', () => {
  assert.deepEqual(copyActionDescriptor({
    kind: 'answered', title: '家长沟通草稿', steps: ['您好，这边确认。'],
    deliverable: { kind: 'parent_message', text: '您好，这边确认。' }, citations: [],
  }), { label: '复制家长回复', toast: '家长回复已复制' })
  assert.deepEqual(copyActionDescriptor({
    kind: 'answered', title: '家长沟通草稿', steps: ['同学，这边先帮你核对。'],
    deliverable: { kind: 'parent_message', text: '同学，这边先帮你核对。' },
    segments: [{ id: 's1', audience: 'student', sourceKind: 'internal_policy', text: '同学，这边先帮你核对。', verified: true }],
    citations: [],
  }), { label: '复制学员回复', toast: '学员回复已复制' })
  assert.deepEqual(copyActionDescriptor({
    kind: 'answered', title: '朋友圈文案', steps: ['今天很开心\n\n继续加油[爱心]'],
    deliverable: { kind: 'steps', text: '今天很开心\n\n继续加油[爱心]' },
    segments: [{ id: 's1', audience: 'public_moments', sourceKind: 'internal_policy', text: '今天很开心\n\n继续加油[爱心]', verified: true }],
    citations: [],
  }), { label: '复制朋友圈正文', toast: '朋友圈正文已复制' })
  assert.deepEqual(copyActionDescriptor({
    kind: 'answered', title: '办理清单', steps: ['□ 核对信息'],
    deliverable: { kind: 'checklist', text: '□ 核对信息' }, citations: [],
  }), { label: '复制清单', toast: '清单已复制' })
  assert.deepEqual(copyActionDescriptor({
    kind: 'insufficient', title: '通用参考', steps: ['每天跟读十分钟。'],
    deliverable: { kind: 'steps', text: '每天跟读十分钟。' }, notices: ['仅供参考'], citations: [],
  }), { label: '复制参考', toast: '参考已复制' })
})

test('general-only reference answers show the general badge, keep notice out of copy, and block team candidate creation', () => {
  const body = '四六级口语按等级划定，备考可先练自我介绍与短对话。'
  const notice = '内部知识库暂缺对应正式条款，以上为通用专业知识与思路参考，非本机构内部规定；涉及报价、退费、协议、资质及具体学员办理，请以公司现行制度或主管确认为准。'
  const answer: DisplayAnswer = {
    id: 'general-answer', kind: 'insufficient', title: '四六级口语参考', steps: [body],
    deliverable: { kind: 'steps', text: body }, citations: [], notices: [notice],
  }
  const markup = renderExchange({ id: 'g', question: '四六级口语怎么考', status: 'completed', answer })
  assert.match(markup, /通用参考.*参考内容.*资料说明.*非本机构内部规定.*复制参考/su)
  assert.doesNotMatch(markup, /证据不足|仅网络参考|核实提醒|候选经验/u)
  assert.equal(formatReplyForCopy(answer), body)
  assert.equal(createExperienceCandidate(answer, '四六级口语', 'conversation'), undefined)
})

test('web-only answers show the search trace, safe external links and no experience action or copied metadata', () => {
  const trace = mergeRunTrace([], [{ stepIndex: 1, phase: 'searching_web', at }])
  const body = '先梳理活动参与条件。'
  const answer: DisplayAnswer = {
    id: 'answer', kind: 'insufficient', title: '活动设计参考', steps: [body],
    deliverable: { kind: 'steps', text: body }, citations: [], notices: ['外部资料仅供参考。'], followUp: '具体口径请内部确认。',
    webSources: [{ id: 'web-1', url: 'https://example.com/a', title: '活动案例', siteName: '公开网站', snippet: '案例摘要' },
      { id: 'web-2', url: 'javascript:alert(1)', title: '危险链接' }],
  }
  const markup = renderExchange({ id: 'x', question: '活动怎么设计', trace, status: 'completed', answer })
  assert.match(markup, /仅网络参考.*参考说明与待确认.*外部资料仅供参考.*网络参考来源.*活动案例.*公开网站.*案例摘要.*检索外部网络参考/su)
  assert.match(markup, /href="https:\/\/example.com\/a" target="_blank" rel="noopener noreferrer"/u)
  assert.doesNotMatch(markup, /证据不足|危险链接|javascript:|查看原文|候选经验/u)
  assert.equal(formatReplyForCopy(answer), body)
  assert.equal(createExperienceCandidate(answer, '场景', 'conversation'), undefined)
})

test('conversation and mixed responses keep external sources separate from copy, drafts and handbook citations', () => {
  const body = '沟通建议正文。'
  const base: DisplayAnswer = {
    id: 'answer', kind: 'conversation', conversationMode: 'general', title: '通用答复', steps: [body], citations: [],
    webSources: [{ id: 'web-1', url: 'http://example.com/a', title: '公开网页' }], notices: ['底部声明'],
  }
  const render = (answer: DisplayAnswer) => renderExchange({ id: 'x', question: '问题', status: 'completed', answer })
  assert.match(render(base), /网络参考来源.*外部资料仅供参考.*公开网页/su)
  assert.equal(formatReplyForCopy(base), body)
  const mixed: DisplayAnswer = { ...base, kind: 'answered', conversationMode: undefined,
    deliverable: { kind: 'parent_message', text: body },
    citations: [{ documentId: 'doc', version: '1', passageId: 'p', title: '内部手册', section: '步骤', status: 'reviewed' }] }
  assert.match(render(mixed), /底部声明.*内部手册.*查看原文.*网络参考来源.*公开网页/su)
  assert.equal(formatReplyForCopy(mixed), body)
  assert.doesNotMatch(createActionDraft(mixed), /底部声明|公开网页|example.com/u)
})
