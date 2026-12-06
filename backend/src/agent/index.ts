import { setTimeout as delay } from 'node:timers/promises'
import type { AgentAdapter, AgentResult } from '../contracts.js'
import { isLinkedKnowledgeId } from '../team-knowledge.js'
import { generateAnswer, generateGuidedAnswer, verificationAnswer } from './answer.js'
import { appointmentChangeClarifications } from './appointment-change.js'
import { activeAttachment, attachmentAnswer, readAttachment, readsAttachmentDirectly } from './attachment-reader.js'
import { businessEvidenceGuide } from './business-evidence.js'
import { composeBusinessAnswer, shouldComposeBusinessAnswer } from './compose.js'
import { isConditionReply, prepareContext, withClassifiedScene } from './context.js'
import { answerConversation, businessDraft, checklistTopic, isDraftRequest, previousTaskTurn, routeConversation } from './dialogue.js'
import type { ModelClient } from './model-client.js'
import { applyPersonalMemory } from './personal-memory.js'
import { retrieveEvidence } from './retrieval.js'
import type { EvidenceRanker, Search, SearchMatch } from './retrieval.js'
import { classifyRoute } from './router.js'

export function createAcademicAgent(options: {
  search: Search; model?: ModelClient; chunkDelay?: number; rankEvidence?: EvidenceRanker
}): AgentAdapter {
  return {
    async generate(input, onDelta, signal, onPhase) {
      signal.throwIfAborted()
      if (!options.model && input.question === '模拟故障') {
        await delay(options.chunkDelay === 0 ? 0 : 250, undefined, { signal })
        throw new Error('Simulated agent failure')
      }

      const attachment = activeAttachment(input)
      const previous = input.attachment ? undefined : previousTaskTurn(input.history)?.answer?.attachmentEvidence
      const observed = attachment ? await readAttachment(attachment, input.question, options.model, signal, previous) : undefined
      let context = prepareContext(input, observed)
      const candidateGuide = businessEvidenceGuide(context)
      const guide = options.rankEvidence || candidateGuide?.task === 'classOutcome' ? candidateGuide : undefined
      const askAppointmentChange = context.intent !== 'actual_record' && context.appointmentChange?.action === 'clarify'
      let route = context.intent === 'actual_record' || guide || context.appointmentChange
        ? 'business' : routeConversation(context, Boolean(observed), Boolean(options.rankEvidence))
      if (options.model) {
        const classified = await classifyRoute(context, route, options.model, signal, {
          hasAttachment: Boolean(attachment), hasGuide: Boolean(candidateGuide),
          hasChecklistTopic: Boolean(checklistTopic(context.question, input.history)),
        })
        route = classified.route
        context = withClassifiedScene(context, classified.scene)
      }
      const direct = observed && context.intent !== 'actual_record' && (readsAttachmentDirectly(input.question, context.intent)
        || (context.intent === 'method' && isConditionReply(input.question)))
      let passages: SearchMatch[] = []
      if (route === 'business' && context.intent !== 'actual_record' && !direct && !askAppointmentChange) {
        onPhase?.('retrieving')
        passages = await retrieveEvidence(context, options.search, input.runId, signal, () => onPhase?.('checking_scope'), options.rankEvidence, guide)
      }
      const answerModel = passages.some(({ documentId }) => isLinkedKnowledgeId(documentId)) ? undefined : options.model
      onPhase?.('composing')
      let answer: AgentResult
      if (route !== 'business') {
        answer = await answerConversation(route, context, input, options.model, signal)
      } else if (context.intent === 'actual_record') {
        answer = verificationAnswer(context.topicQuestion)
      } else if (observed && direct) {
        answer = attachmentAnswer(observed)
      } else if (askAppointmentChange) {
        answer = {
          kind: 'needs_more_info', title: '先确认家长的安排',
          steps: ['可以先回复「收到，我先记下原时间不方便。」'],
          followUp: '家长是想取消这次试听，还是想改期？',
          clarifications: appointmentChangeClarifications, referenceIds: [],
        }
      } else if (guide?.task === 'trialPreparation') {
        answer = await generateAnswer({ ...context, intent: 'trial_checklist' }, passages, undefined, signal)
      } else if (guide) {
        answer = generateGuidedAnswer(context, guide, passages)
      } else {
        answer = await generateAnswer(context, passages, answerModel, signal)
      }
      if (route === 'business' && !guide && !askAppointmentChange && !answer.deliverable
        && answer.kind !== 'attachment_read' && answer.kind !== 'needs_verification' && isDraftRequest(context.question)) {
        const draft = businessDraft(context)
        if (draft) answer.steps.unshift(`给家长的回复草稿：${draft}`)
      }
      let result = applyPersonalMemory(answer, context, input.personalMemory)
      if (observed) {
        const effectiveConditions = { ...(context.campus ? { campus: context.campus } : {}), ...(context.format ? { format: context.format } : {}) }
        const { sourceText, ...evidence } = observed
        result.attachmentEvidence = { ...evidence, effectiveConditions,
          ...(observed.mediaType.startsWith('image/') && sourceText ? { sourceText } : {}) }
      }

      if (options.model && shouldComposeBusinessAnswer(result, context)) {
        result = await composeBusinessAnswer(result, context, input.history, options.model, signal)
      } else if (result.kind !== 'conversation' && result.kind !== 'attachment_read') {
        result.conclusion = result.title
        if (!result.deliverable && result.steps.length) {
          result.deliverable = { kind: 'steps', text: result.steps.join('\n') }
        }
      }
      const body = result.deliverable && result.deliverable.kind !== 'steps' ? [result.deliverable.text] : result.steps
      const visibleText = (result.kind === 'conversation' ? body : [result.conclusion ?? result.title, ...body, result.followUp])
        .filter(Boolean).join('\n\n')
      const characters = Array.from(visibleText)
      const chunkSize = Math.max(8, Math.ceil(characters.length / 100))
      for (let index = 0; index < characters.length; index += chunkSize) {
        await delay(options.chunkDelay ?? 24, undefined, { signal })
        onDelta(characters.slice(index, index + chunkSize).join(''))
      }
      return result
    },
  }
}
