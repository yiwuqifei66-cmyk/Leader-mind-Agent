import type { KnowledgePassage } from '../knowledge.js'
import type { SearchConditions } from '../contracts.js'

export type SearchMatch = KnowledgePassage & { referenceId: string }
export type Search = (runId: string, query: string, signal: AbortSignal, conditions?: SearchConditions) => SearchMatch[] | Promise<SearchMatch[]>
export type EvidenceRanker = (matches: readonly SearchMatch[], query: string) => SearchMatch[]
