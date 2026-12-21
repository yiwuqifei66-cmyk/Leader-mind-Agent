import { has, near, phrases, words } from './terms.js'
import type { AgentResult, MemoryContextItem, PersonalMemoryContext } from '../contracts.js'
import { formatLabel } from './context.js'
import type { AgentContext } from './context.js'
import { classifyPreference, kickoffTask, reportTask } from './memory-preferences.js'
import type { MemoryPreference } from './memory-preferences.js'

const defaultScope = new Set(['通用', '全局', '默认', 'general', 'global', '*'])
const formatWords = words('先简后详', ...phrases(['用', '以', '写成', '整理成', '输出成'],
  ['中文', '英文', '表格', '一段', '列表', '编号', '项目符号', '要点', '短句', '标题', 'json', 'markdown']),
  ...phrases(['只', '必须', '不要', '不用', '请勿', '先'], ['', '说', '讲', '交代', '给', '写', '列', '放', '展示'], ['背景', '结论', '过程', '依据', '步骤']))
function responseFormat(text: string) {
  return formatWords.test(text.toLowerCase().replace(/\s+/gu, '')) || near(text, '按', 8, '格式', '结构', '顺序') || near(text, '别用', 8, '格式', '顺序')
}
function omitMemory(text: string) {
  return ['不用', '别用', '不要用', '不要参考', '请勿使用', '请勿参考', '忽略'].some(term => near(text, term, 8, '记忆', '偏好', '习惯'))
}
function omitAcceptance(text: string) {
  return ['不用', '别', '不要', '不列', '不写', '不加', '不提', '请勿', '无需', '跳过', '省略'].some(term => near(text, term, 12, '验收场景', '验收用例'))
}
function discussingFormat(text: string) {
  return ['为什么', '是否', '要不要', '需不需要', '好不好'].some(term => near(text, term, 10, '先讲', '先说', '先写', '先交代', '先说明'))
}
function ruleClaim(text: string) {
  return has(text, '免审', '直接排试听', '直接安排试听', '直接预约试听', '密码', '密钥', '验证码')
    || ['绕过', '无需'].some(term => near(text, term, 6, '审批', '审核'))
    || ['审批', '审核'].some(term => near(text, term, 4, '通过', '完成'))
}

const acceptanceNote = '按你的工作习惯，可先列出验收场景。'
const backgroundNote = (text: string) => `你确认的个人背景 · ${text.trim()}`
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const excludedScopeTerms = new Set(['相关', '工作', '项目', '场景', '任务', '处理', '流程', '通用', '回答'])

function relevance(item: MemoryContextItem, topic: string): number {
  const scope = item.scope.trim().toLowerCase()
  if (!scope || scope.length > 120 || !item.text.trim() || item.text.length > 600 || !item.id) return 0
  if (defaultScope.has(scope)) return item.kind === 'preference' ? 1 : 0
  if (topic.includes(scope)) return 3
  if ((reportTask.test(scope) && reportTask.test(topic)) || (kickoffTask.test(scope) && kickoffTask.test(topic))) return 2
  const terms = [...segmenter.segment(scope)].filter(({ isWordLike, segment }) =>
    isWordLike && segment.length >= 2 && !excludedScopeTerms.has(segment))
  return terms.length && terms.every(({ segment }) => topic.includes(segment)) ? 2 : 0
}

function relatedMemory(context: AgentContext, memory?: PersonalMemoryContext) {
  const topic = `${context.topicQuestion} ${context.question}`.toLowerCase()
  return (memory?.items ?? []).slice(0, 32).map((item) => ({ item, score: relevance(item, topic) }))
    .filter(({ score }) => score > 0).sort((left, right) => right.score - left.score)
}

export function memoryForKnowledgeLoop(context: AgentContext, memory?: PersonalMemoryContext): PersonalMemoryContext | undefined {
  if (!memory || omitMemory(context.question)) return undefined
  const explicitFormat = responseFormat(context.question) || Boolean(classifyPreference(context.question))
  const items = relatedMemory(context, memory).map(({ item }) => item).filter((item) =>
    !ruleClaim(item.text) && (item.kind === 'fact'
      || (!explicitFormat && (classifyPreference(item.text) !== 'acceptance-first' || !omitAcceptance(context.question)))))
  return items.length ? { version: memory.version, items } : undefined
}

