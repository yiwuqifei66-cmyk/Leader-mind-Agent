import { isMixedSourceAnswer, replySections } from './dialoguePresentation'
import type { DisplayAnswer } from './useWorkbench'

export const experienceCandidateEvent = 'leader:experience-candidate'

export interface ExperienceCandidate {
  conversationId: string
  runId?: string
  answerId: string
  situation: string
  conclusion: { title: string; steps: string[] }
  references: { documentId: string; version: string | number; passageId: string }[]
}

export function createActionDraft(answer: DisplayAnswer) {
  const { steps } = replySections(answer)
  const tasks = steps.map((step) => `- [ ] ${step.trim().replace(/\r?\n/g, '\n  ')}`)
  return [
    `# ${answer.title}`, '', ...tasks, '', '## 汇报', '',
    '已核对：___', '待确认：___', '跟进人：___', '计划完成时间：___',
  ].join('\n')
}

function sanitizeCandidateSituation(situation: string): string {
  const cleaned = situation.replace(/\r\n?/gu, '\n').trim()
  const lines = cleaned.split('\n').map((line) => line.trim()).filter(Boolean)
  if (lines.length <= 1 && cleaned.length <= 120) return cleaned
  const firstLine = lines[0] ?? cleaned
  return firstLine.length > 120 ? `${firstLine.slice(0, 119)}…` : firstLine
}

export function createExperienceCandidate(
  answer: DisplayAnswer, situation: string, conversationId: string, runId?: string,
): ExperienceCandidate | undefined {
  if (answer.kind !== 'answered' || !answer.id) return undefined
  if (isMixedSourceAnswer(answer)) return undefined
  if (answer.segments?.some((seg) => seg.sourceKind !== 'internal_policy' || seg.verified === false)) return undefined
  const references = answer.citations.flatMap((citation) => {
    if (!('documentId' in citation)) return []
    const { documentId, version, passageId } = citation
    return [{ documentId, version, passageId }]
  })
  if (references.length === 0) return undefined
  const { steps } = replySections(answer)
  return {
    conversationId, runId, answerId: answer.id, situation: sanitizeCandidateSituation(situation),
    conclusion: { title: answer.conclusion ?? answer.title, steps }, references,
  }
}
