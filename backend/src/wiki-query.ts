import { has, near, phrases } from './agent/terms.js'
import { withoutTeamSampleMetadata } from './agent/answer.js'
import type { AgentContext } from './agent/context.js'
import { fitsKnownScope } from './agent/evidence.js'
import type { SearchMatch } from './agent/retrieval.js'
import { isUsableKnowledgePassage, tokenize, type KnowledgePassage, type KnowledgeStore } from './knowledge.js'
import { priceScenarioId } from './wiki-ingest.js'
import { wikiSearchAliases } from './wiki-aliases.js'
import {
  canonicalScopeKey,
  formatScopeLabel,
  isStructuredScenarioId,
  MAX_SCENARIO_BODY_LENGTH,
  normalizeQuoteText,
  parseAndValidateStructuredScenarioBody,
  SCENARIO_OBSERVATION_LIMIT,
} from './wiki-scenario.js'
import type { WikiPage, WikiSource, WikiStore } from './wiki-store.js'

export type WikiGuide = Pick<WikiPage, 'id' | 'kind' | 'title' | 'body'> & {
  version: number
  sourceKeys: WikiSource[]
  structured?: boolean
}

export type WikiContext<T = SearchMatch> = {
  mode: 'none' | 'price' | 'scenario'
  guides: WikiGuide[]
  passages: T[]
  isCurrent: () => boolean
}

export const priceConcern = {
  test: (text: string) => has(text, '嫌贵', '太贵', '有点贵', '好贵', '觉得贵', '总价', '费用高', '讲价', '砍价',
    '便宜点', '预算不够', '价格异议', '分期') || near(text, '价格', 3, '高'),
}
const priceQueries = phrases(['线上', '线下'], ['', '课', '课程', '班'], ['', '的'], ['学费', '价格', '多少钱', '优惠', '报价'])

const MAX_PAGES = 5
const MAX_PASSAGES = 6
const LEGACY_BODY_LIMIT = 1_600

function passageMapKey(key: WikiSource): string {
  return `${key.documentId}\0${key.version}\0${key.passageId}`
}

function emptyWikiContext(): WikiContext<KnowledgePassage> {
  return { mode: 'none', guides: [], passages: [], isCurrent: () => true }
}

function resolveApplicablePagePassages(
  page: WikiPage & { version: number },
  knowledge: KnowledgeStore,
  context: AgentContext,
): KnowledgePassage[] | null {
  const structured = isStructuredScenarioId(page.id)
  if (!page.sources.length) {
    return structured ? null : []
  }

  const resolved: KnowledgePassage[] = []
  let uniformScope: string | null = null
  for (const key of page.sources) {
    if (!knowledge.isCurrent(key.documentId, key.version)) return null
    const hit = knowledge.preview(key.documentId, key.version, key.passageId)
    if (
      !hit
      || hit.status !== 'reviewed'
      || hit.category !== 'policy'
      || hit.visibility === 'personal'
      || !isUsableKnowledgePassage(hit.text)
      || !fitsKnownScope(context, { ...hit, referenceId: '' })
    ) {
      return null
    }
    if (structured) {
      const scopeKey = canonicalScopeKey(hit.scope)
      if (!scopeKey) return null
      if (uniformScope === null) uniformScope = scopeKey
      else if (uniformScope !== scopeKey) return null
    }
    resolved.push(hit)
  }

  if (structured) {
    if (page.body.length > MAX_SCENARIO_BODY_LENGTH) return null
    try {
      const scopeLabel = formatScopeLabel(resolved[0]!.scope)
      const parsed = parseAndValidateStructuredScenarioBody(page.body, resolved, scopeLabel)
      const allItems = [...parsed.verifiedItems, ...parsed.exceptions]
      for (const item of allItems) {
        const sourceHit = resolved[item.ordinal - 1]
        if (!sourceHit) return null
        const visibleText = withoutTeamSampleMetadata({ ...sourceHit, referenceId: '' })
          .text.trim().slice(0, SCENARIO_OBSERVATION_LIMIT)
        if (!normalizeQuoteText(visibleText).includes(normalizeQuoteText(item.quote))) {
          return null
        }
      }
    } catch {
      return null
    }
  }
  return resolved
}

