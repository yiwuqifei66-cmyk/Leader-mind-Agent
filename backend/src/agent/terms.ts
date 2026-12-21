export function has(text: string, ...terms: string[]) {
  return terms.some(term => text.includes(term))
}

export type Matcher = { test(text: string): boolean }

export function words(...terms: string[]): Matcher {
  return { test: text => has(text, ...terms) }
}

export function near(text: string, first: string, distance: number, ...targets: string[]) {
  for (let at = text.indexOf(first); at >= 0; at = text.indexOf(first, at + 1)) {
    const start = at + first.length
    if (targets.some(target => {
      const next = text.indexOf(target, start)
      return next >= start && next - start <= distance
    })) return true
  }
  return false
}

// Alternatives within a column are equivalent. Each successive column must be present in order.
type Column = string | string[]
export function ordered(...columns: Column[]): Matcher {
  return { test(text) {
    let start = 0
    for (const column of columns) {
      const choices = typeof column === 'string' ? [column] : column
      let end = Infinity
      for (const choice of choices) {
        const at = text.indexOf(choice, start)
        if (at >= 0) end = Math.min(end, at + choice.length)
      }
      if (!Number.isFinite(end)) return false
      start = end
    }
    return true
  } }
}

export function any(...choices: Matcher[]): Matcher {
  return { test: text => choices.some(choice => choice.test(text)) }
}

export function phrases(...columns: Column[]) {
  let values = ['']
  for (const column of columns) {
    const choices = typeof column === 'string' ? [column] : column
    values = values.flatMap(prefix => choices.map(word => prefix + word))
  }
  return values
}

export function stripTokens(text: string, tokens: string[], fromEnd = false) {
  let rest = text.trim()
  while (rest) {
    const found = tokens.find(token => token && (fromEnd ? rest.endsWith(token) : rest.startsWith(token)))
    if (!found) break
    rest = (fromEnd ? rest.slice(0, -found.length) : rest.slice(found.length)).trim()
  }
  return rest
}

export const feeQuestion = words('收费', '免费', '收钱', '费用', '付费')

// Approval and payment records say nothing about the price of a trial.
export function feeFact(line: string) {
  if (has(line, '待核', '待确认', '是否', '尚未', '不确定', '另行确认', '待定', '需核实', '未明确', '另行核实',
    '请咨询', '未知', '不清楚', '未确认', '不一定', '可能', '吗', '？', '?')) return
  if (has(line, '不免费', '不是免费', '并非免费')) return 'paid'
  if (has(line, '免费', '不收费', '无需付费', '免收费', '免收费用')) return 'free'
  if (has(line, '需收费', '要收费', '需付费', '要付费') || line.endsWith('收费')
    || (has(line, '收费', '收取', '费用') && line.includes('元'))) return 'paid'
}
