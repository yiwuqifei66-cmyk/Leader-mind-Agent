import { words, ordered, any, phrases, type Matcher } from './terms.js'
import type { EvidenceStep } from './evidence.js'

const bookingPreparation = words(...phrases('预约', ['试听', '试课', ''], ['之前', '前', '准备']), ...phrases(['试听', '试课'], ['预约', '准备'], ['之前', '前', '']))
const preparationRequest = words('核对', '准备什么', '准备哪些', '要确认', '先确认', '检查表', '清单', '模板')

export function isTrialPreparationRequest(question: string): boolean {
  return bookingPreparation.test(question) && preparationRequest.test(question)
}

const fieldExcluded = words('无需', '不必', '不需要', '不用', '禁止', '不得', ...phrases('不要', ['查', '核', '记录', '确认', '填', '收集']))
const bothFormats = any(ordered('线上', '线下'), ordered('线下', '线上'))
const unconfirmedSession = any(ordered('场次', ['未核实', '未确认', '尚未', '无法确认', '不能确认', '待核实', '待确认']), ordered(['未核实', '未确认', '尚未', '无法确认', '不能确认', '待核实', '待确认'], '场次'))
const waitForConfirmation = any(words(...phrases(['先不要', '暂不'], ['约', '安排']), ...phrases(['核实', '确认'], '后', ['再', ''], ['回复', '安排', '预约']), '先核实', '先确认'), ordered('由', ['核实', '确认']))

const bookingFields: { prefix: string; term: Matcher; value?: (quote: string) => string }[] = [
  { prefix: '校区', term: words('校区') },
  { prefix: '形式', term: any(words('试听形式'), bothFormats),
    value: (quote) => bothFormats.test(quote) ? '线上 / 线下' : '' },
  { prefix: '可用时段', term: any(words(...phrases('可', ['用', '预约', '约'], ['的', ''], ['时间', '时段'])), ordered(['学员', '家长'], ['方便', '能参加', '有空'], ['时间', '时段'])) },
  { prefix: '场次', term: words('场次'),
    value: (quote) => unconfirmedSession.test(quote) && waitForConfirmation.test(quote) ? '未确认，先不要约' : '' },
  { prefix: '已约名额', term: words(...phrases('已', ['经', ''], ['预约', '约', '占'], ['的', ''], ['名额', '人数']), '预约名额'), value: (quote) => words('预约记录').test(quote) ? '以预约记录为准' : '' },
]

export function trialChecklistFields(candidates: EvidenceStep[]) {
  return bookingFields.flatMap(({ prefix, term, value }) => {
    const supported = candidates.filter(({ quote }) =>
      quote.split(/[。！？；;，,]/u).some((clause) => term.test(clause) && !fieldExcluded.test(clause)),
    )
    const withValue = supported.find(({ quote }) => value?.(quote))
    const evidence = withValue ?? supported[0]
    return evidence ? [{ ...evidence, displayText: prefix + '：' + (value?.(evidence.quote) ?? '') }] : []
  })
}