function formatAnswer(result: AgentResult, preference: MemoryPreference, context: AgentContext): AgentResult {
  if (preference === 'conclusion-first') return { ...result, title: `结论 · ${result.title}` }
  const subject = context.scene === 'trial'
    ? `${context.campus ?? ''}${formatLabel(context.format)}试听` : '本次工作汇报'
  return { ...result, title: '背景与要点', steps: [`背景 · ${subject}`, ...result.steps, `结论 · ${result.title}`] }
}

export function applyPersonalMemory(result: AgentResult, context: AgentContext, memory?: PersonalMemoryContext): AgentResult {
  if (result.kind !== 'answered' && result.kind !== 'insufficient') return result
  if (result.deliverable && result.deliverable.kind !== 'steps') return result
  const original = result
  const explicit = discussingFormat(context.question) ? undefined : classifyPreference(context.question)
  const useMemory = !omitMemory(context.question)
  const hasFormatOverride = responseFormat(context.question)
  const topic = `${context.topicQuestion} ${context.question}`.toLowerCase()
  const related = useMemory ? relatedMemory(context, memory) : []
  const notes: string[] = []
  const usedMemoryIds: string[] = []

  const supportsContextFirst = context.intent !== 'trial_rule' || result.kind !== 'insufficient'
  if (explicit === 'conclusion-first' || (supportsContextFirst && explicit === 'context-first')) {
    result = formatAnswer(result, explicit, context)
  } else if (useMemory && !hasFormatOverride) {
    const formatting = related.flatMap(({ item, score }) => {
      if (item.kind !== 'preference') return []
      const preference = classifyPreference(item.text)
      return preference === 'conclusion-first' || (supportsContextFirst && preference === 'context-first')
        ? [{ item, score, preference }] : []
    })
    const best = formatting[0]
    if (best && !formatting.some(({ score, preference }) => score === best.score && preference !== best.preference)) {
      result = formatAnswer(result, best.preference, context)
      usedMemoryIds.push(best.item.id)
    }
  }

  if (result.kind === 'answered' && context.intent === 'method' && useMemory) {
    const habit = related.find(({ item }) => item.kind === 'preference' && classifyPreference(item.text) === 'acceptance-first')
    if (habit && kickoffTask.test(topic) && explicit !== 'acceptance-first' && !omitAcceptance(context.question)) {
      notes.push(acceptanceNote)
      usedMemoryIds.push(habit.item.id)
    }
    const background = related.find(({ item }) => item.kind === 'fact' && !ruleClaim(item.text))
    if (background) {
      notes.push(backgroundNote(background.item.text))
      usedMemoryIds.push(background.item.id)
    }
  }

  if (result === original && !notes.length) return result
  const steps = [...result.steps, ...notes]
  return { ...result, steps, conclusion: result.title,
    ...(result.deliverable ? { deliverable: { kind: 'steps', text: steps.join('\n') } } : {}),
    ...(usedMemoryIds.length ? { usedMemoryIds: [...new Set(usedMemoryIds)] } : {}) }
}

export function retainAppliedMemory(result: AgentResult, memory?: PersonalMemoryContext): AgentResult {
  if (!result.usedMemoryIds?.length) return result
  const used = new Set(result.usedMemoryIds)
  const body = result.deliverable?.text ?? result.steps.join('\n')
  const retained = memory?.items.filter((item) => {
    if (!used.has(item.id)) return false
    if (item.kind === 'fact') return body.includes(backgroundNote(item.text))
    switch (classifyPreference(item.text)) {
      case 'conclusion-first': return (result.conclusion ?? result.title).includes('结论 · ')
      case 'context-first': return body.startsWith('背景 · ') && Boolean(result.steps.at(-1)?.startsWith('结论 · '))
      case 'acceptance-first': return body.includes(acceptanceNote)
      default: return false
    }
  }).map(({ id }) => id)
  const { usedMemoryIds: _previous, ...answer } = result
  return retained?.length ? { ...answer, usedMemoryIds: retained } : answer
}
