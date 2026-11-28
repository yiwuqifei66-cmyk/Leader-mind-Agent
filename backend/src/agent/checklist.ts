import type { EvidenceStep } from './evidence.js'

const fields = [
  { label: '学习目标', term: /学习目标/u },
  { label: '学员顾虑', term: /顾虑/u },
  { label: '已说明的课程信息', term: /已(?:经)?(?:说明|介绍)(?:的)?课程(?:信息|内容)/u },
  { label: '适用校区', term: /适用校区|(?:确认|核对|明确)(?:本次|所在|拟预约)?校区/u },
  { label: '试听形式（线上或线下）', term: /试听形式|线上\s*(?:或|还是|[、/]|和)\s*线下(?:的)?形式/u },
  { label: '待核实问题', term: /(?:还要|尚未|需要|待)(?:核实|核对)(?:的)?(?:问题|事项|清单)/u },
]

const noFieldRequired = /无需|不必|不需要|不用|禁止|不得|不要|取消/u

export function trialChecklistFields(candidates: EvidenceStep[]) {
  return fields.flatMap(({ label, term }) => {
    const evidence = candidates.find(({ quote }) =>
      quote.split(/[。！？；;，,]/u).some((clause) => term.test(clause) && !noFieldRequired.test(clause)),
    )
    return evidence ? [{ ...evidence, displayText: `${label}：________` }] : []
  })
}
