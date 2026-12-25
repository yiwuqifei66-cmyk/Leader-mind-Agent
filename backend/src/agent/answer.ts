import type { SearchMatch } from './retrieval.js'

export const sampleNotice = '以上依据含脱敏演示资料，办理时以教务确认的现行口径为准。'
export const personalNotice = '以上含个人资料，仅供工作准备参考。'
export const webReferenceNotice = '以上含外部网络参考信息，仅供思路借鉴，正式办理与报价以公司现行制度为准。'
export const webOnlyNotice = '内部知识库暂缺对应正式条款，以上整理自外部网络参考，仅供思路借鉴，正式办理与报价以公司现行制度为准。'
export const generalReferenceNotice = '内部知识库暂缺对应正式条款，以上为通用专业知识与思路参考，非本机构内部规定；涉及报价、退费、协议、资质及具体学员办理，请以公司现行制度或主管确认为准。'
export const leaderScriptNotice = '以上含经验话术，办理事项以适用的现行制度为准。'

export function noticesForReferences(passages: readonly SearchMatch[], referenceIds: readonly string[]): string[] {
  const notices: string[] = []
  const cited = passages.filter(({ referenceId }) => referenceIds.includes(referenceId))
  if (cited.some((hit) => hit.status === 'sample' && hit.visibility !== 'personal')) notices.push(sampleNotice)
  if (cited.some((hit) => hit.visibility === 'personal')) notices.push(personalNotice)
  if (cited.some((hit) => hit.category === 'leader_script')) notices.push(leaderScriptNotice)
  return notices
}
