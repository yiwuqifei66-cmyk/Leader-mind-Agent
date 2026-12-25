import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { tsImport } from 'tsx/esm/api'
import type { DisplayAnswer, DisplayExchange } from '../src/useWorkbench.ts'
import type { CitationReference } from '../src/workbenchApi.ts'

const options = {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
}
const { ReferenceDrawer, hasAnswerContext } = await tsImport('../src/ReferenceDrawer.tsx', options) as typeof import('../src/ReferenceDrawer.tsx')
const { ExchangeView } = await tsImport('../src/ExchangeView.tsx', options) as typeof import('../src/ExchangeView.tsx')

const noop = () => {}
const citation: CitationReference = {
  title: '本轮资料', section: '手续', documentId: 'doc', passageId: 'one', version: '2', status: 'sample',
}
const reply: DisplayAnswer = { title: '请先核对场次', steps: ['请先核对场次'], citations: [] }
function turn(answer: DisplayAnswer): DisplayExchange {
  return { id: 'turn', question: '怎么安排？', answer, status: 'completed' }
}

function panel(exchange: DisplayExchange, selectedCitation: CitationReference | null = null) {
  return renderToStaticMarkup(createElement(ReferenceDrawer, {
    exchange, selectedCitation, id: 'panel', open: true, requestKey: 1, citations: [citation],
    panelRef: { current: null }, headingRef: { current: null }, onSelect: noop, onClose: noop, onFill: noop, onBack: noop,
  }))
}

test('waiting, failed and social turns never reopen previous evidence', () => {
  const previous = turn({ ...reply, citations: [citation] })
  assert.ok(hasAnswerContext(previous))
  for (const item of [
    { ...previous, status: 'running' as const },
    { ...previous, status: 'failed' as const },
    turn({ ...reply, kind: 'conversation', conversationMode: 'social' }),
    turn(reply),
  ]) {
    assert.equal(hasAnswerContext(item), false)
    assert.doesNotMatch(panel(item, citation), /本轮资料|正在加载资料|回答依据/u)
  }
})

test('only explicit conditions and prompts are shown, separately from sources', () => {
  const html = panel(turn({
    ...reply,
    followUp: '请确认新时间',
    clarifications: [{ id: 'date', label: '补充时间', fill: '时间：' }],
    attachmentEvidence: {
      attachmentId: 'a', name: '本次附件', mediaType: 'text/plain', size: 25,
      excerpts: [], fields: { campus: '未采用校区' }, effectiveConditions: { format: 'online' },
    },
    webSources: [
      { id: 'bad', title: '不安全链接', url: 'javascript:void(0)' },
      { id: 'safe', title: '公开网站', url: 'https://example.org/' },
    ],
  }), citation)
  assert.match(html, /线上.*请确认新时间.*本次附件.*网络参考来源.*公开网站.*补充时间/su)
  assert.doesNotMatch(html, /未采用校区|本轮资料|回答依据|不安全链接/u)
})

test('source list distinguishes sample status and rejects a stale selected version', () => {
  const current = turn({ ...reply, citations: [citation] })
  assert.match(panel(current, { ...citation, version: '1' }), /回答依据.*本轮资料.*待核样例/su)
  assert.match(panel(current, citation), /返回本轮信息.*正在加载资料/su)
})

test('a single short reply keeps its context action without a duplicate title or step number', () => {
  const exchange = turn({ ...reply, followUp: '请确认新时间' })
  const html = renderToStaticMarkup(createElement(ExchangeView, {
    exchange, conversationId: 'chat', referencePanelId: 'panel', copied: false, retryDisabled: false,
    onCopy: noop, onOpenCitation: noop, onOpenContext: noop,
    onFeedback: noop, onRetry: noop, onResend: noop, onDiscard: noop, onOpenMemory: noop,
  }))
  assert.doesNotMatch(html, /<h2>|answer-step-number|办理步骤/u)
  assert.match(html, /请先核对场次.*请确认新时间.*本轮信息/su)
})

test('answered cards retain copy, candidate and feedback without a draft editor', () => {
  const exchange = turn({ ...reply, id: 'answer', kind: 'answered', citations: [citation] })
  const html = renderToStaticMarkup(createElement(ExchangeView, {
    exchange, conversationId: 'chat', referencePanelId: 'panel', copied: false, retryDisabled: false,
    onCopy: noop, onCandidate: noop, onOpenCitation: noop, onFeedback: noop, onRetry: noop,
    onResend: noop, onDiscard: noop, onOpenMemory: noop,
  }))
  assert.match(html, /复制清单.*沉淀为候选经验.*反馈有误/su)
  assert.match(html, /<span>教务智能体<\/span>/u)
  assert.doesNotMatch(html, /行动草稿|复制草稿|<textarea/u)
})

function renderCard(answer: DisplayAnswer) {
  return renderToStaticMarkup(createElement(ExchangeView, {
    exchange: turn({ ...answer, id: 'result' }), conversationId: 'chat', referencePanelId: 'panel',
    copied: false, retryDisabled: false, onCopy: noop, onCandidate: noop, onOpenCitation: noop,
    onFeedback: noop, onRetry: noop, onResend: noop, onDiscard: noop, onOpenMemory: noop,
  }))
}

test('the same question uses compact, paragraph or highlight layout based on the answer', () => {
  const conversation = { ...reply, kind: 'conversation' as const, conversationMode: 'general' as const }
  assert.match(renderCard(conversation), /data-layout="compact"/u)
  for (const steps of [['先核对。', '再回复。'], ['长段落。'.repeat(100)]]) {
    assert.match(renderCard({ ...conversation, steps }), /data-layout="paragraph"/u)
  }
  assert.match(renderCard({ ...conversation, conversationMode: 'draft' }), /data-layout="highlight".*参考文案/su)
  const message = renderCard({ ...reply, kind: 'answered', deliverable: { kind: 'parent_message', text: '请问哪天方便？' } })
  assert.match(message, /家长话术.*请问哪天方便？.*复制家长回复.*反馈有误/su)
  assert.match(renderCard({ ...reply, kind: 'needs_verification' }), /核实提醒/u)
})

test('booking cards preserve only supplied fields and identify blank values and restrictions', () => {
  const text = '校区：\n形式：线上 / 线下\n场次：未确认，先不要约'
  const html = renderCard({ ...reply, kind: 'answered', deliverable: { kind: 'checklist', text } })
  assert.match(html, /data-layout="checklist".*校区.*待填写.*形式.*线上 \/ 线下.*data-warning="true".*未确认，先不要约/su)
  assert.equal(html.match(/<dt>/gu)?.length, 3)
  assert.doesNotMatch(html, /可用时段|已约名额/u)
  assert.ok(html.includes(text))
})

test('free text, incomplete formats and unknown labels never become inferred fields', () => {
  const ordinary = renderCard({ ...reply, steps: ['校区：', '形式：线上'] })
  assert.doesNotMatch(ordinary, /booking-fields|待填写/u)
  for (const text of ['校区：\n需要再次确认', '校区：\n其他：', '校区：\n校区：']) {
    const html = renderCard({ ...reply, deliverable: { kind: 'checklist', text } })
    assert.doesNotMatch(html, /booking-fields|待填写/u)
    assert.ok(html.includes(text))
  }
})
