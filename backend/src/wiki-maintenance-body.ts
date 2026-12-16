import { RequestError } from './contracts.js'
import {
  normalizeQuoteText,
  type EligibleScenarioSource,
  type StructuredScenarioItem,
} from './wiki-scenario.js'

export type ParsedScenarioLines = {
  scopeSummary: string
  verifiedItems: StructuredScenarioItem[]
  exceptions: StructuredScenarioItem[]
  conflictsAndUnknowns: string[]
}

export type ScenarioConflictNotice = {
  description: string
  ordinals: number[]
}

export type RemappedNotice = {
  text: string
  unresolved: boolean
}

export type OldAffectedItem = {
  documentId: string
  statement: string
  quote: string
}

const ALLOWED_HEADINGS = new Set(['适用范围', '已核实要点', '条件与例外', '冲突与待核实'])
const GROUNDED_ITEM_RE = /^-\s*\[S(\d+)\]\s*(.+?)\s*[｜|]\s*摘句\s*[：:]\s*(?:「([^」]+)」|『([^』]+)』|"([^"]+)")\s*$/u
const ORDINAL_MARKER_RE = /\[S(\d+)\]/gu

function hasLineBreak(text: string): boolean {
  return /[\r\n]/u.test(text)
}

export function parseStructuredScenarioLines(body: string): ParsedScenarioLines {
  const trimmed = body.trim()
  if (!trimmed) {
    throw new RequestError(400, 'INVALID_SCENARIO_BODY', '场景正文不能为空。')
  }

  let scopeSummary: string | undefined
  let currentSection: string | null = null
  const seenSections = new Set<string>()
  const verifiedItems: StructuredScenarioItem[] = []
  const exceptions: StructuredScenarioItem[] = []
  const conflictsAndUnknowns: string[] = []

  for (const rawLine of trimmed.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line) continue

    const headingMatch = /^##\s+(.+?)\s*$/u.exec(line)
    if (headingMatch) {
      const heading = headingMatch[1] ?? ''
      if (!ALLOWED_HEADINGS.has(heading) || seenSections.has(heading)) {
        throw new RequestError(400, 'INVALID_SCENARIO_SECTION', `场景正文包含无效或重复章节：${heading}。`)
      }
      seenSections.add(heading)
      currentSection = heading
      continue
    }

    if (!currentSection) {
      throw new RequestError(400, 'INVALID_SCENARIO_BODY', '场景正文缺少规范章节结构。')
    }

    if (currentSection === '适用范围') {
      if (scopeSummary !== undefined) {
        throw new RequestError(400, 'INVALID_SCENARIO_SCOPE', '「适用范围」仅允许单行规范范围说明。')
      }
      scopeSummary = line
      continue
    }

    if (currentSection === '已核实要点' || currentSection === '条件与例外') {
      const match = GROUNDED_ITEM_RE.exec(line)
      if (!match) {
        throw new RequestError(400, 'INVALID_SCENARIO_ITEM', `「${currentSection}」存在无法解析的条目格式。`)
      }
      const ordinal = Number(match[1])
      const statement = (match[2] ?? '').trim()
      const quote = (match[3] ?? match[4] ?? match[5] ?? '').trim()
      if (!Number.isInteger(ordinal) || ordinal < 1 || !statement || !quote) {
        throw new RequestError(400, 'INVALID_SCENARIO_ITEM', `「${currentSection}」条目缺少有效编号、结论或摘句。`)
      }
      const item: StructuredScenarioItem = { ordinal, statement, quote }
      if (currentSection === '已核实要点') verifiedItems.push(item)
      else exceptions.push(item)
      continue
    }

    if (currentSection === '冲突与待核实') {
      if (!line.startsWith('- ')) {
        throw new RequestError(400, 'INVALID_SCENARIO_ITEM', '「冲突与待核实」中的每一项都应以「- 」开头。')
      }
      const content = line.slice(2).trim()
      if (content) conflictsAndUnknowns.push(content)
    }
  }

  if (!scopeSummary) {
    throw new RequestError(400, 'INVALID_SCENARIO_SCOPE', '场景正文缺少「适用范围」章节。')
  }

  return { scopeSummary, verifiedItems, exceptions, conflictsAndUnknowns }
}

export function remapNoticeLine(
  line: string,
  ordinalMap: ReadonlyMap<number, number>,
  droppedOrdinals: ReadonlySet<number>,
): RemappedNotice {
  const markers = [...line.matchAll(ORDINAL_MARKER_RE)]
  if (!markers.length) return { text: line, unresolved: false }

  let anyDropped = false
  for (const match of markers) {
    const oldOrdinal = Number(match[1])
    if (droppedOrdinals.has(oldOrdinal)) anyDropped = true
  }

  const rewritten = line.replace(ORDINAL_MARKER_RE, (_full, rawNum: string) => {
    const oldOrdinal = Number(rawNum)
    if (droppedOrdinals.has(oldOrdinal)) {
      return `原依据 S${oldOrdinal}（已换版）`
    }
    const mapped = ordinalMap.get(oldOrdinal)
    return mapped !== undefined ? `[S${mapped}]` : `原依据 S${oldOrdinal}`
  })

  if (!anyDropped) {
    return { text: rewritten, unresolved: false }
  }
  const flagged = rewritten.startsWith('待人工复核：') ? rewritten : `待人工复核：${rewritten}`
  return { text: flagged, unresolved: true }
}

