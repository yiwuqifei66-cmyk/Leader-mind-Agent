/** Query equivalents only. Keep the published page and its recorded aliases unchanged. */
export function wikiSearchAliases(pageId: string, aliases: readonly string[]) {
  if (pageId !== 'edu-review-receipts') return aliases
  return [...aliases, '对公发票', '对公开票', '公对公转账', '公司对公司转账', '再转一次对公']
}
