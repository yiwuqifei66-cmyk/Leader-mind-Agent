// Pure module shared by the editor and the publication service.
type Policy = { kind: string; body: string; sources: readonly unknown[] }
const markerStart = /[\[［]\s*[sSＳ](?=\s*[\d０-９\]］]|[a-zA-Z]{0,4}[\]］])/u
export function isNumberedPolicy(page: Policy) {
  return page.kind === 'policy' && markerStart.test(page.body)
}

export function policyMarkerIssue(page: Policy, required = false) {
  if (page.kind !== 'policy' || (!required && !isNumberedPolicy(page))) return
  const used = new Set<number>()
  for (const [index, line] of page.body.split(/\r?\n/u).entries()) {
    const content = line.trim()
    if (!content || /^[-*_]{3,}$/u.test(content) || (/^#{1,6}\s/u.test(content) && !markerStart.test(content))) continue
    const number = index + 1
    const markers = [...content.matchAll(/\[S([1-9]\d*)\]/gu)]
    const remaining = content.replace(/\[S[1-9]\d*\]/gu, '')
    if (markerStart.test(remaining)) return `第 ${number} 行来源编号格式有误，请使用 [S1] 这样的标记。`
    if (!markers.length) return `第 ${number} 行缺少来源编号，请标明对应的 [S编号]。`
    if (!/[\p{L}\p{N}]/u.test(remaining)) return `第 ${number} 行只有来源编号，请补充要核对的条款。`
    for (const marker of markers) {
      const ordinal = Number(marker[1])
      if (!Number.isSafeInteger(ordinal) || ordinal > page.sources.length) {
        return `第 ${number} 行的 ${marker[0]} 没有对应原文，当前清单共 ${page.sources.length} 条。`
      }
      used.add(ordinal)
    }
  }
  for (let i = 1; i <= page.sources.length; i++) {
    if (!used.has(i)) return `正文缺少 [S${i}] 对应的条款，请核对来源清单。`
  }
}