function kindPriority(kind: WikiPage['kind']): number {
  if (kind === 'scenario') return 3
  if (kind === 'policy') return 2
  if (kind === 'strategy' || kind === 'workflow') return 1
  return 0
}

const GENERIC_MATCH_TOKENS = new Set([
  '线上', '线下', '上班', '下班', '线上班', '线下班',
  '校区', '全部', '规定', '说明', '标准', '流程', '口径', '通则', '政策', '制度',
])

function scoreCandidatePage(
  page: WikiPage,
  query: string,
  normQuery: string,
  queryTokens: ReadonlySet<string>,
): { tier: number; specificity: number } | null {
  let bestTier = 0
  let bestSpecificity = 0
  if (page.id === 'edu-review-pricing' && has(query, ...priceQueries)) {
    bestTier = 3
    bestSpecificity = 4
  }
  const allowFuzzy = isStructuredScenarioId(page.id) && page.kind === 'scenario'

  for (const rawTerm of [page.title, ...wikiSearchAliases(page.id, page.aliases)]) {
    const normTerm = rawTerm.normalize('NFKC').trim().toLowerCase()
    if (!normTerm) continue

    let tier = 0
    let specificity = 0
    if (normTerm === normQuery) {
      tier = 4
      specificity = normTerm.length
    } else if (normTerm.length >= 2 && normQuery.includes(normTerm)) {
      tier = 3
      specificity = normTerm.length
    } else if (allowFuzzy) {
      const termTokens = tokenize(normTerm)
      if (termTokens.length >= 2) {
        let matched = 0
        let topicTotal = 0
        let topicMatched = 0
        for (const token of termTokens) {
          const isGeneric = GENERIC_MATCH_TOKENS.has(token)
          if (!isGeneric) topicTotal += 1
          if (queryTokens.has(token)) {
            matched += 1
            if (!isGeneric) topicMatched += 1
          }
        }
        const coverage = matched / termTokens.length
        const topicCoverage = topicTotal > 0 ? topicMatched / topicTotal : 0
        if (matched >= 2 && coverage >= 0.65 && topicMatched >= 1 && (topicTotal < 2 || topicCoverage >= 0.5)) {
          tier = 2
          specificity = topicMatched * 100 + Math.round(coverage * 100)
        }
      }
    }

    if (tier > bestTier || (tier === bestTier && specificity > bestSpecificity)) {
      bestTier = tier
      bestSpecificity = specificity
    }
  }

  if (bestTier === 0 && page.kind === 'source' && page.title.includes(query) && query.length >= 3) {
    bestTier = 1
    bestSpecificity = query.length
  }

  return bestTier > 0 ? { tier: bestTier, specificity: bestSpecificity } : null
}

function toGuide(page: WikiPage & { version: number }): WikiGuide {
  const structured = isStructuredScenarioId(page.id)
  return {
    id: page.id,
    version: page.version,
    kind: page.kind,
    title: page.title,
    body: structured ? page.body : page.body.slice(0, LEGACY_BODY_LIMIT),
    sourceKeys: page.sources,
    ...(structured ? { structured: true } : {}),
  }
}

