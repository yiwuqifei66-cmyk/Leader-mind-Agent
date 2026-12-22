import type { AgentContext } from './agent/context.js'
import { fitsKnownScope } from './agent/evidence.js'
import type { SearchMatch } from './agent/retrieval.js'
import { isUsableKnowledgePassage, tokenize, type KnowledgePassage, type KnowledgeStore } from './knowledge.js'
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
  mode: 'none' | 'scenario'
  guides: WikiGuide[]
  passages: T[]
  isCurrent: () => boolean | Promise<boolean>
}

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
        const visibleText = sourceHit.text.trim().slice(0, SCENARIO_OBSERVATION_LIMIT)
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
  mode: 'scenario',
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

  // Score all non-stale published pages first, then load & verify evidence only for matching candidates.
  const queryTokens = new Set(tokenize(query))
  const scored: Array<{
    page: WikiPage & { version: number }
    tier: number
    priority: number
    specificity: number
  }> = []

  for (const page of wiki.pages()) {
    if (page.stale) continue
    const terms = tokenize([page.title, page.body].join(' '))
    const overlap = terms.filter(term => queryTokens.has(term)).length
    const score = overlap ? { tier: overlap, specificity: overlap / terms.length } : null
    if (!score) continue
    scored.push({
      page,
      tier: score.tier,
      priority: kindPriority(page.kind),
      specificity: score.specificity,
    })
  }

  if (!scored.length) return emptyWikiContext()

  const byRelevance = (a: typeof scored[number], b: typeof scored[number]) =>
    (b.tier - a.tier) || (b.priority - a.priority) || (b.specificity - a.specificity)
  scored.sort(byRelevance)

  // Preserve a leading structured scenario and ambiguous ties. For ordinary guides,
  // prefer a focused title to scattered body matches in a long overview.
  const first = scored[0]!
  if (!isStructuredScenarioId(first.page.id) && (!scored[1] || byRelevance(first, scored[1]) !== 0)) {
    for (const candidate of scored) {
      if (isStructuredScenarioId(candidate.page.id)) continue
      const matches = tokenize(candidate.page.title).filter(term => queryTokens.has(term)).length
      if (matches >= 2) candidate.tier += queryTokens.size + matches
    }
    scored.sort(byRelevance)
  }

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
