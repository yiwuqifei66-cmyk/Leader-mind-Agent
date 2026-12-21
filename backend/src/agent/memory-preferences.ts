import { has, phrases, words } from './terms.js'
export type MemoryPreference = 'conclusion-first' | 'context-first' | 'acceptance-first'

export const reportTask = words('汇报', '周报', '月报', '述职', '给领导看', '给领导汇总', '向领导说明')
export const kickoffTask = words('开工', '启动', '立项', '验收场景', '验收用例')

const positions = ['放在最前', '优先', '先讲', '先写', '先说', '开头']
const actions = ['', '讲', '说', '写', '给', '给出', '列', '列出', '放', '看']
const preferences: [MemoryPreference, string[]][] = [
  ['conclusion-first', [...phrases('先', [...actions, '报', '提', '呈现'], '结论'), ...phrases('结论', [...positions, '放前面'])]],
  ['context-first', [...phrases('先', [...actions, '交代', '说明', '介绍'], ['', '项目'], ['背景', '过程']), ...phrases(['背景', '过程'], positions)]],
  ['acceptance-first', phrases('先', ['列', '列出', '写', '写出', '定', '定义', '整理', '明确', '说明', '确认'], ['', '清楚'], ['验收场景', '验收用例'])],
]

export function classifyPreference(text: string): MemoryPreference | undefined {
  const compact = text.replace(/\s+/gu, '')
  const matches = preferences.filter(([, tokens]) => tokens.some(token => {
    const at = compact.indexOf(token)
    if (at < 0) return false
    const prefix = compact.slice(0, at).split(/[，。；！？,.;!?]/u).at(-1)!.slice(-11)
    return !prefix.endsWith('不') && !has(prefix, '不要', '不用', '不必', '别', '不能', '禁止', '从不', '不会', '不再', '反对', '改掉', '取消', '不喜欢')
  }))
  return matches.length === 1 ? matches[0]?.[0] : undefined
}

export function preferenceScope(preference: MemoryPreference, text: string): string {
  if (preference === 'acceptance-first') return '项目启动'
  return reportTask.test(text) ? '工作汇报' : '通用'
}

export const canonicalPreference: Record<MemoryPreference, string> = {
  'conclusion-first': '先讲结论',
  'context-first': '先交代背景',
  'acceptance-first': '项目开工前先列验收场景',
}
