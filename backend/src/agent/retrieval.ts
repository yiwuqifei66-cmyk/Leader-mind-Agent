import type { KnowledgePassage } from '../knowledge.js'
import type { AgentContext } from './context.js'

export type SearchMatch = KnowledgePassage & { referenceId: string }
export type Search = (runId: string, query: string, signal: AbortSignal) => SearchMatch[] | Promise<SearchMatch[]>

const sceneEvidence = {
  trial: /预约试听|试听预约|试听(?:前|条件|名额|核对)|咨询审核/,
  review_relation: /审核.{0,16}(?:关系|衔接|区别|区分|独立步骤)|两道审核/,
  handover: /交接|移交|接手/,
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
  const campusBonus = context.requestsLocalRule && context.campus && text.includes(context.campus) ? 3 : 0
  return relevance + campusBonus
}

function refersToCampus(hit: SearchMatch, campus: string): boolean {
  return `${hit.title} ${hit.section} ${hit.text}`.includes(campus)
}

export async function retrieveEvidence(context: AgentContext, search: Search, runId: string, signal: AbortSignal) {
  const hits = new Map<string, { hit: SearchMatch; score: number }>()

  async function collect(query: string) {
    if (!query) return
    signal.throwIfAborted()
    for (const hit of await search(runId, query, signal)) {
      const key = JSON.stringify([hit.documentId, hit.version, hit.passageId])
      const score = matchScore(context, hit)
      if (score > 0 && !hits.has(key)) hits.set(key, { hit, score })
    }
    signal.throwIfAborted()
  }

  await collect(context.primaryQuery)
  const campus = context.campus
  const hasScopedEvidence = campus ? [...hits.values()].some(({ hit }) => refersToCampus(hit, campus)) : false
  const shouldRephrase = !hits.size || (context.requestsLocalRule && !hasScopedEvidence)
    || (context.scene !== 'general' && ![...hits.values()].some(({ score }) => score >= 3))
  if (shouldRephrase && context.fallbackQuery !== context.primaryQuery) await collect(context.fallbackQuery)

  const passages = [...hits.values()].sort((left, right) => right.score - left.score
    || Number(right.hit.status === 'reviewed') - Number(left.hit.status === 'reviewed'))
    .slice(0, 5).map(({ hit }) => hit)
  return {
    passages,
    hasCampusEvidence: campus ? passages.some((hit) => refersToCampus(hit, campus)) : false,
  }
}
