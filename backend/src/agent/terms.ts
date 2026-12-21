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

export const feeQuestion = words('收费', '免费', '收钱', '费用', '付费', '掏钱', '花钱', '要钱', '交钱', '多少钱', '价格', '免单', '付钱', '多少元', '交费', '多少块', '收不收钱')
export const trialSubject = words('试听', '试课', '体验课')
export const priceAssertion = words('免费', '收费', '付费', '收钱', '掏钱', '花钱', '要钱', '交钱', '付钱', '免单', '元', '块钱', '不花一分钱', '¥', '免收费用', '交费', '白听', '不收取费用')

export function channel(text: string) {
  const online = has(text, '线上', '远程', '在线')
  const offline = has(text, '线下', '到店', '面授')
  if (online && offline) return 'mixed'
  return online ? 'online' : offline ? 'offline' : undefined
}

// Keep question marks attached so a price question cannot become evidence.
export function feeLines(text: string) {
  return Array.from(text.normalize('NFKC'), char => '。!;'.includes(char) ? '\n' : char).join('').split('\n')
}

// Consume only known subject tokens. Keep restrictions and polarity in the
// comparison key. Unparsed tails (including payment records) cannot prove price.
export function feeFact(line: string) {
  const format = channel(line)
  if (format === 'mixed') return
  const body = Array.from(line.normalize('NFKC')).filter(char => char.trim() && !'*_`'.includes(char)).join('')
  const subject = ['线上', '远程', '在线', '线下', '到店', '面授', '试听', '试课', '体验课', '预约']
  const rest = stripTokens(body, subject)
  const condition = ['仅限首次', '仅首次', '首次', '第一次', '仅第一次', '仅限新生', '新生', '首节'].find(term => rest.startsWith(term)) ?? ''
  const price = stripTokens(rest.slice(condition.length), subject)
  const free = ['免费', '不收费', '无需付费', '免收费', '免收费用', '不收钱', '不用掏钱', '免单']
  const paid = ['收费', '需收费', '要收费', '需付费', '要付费']
  if (['不免费', '不是免费', '并非免费'].includes(price)) return { format, condition, amount: 'not-free' }
  if (free.includes(price)) return { format, condition, amount: 'free' }
  if (paid.includes(price)) return { format, condition, amount: 'paid' }
  const prefix = ['收费', '收取', '费用为', '价格为', '需支付', '需付费', '费用', ''].find(term => price.startsWith(term))
  if (!price.endsWith('元')) return
  const value = price.slice(prefix?.length, -1)
  if (value && Array.from(value).every(char => '0123456789.'.includes(char)) && Number.isFinite(Number(value))) {
    return { format, condition, amount: value + '元' }
  }
}

export function priceKey(fact: NonNullable<ReturnType<typeof feeFact>>) {
  return JSON.stringify([fact.format, fact.condition, fact.amount])
}

// Complete forms only. A matching prefix cannot license a trailing case result.
export function trialFact(line: string) {
  const price = feeFact(line)
  if (price) return { type: 'price' as const, price }
  for (const prefix of ['', '线上', '线下']) {
    for (const subject of ['试听', '试听预约', '试课', '体验课']) {
      const start = prefix + subject
      if (line === start + '可直接安排' || line === start + '可直接安排,无需先审') {
        return { type: 'direct' as const, format: channel(prefix) }
      }
      if (line === start + '前必须通过审核,再安排试听') {
        return { type: 'review' as const, format: channel(prefix) }
      }
    }
  }
}