function buildContextFromPrimary(
  primary: WikiPage & { version: number },
  primaryPassages: KnowledgePassage[],
  mode: 'price' | 'scenario',
  wiki: WikiStore,
  knowledge: KnowledgeStore,
  context: AgentContext,
): WikiContext<KnowledgePassage> {
  const passages = new Map<string, KnowledgePassage>()
  for (const hit of primaryPassages) {
    passages.set(passageMapKey(hit), hit)
  }
  if (passages.size > MAX_PASSAGES) return emptyWikiContext()

  const selectedPages: Array<WikiPage & { version: number }> = [primary]
  const visitedIds = new Set<string>([primary.id])
  const guides: WikiGuide[] = []
  if (primary.kind !== 'source') guides.push(toGuide(primary))

  // Follow at most one hop of links, enforcing whole-page applicability and total evidence budget.
  for (const linkId of primary.links) {
    if (selectedPages.length >= MAX_PAGES) break
    if (visitedIds.has(linkId)) continue
    visitedIds.add(linkId)
    const linked = wiki.current(linkId)
    if (!linked) continue
    const linkedPassages = resolveApplicablePagePassages(linked, knowledge, context)
    if (!linkedPassages) continue

    let additional = 0
    for (const hit of linkedPassages) {
      if (!passages.has(passageMapKey(hit))) additional += 1
    }
    if (passages.size + additional > MAX_PASSAGES) continue

    for (const hit of linkedPassages) {
      passages.set(passageMapKey(hit), hit)
    }
    selectedPages.push(linked)
    if (linked.kind !== 'source') guides.push(toGuide(linked))
  }

  const passageList = [...passages.values()]
  if (!guides.length && !passageList.length) return emptyWikiContext()

  return {
    mode: guides.length ? mode : 'none',
    guides,
    passages: passageList,
    isCurrent: () =>
      selectedPages.every(page => wiki.current(page.id)?.version === page.version)
      && passageList.every(hit =>
        knowledge.isCurrent(hit.documentId, hit.version)
        && knowledge.preview(hit.documentId, hit.version, hit.passageId) !== null),
  }
}

// Follow one hop. A page can guide discovery, but only a real passage can receive a citation.
export function wikiContext(wiki: WikiStore, knowledge: KnowledgeStore, context: AgentContext): WikiContext<KnowledgePassage> {
  const query = context.topicQuestion.slice(0, 1000).trim()
  if (!query) return emptyWikiContext()

  if (priceConcern.test(query)) {
    const pricePage = wiki.current(priceScenarioId)
    if (pricePage) {
      const resolved = resolveApplicablePagePassages(pricePage, knowledge, context)
      if (resolved) {
        return buildContextFromPrimary(pricePage, resolved, 'price', wiki, knowledge, context)
      }
    }
  }

  // Score all non-stale published pages first, then load & verify evidence only for matching candidates.
  const normQuery = query.normalize('NFKC').toLowerCase()
  const queryTokens = new Set(tokenize(query))
  const scored: Array<{
    page: WikiPage & { version: number }
    tier: number
    priority: number
    specificity: number
  }> = []

  for (const page of wiki.pages()) {
    if (page.stale || page.id === priceScenarioId) continue
    const score = scoreCandidatePage(page, query, normQuery, queryTokens)
    if (!score) continue
    scored.push({
      page,
      tier: score.tier,
      priority: kindPriority(page.kind),
      specificity: score.specificity,
    })
  }

  if (!scored.length) return emptyWikiContext()

  scored.sort((a, b) =>
    (b.tier - a.tier)
    || (b.priority - a.priority)
    || (b.specificity - a.specificity),
  )

  let best: {
    page: WikiPage & { version: number }
    passages: KnowledgePassage[]
    tier: number
    priority: number
    specificity: number
  } | null = null

  for (const candidate of scored) {
    if (best) {
      const sameRank = candidate.tier === best.tier
        && candidate.priority === best.priority
        && candidate.specificity === best.specificity
      if (!sameRank || best.page.kind === 'source') break
    }
    const passages = resolveApplicablePagePassages(candidate.page, knowledge, context)
    if (!passages || passages.length > MAX_PASSAGES) continue
    if (!best) {
      best = { ...candidate, passages }
      continue
    }
    // Ambiguous tie between equally specific applicable scenarios -> fall back to normal retrieval.
    return emptyWikiContext()
  }

  if (!best) return emptyWikiContext()
  return buildContextFromPrimary(best.page, best.passages, 'scenario', wiki, knowledge, context)
}
