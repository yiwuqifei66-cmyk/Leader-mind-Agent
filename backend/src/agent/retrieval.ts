import type { KnowledgePassage } from '../knowledge.js'
import type { SearchConditions } from '../contracts.js'
import { matchesBusinessEvidence, type BusinessEvidenceGuide } from './business-evidence.js'
import type { AgentContext } from './context.js'
import { trialChecklistFields } from './checklist.js'
import { approvalSteps, fitsKnownScope, potentialApprovalScenarios, preparationSteps } from './evidence.js'

export type SearchMatch = KnowledgePassage & { referenceId: string }
export type Search = (runId: string, query: string, signal: AbortSignal, conditions?: SearchConditions) => SearchMatch[] | Promise<SearchMatch[]>
export type EvidenceRanker = (matches: readonly SearchMatch[], query: string) => SearchMatch[]

const sceneEvidence = {
  trial: /(?:预约|安排|线上|线下)试听|试听(?:预约|前|条件|名额|核对|审批)|咨询审核/,
  review_relation: /审核.{0,16}(?:关系|衔接|区别|区分|独立步骤)|两道审核/,
  handover: /交接|移交|接手/,
  morning_reading: /晨读|带读/,
  training: /新人|带教|后备|演练|实操/,
  refund: /退款|退费/,
  schedule: /排班|开班|分班/,
  profile: /学员档案|学生档案|学籍|交接/,
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const commonWords = /^(?:哪些|什么|怎么|如何|应该|需要|能否|是否|可以|一下|多少|请问|步骤|流程|处理|方法|具体|相关|办法|怎么做|怎么办)$/

function matchScore(context: AgentContext, hit: SearchMatch): number {
  const heading = `${hit.title} ${hit.section}`
  const text = `${heading} ${hit.text}`
  if (context.scene === 'general') {
    return Array.from(segmenter.segment(context.topicQuestion.toLowerCase()))
      .filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2 && !commonWords.test(segment))
      .filter(({ segment }) => text.toLowerCase().includes(segment)).length
  }

  const anchor = sceneEvidence[context.scene]
  if (!anchor.test(text)) return 0

  // A training or handover passage may mention trials without covering the booking checklist.
  if (context.scene === 'trial' && /交接|带教|新人|演练|关系|资料出处/.test(heading)
    && !/试听(?:前|预约|准备|核对)|预约试听/.test(hit.section)) return 0

  const relevance = anchor.test(hit.section) ? 3 : anchor.test(heading) ? 2 : 1
  return relevance
}

export async function retrieveEvidence(context: AgentContext, search: Search, runId: string, signal: AbortSignal,
  onScopeCheck?: () => void, rankEvidence?: EvidenceRanker, guide?: BusinessEvidenceGuide) {
  const hits = new Map<string, { hit: SearchMatch; score: number }>()
  const guidedHits = new Map<string, SearchMatch>()
  const conditions = { ...(context.campus ? { campus: context.campus } : {}), ...(context.format ? { format: context.format } : {}) }

  async function collect(query: string, guidedOnly = false) {
    if (!query) return
    signal.throwIfAborted()
    const matches = await search(runId, query, signal, Object.keys(conditions).length ? conditions : undefined)
    signal.throwIfAborted()
    if (matches.length) onScopeCheck?.()
    for (const hit of matches) {
      if (!fitsKnownScope(context, hit)
        && (context.intent !== 'trial_rule' || !potentialApprovalScenarios(context, hit).length)) continue
      const key = JSON.stringify([hit.documentId, hit.version, hit.passageId])
      if (guide && matchesBusinessEvidence(guide, hit) && !guidedHits.has(key)) guidedHits.set(key, hit)
      if (guidedOnly) continue
      const score = matchScore(context, hit)
      if (score > 0 && !hits.has(key)) hits.set(key, { hit, score })
    }
    signal.throwIfAborted()
  }

  // Local checklist queries already target preparation evidence. Keep their normal
  // search budget while looking for the more specific guide among the same hits.
  const useGuideQuery = guide && (guide.task !== 'trialPreparation' || rankEvidence)
    && guide.query !== context.primaryQuery && guide.query !== context.fallbackQuery
  if (useGuideQuery) await collect(guide.query, true)
  if (guidedHits.size) return { passages: [...guidedHits.values()], matchedGuide: guide }

  await collect(context.primaryQuery)
  if (guidedHits.size) return { passages: [...guidedHits.values()], matchedGuide: guide }
  const firstHits = [...hits.values()]
  const hasUsefulEvidence = firstHits.some(({ hit }) => {
    if (context.intent === 'trial_rule') {
      return approvalSteps(context, hit).some((step) => !context.asksWhetherCanBook || step.approval === 'required' || step.allowsDirectBooking)
    }
    const steps = preparationSteps(context, hit)
    return context.intent === 'trial_checklist' ? trialChecklistFields(steps).length > 0 : steps.length > 0
  })
  const shouldRephrase = !hasUsefulEvidence
    || (context.intent === 'trial_rule' && (!context.campus || !context.format))
    || (context.scene !== 'general' && !firstHits.some(({ score }) => score >= 3))
  if (shouldRephrase && context.fallbackQuery !== context.primaryQuery) await collect(context.fallbackQuery)

  if (guidedHits.size) return { passages: [...guidedHits.values()], matchedGuide: guide }
  const matches = [...hits.values()].sort((left, right) => Number(left.hit.category === 'leader_script')
    - Number(right.hit.category === 'leader_script') || right.score - left.score
    || Number(right.hit.status === 'reviewed') - Number(left.hit.status === 'reviewed')).map(({ hit }) => hit)
  return { passages: rankEvidence ? rankEvidence(matches, context.topicQuestion) : matches }
}
