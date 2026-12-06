import type { EvidenceStep } from './evidence.js'

const bookingPreparation = /预约(?:试听|试课)?(?:之?前|准备)|(?:试听|试课)(?:预约|准备)(?:之?前)?/u
const preparationRequest = /核对|准备什么|准备哪些|要确认|先确认|检查表|清单|模板/u

export function isTrialPreparationRequest(question: string): boolean {
  return bookingPreparation.test(question) && preparationRequest.test(question)
}

const fieldExcluded = /无需|不必|不需要|不用|禁止|不得|不要(?:查|核|记录|确认|填|收集)/u
const bothFormats = /线上.{0,8}线下|线下.{0,8}线上/u
const unconfirmedSession = /场次.{0,22}(?:未(?:核实|确认)|尚未|无法确认|不能确认|待核实|待确认)|(?:未(?:核实|确认)|尚未|无法确认|不能确认|待核实|待确认).{0,12}场次/u
const waitForConfirmation = /(?:先不要|暂不)(?:约|安排)|(?:核实|确认)后(?:再)?(?:回复|安排|预约)|(?:先|由.{0,12})(?:核实|确认)/u

const bookingFields: { prefix: string; term: RegExp; value?: (quote: string) => string }[] = [
  { prefix: '校区', term: /校区/u },
  { prefix: '形式', term: /试听形式|线上\s*(?:或|还是|[、/]|和|与)\s*线下|线下\s*(?:或|还是|[、/]|和|与)\s*线上/u,
    value: (quote) => bothFormats.test(quote) ? '线上 / 线下' : '' },
  { prefix: '可用时段', term: /可(?:用|预约|约)(?:的)?(?:时间|时段)|(?:学员|家长).{0,6}(?:方便|能参加|有空).{0,3}(?:时间|时段)/u },
  { prefix: '场次', term: /场次/u,
    value: (quote) => unconfirmedSession.test(quote) && waitForConfirmation.test(quote) ? '未确认，先不要约' : '' },
  { prefix: '已约名额', term: /已(?:经)?(?:预约|约|占)(?:的)?(?:名额|人数)|预约名额/u, value: (quote) => /预约记录/u.test(quote) ? '以预约记录为准' : '' },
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
