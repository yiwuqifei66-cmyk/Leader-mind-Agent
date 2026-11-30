export type MemoryPreference = 'conclusion-first' | 'context-first' | 'acceptance-first'

export const reportTask = /汇报|周报|月报|述职|给领导(?:看|汇总)|向领导说明/u
export const kickoffTask = /开工|启动|立项|验收场景|验收用例/u

const conclusionFirst = /先\s*(?:讲|说|写|给(?:出)?|列(?:出)?|放|看|报|提|呈现)?\s*结论|结论(?:放在最前|优先|放前面|先讲|先写|先说|开头)/u
const contextFirst = /先\s*(?:讲|说|写|交代|给(?:出)?|列(?:出)?|放|看|说明|介绍)?\s*(?:项目)?(?:背景|过程)|(?:背景|过程)(?:放在最前|优先|先讲|先写|先说|开头)/u
const acceptanceFirst = /先\s*(?:列(?:出)?|写(?:出)?|定(?:义)?|整理|明确|说明|确认)\s*(?:清楚)?验收(?:场景|用例)/u
const negated = /(?:不要|不用|不必|别|不能|禁止|从不|不会|不再|反对|改掉|取消|不喜欢)\s*[^，。；！？,.;!?]{0,8}$|不\s*$/u

export function classifyPreference(text: string): MemoryPreference | undefined {
  const patterns: [MemoryPreference, RegExp][] = [
    ['conclusion-first', conclusionFirst],
    ['context-first', contextFirst],
    ['acceptance-first', acceptanceFirst],
  ]
  const matches = patterns.filter(([, expression]) => {
    const match = expression.exec(text)
    return match && !negated.test(text.slice(0, match.index))
  })
  if (matches.length === 1) return matches[0]?.[0]
  return undefined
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
