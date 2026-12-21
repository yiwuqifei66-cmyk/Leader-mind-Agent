import { isDeepStrictEqual } from 'node:util'
import type { SearchConditions } from '../contracts.js'
import type { SearchMatch } from './retrieval.js'
import { isUsableKnowledgePassage, type KnowledgePassage } from '../knowledge.js'

export function fitsKnownScope(context: SearchConditions, hit: SearchMatch) {
  const { campus, format } = hit.scope ?? {}
  return (!context.campus || campus?.kind !== 'specific' || campus.names.includes(context.campus))
    && (!context.format || !format || format === 'any' || format === context.format)
}

export function applicable(context: SearchConditions, hit: SearchMatch) {
  const { campus, format } = hit.scope ?? {}
  return isUsableKnowledgePassage(hit.text) && hit.category === 'policy' && hit.visibility !== 'personal'
    && hit.status === 'reviewed' && (campus?.kind === 'all' ||
      (campus?.kind === 'specific' && !!context.campus && campus.names.includes(context.campus)))
    && (format === 'any' || (!!context.format && format === context.format))
}

export function sameSource(expected: KnowledgePassage, live: KnowledgePassage) {
  return live.documentId === expected.documentId && live.version === expected.version
    && live.passageId === expected.passageId && live.status === expected.status
    && live.category === expected.category && live.visibility === expected.visibility
    && live.source === expected.source && live.text === expected.text && live.title === expected.title && live.section === expected.section
    && isUsableKnowledgePassage(live.text) && isDeepStrictEqual(live.scope, expected.scope)
}
