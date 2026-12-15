import type { AgentContext } from './agent/context.js'
import { fitsKnownScope } from './agent/evidence.js'
import type { SearchMatch } from './agent/retrieval.js'
import { isUsableKnowledgePassage, type KnowledgePassage, type KnowledgeStore } from './knowledge.js'
import { priceScenarioId } from './wiki-ingest.js'
import type { WikiPage, WikiStore } from './wiki-store.js'

export type WikiContext<T = SearchMatch> = {
  guides: Pick<WikiPage, 'kind' | 'title' | 'body'>[]
  passages: T[]
  isCurrent: () => boolean
}

export const priceConcern = /嫌贵|太贵|有点贵|好贵|觉得贵|总价|费用高|价格.{0,3}高|讲价|砍价|便宜点|预算不够|价格异议|分期/u

// Follow one hop. A page can guide discovery, but only a real passage can receive a citation.
export function wikiContext(wiki: WikiStore, knowledge: KnowledgeStore, context: AgentContext): WikiContext<KnowledgePassage> {
  const query = context.topicQuestion.slice(0, 1000)
  const selected = priceConcern.test(query) ? wiki.current(priceScenarioId) : null
  const match = selected ?? wiki.search(query).find(page =>
    [page.title, ...page.aliases].some(term => query.includes(term)) ||
    (page.kind === 'source' && page.title.includes(query) && query.length >= 3))
  const pages = match ? [match] : []
  for (const id of match?.links ?? []) {
    if (pages.length >= 5) break
    const linked = wiki.current(id)
    if (linked) pages.push(linked)
  }
  const passages = new Map<string, KnowledgePassage>()
  const guides: WikiContext['guides'] = []
  for (const page of pages) {
    let applicable = !page.sources.length
    for (const key of page.sources) {
      const hit = knowledge.preview(key.documentId, key.version, key.passageId)
      if (!hit || hit.status !== 'reviewed' || hit.category !== 'policy' || hit.visibility === 'personal'
        || !isUsableKnowledgePassage(hit.text) || !fitsKnownScope(context, { ...hit, referenceId: '' })) continue
      applicable = true
      if (passages.size < 6) passages.set(JSON.stringify(key), hit)
    }
    if (applicable && page.kind !== 'source') {
      guides.push({ title: page.title, kind: page.kind, body: page.body.slice(0, 1600) })
    }
  }
  return {
    guides, passages: [...passages.values()],
    isCurrent: () => pages.every(page => wiki.current(page.id)?.version === page.version),
  }
}