export function preserveSurvivingHumanItems(input: {
  oldItems: readonly OldAffectedItem[]
  selectedByDoc: ReadonlyMap<string, ReadonlyArray<{ candidateId: string; source: EligibleScenarioSource }>>
  refToNewOrdinal: ReadonlyMap<string, number>
  modelItems: readonly StructuredScenarioItem[]
}): StructuredScenarioItem[] {
  const result = input.modelItems.map(item => ({ ...item }))

  for (const oldItem of input.oldItems) {
    const normOldQuote = normalizeQuoteText(oldItem.quote)
    const docCandidates = input.selectedByDoc.get(oldItem.documentId) ?? []
    const matchedCandidate = docCandidates.find(c =>
      normalizeQuoteText(c.source.text).includes(normOldQuote),
    )
    if (!matchedCandidate) continue
    const targetOrdinal = input.refToNewOrdinal.get(matchedCandidate.candidateId)
    if (targetOrdinal === undefined) continue

    let replacedExisting = false
    for (let i = 0; i < result.length; i += 1) {
      const current = result[i]!
      if (current.ordinal === targetOrdinal && normalizeQuoteText(current.quote) === normOldQuote) {
        result[i] = { ordinal: targetOrdinal, statement: oldItem.statement, quote: oldItem.quote }
        replacedExisting = true
      }
    }
    if (!replacedExisting) {
      result.push({ ordinal: targetOrdinal, statement: oldItem.statement, quote: oldItem.quote })
    }
  }

  return result
}

function dedupeGroundedItems(items: readonly StructuredScenarioItem[]): StructuredScenarioItem[] {
  const seen = new Set<string>()
  const result: StructuredScenarioItem[] = []
  for (const item of items) {
    const key = `${item.ordinal}\0${item.statement}\0${item.quote}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result
}

export function assembleIncrementalScenarioBody(input: {
  scopeLabel: string
  retainedVerified: readonly StructuredScenarioItem[]
  addedVerified: readonly StructuredScenarioItem[]
  retainedExceptions: readonly StructuredScenarioItem[]
  addedExceptions: readonly StructuredScenarioItem[]
  retainedNotices: readonly string[]
  addedConflicts: readonly ScenarioConflictNotice[]
  addedUnknowns: readonly string[]
}): string {
  const verifiedItems = dedupeGroundedItems([...input.retainedVerified, ...input.addedVerified])
  const exceptions = dedupeGroundedItems([...input.retainedExceptions, ...input.addedExceptions])

  if (
    hasLineBreak(input.scopeLabel)
    || verifiedItems.some(item => hasLineBreak(item.statement) || hasLineBreak(item.quote))
    || exceptions.some(item => hasLineBreak(item.statement) || hasLineBreak(item.quote))
    || input.retainedNotices.some(hasLineBreak)
    || input.addedConflicts.some(conflict => hasLineBreak(conflict.description))
    || input.addedUnknowns.some(hasLineBreak)
  ) {
    throw new RequestError(400, 'INVALID_SCENARIO_BODY', '场景条目与范围说明不能包含换行符。')
  }

  const sections: string[] = [
    '## 适用范围',
    input.scopeLabel.trim(),
    '',
    '## 已核实要点',
    ...verifiedItems.map(item => `- [S${item.ordinal}] ${item.statement}｜摘句：「${item.quote}」`),
  ]

  if (exceptions.length) {
    sections.push(
      '',
      '## 条件与例外',
      ...exceptions.map(item => `- [S${item.ordinal}] ${item.statement}｜摘句：「${item.quote}」`),
    )
  }

  const noticeLines: string[] = []
  const seenNotices = new Set<string>()
  const pushNotice = (text: string) => {
    const trimmed = text.trim()
    if (!trimmed || seenNotices.has(trimmed)) return
    seenNotices.add(trimmed)
    noticeLines.push(`- ${trimmed}`)
  }

  for (const retained of input.retainedNotices) {
    pushNotice(retained)
  }
  for (const conflict of input.addedConflicts) {
    const refs = conflict.ordinals.map(n => `[S${n}]`).join('、')
    pushNotice(`冲突：${conflict.description.trim()}${refs ? `（涉及 ${refs}）` : ''}`)
  }
  for (const unknown of input.addedUnknowns) {
    const trimmed = unknown.trim()
    if (!trimmed) continue
    pushNotice(trimmed.startsWith('待核实：') ? trimmed : `待核实：${trimmed}`)
  }

  if (noticeLines.length) {
    sections.push('', '## 冲突与待核实', ...noticeLines)
  }

  return sections.join('\n').trim()
}
