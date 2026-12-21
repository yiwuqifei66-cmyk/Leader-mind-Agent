import { words, ordered, any } from './terms.js'
import { protectQuery } from './query.js'
import { setTimeout as delay } from 'node:timers/promises'
import { RequestError, validateResult } from '../contracts.js'
import type { AgentAdapter, AgentResult, DownloadableFile } from '../contracts.js'
import type { WebSearchProvider } from '../web-search.js'
import { generateAnswer, generateGuidedAnswer, isTeamKnowledgeId, verificationAnswer } from './answer.js'
import { appointmentChangeClarifications } from './appointment-change.js'
import { activeAttachment, attachmentAnswer, readAttachment, readsAttachmentDirectly } from './attachment-reader.js'
import { businessEvidenceGuide } from './business-evidence.js'
import { composeBusinessAnswer, shouldComposeBusinessAnswer } from './compose.js'
import { formatLabel, campusKey, getCampus, isConditionReply, prepareContext, withClassifiedScene } from './context.js'
import { answerConversation, independentQuestions, businessDraft, checklistTopic, fixedConversationDraft, isDraftRequest, previousTaskTurn, routeConversation } from './dialogue.js'
import { answerFileRequest, isFileRequest } from './file-request.js'
import { runKnowledgeLoop, type Catalog, type ReadDocument } from './loop.js'
import type { ModelClient } from './model-client.js'
import { applyPersonalMemory, retainAppliedMemory } from './personal-memory.js'
import { retrieveEvidence } from './retrieval.js'
import type { EvidenceRanker, Search, SearchMatch } from './retrieval.js'
import { classifyRoute, compareSuggestion, type SuggestTask, hasFixedBusinessPath } from './router.js'
import type { WikiContext } from '../wiki-query.js'
import type { AgentContext } from './context.js'
import { courseQuote, quoteGuidance, quoteRequest } from './wiki-quote.js'
import { priceDraftTopic, safePriceDraft } from './wiki-draft.js'
import { features } from './features.js'
import { diagnosticVersions, fragments, topics, type Diagnose, type GuardHit } from './diagnostics.js'
import { guardPolicyClaims, refundFallback } from './policy-guard.js'

export function createAcademicAgent(options: {
  suggestTask?: SuggestTask
  diagnose?: Diagnose
  search: Search; model?: ModelClient; chunkDelay?: number; rankEvidence?: EvidenceRanker
  catalog?: Catalog; readDocument?: ReadDocument
  webSearch?: WebSearchProvider
  wikiLookup?: (runId: string, context: AgentContext) => WikiContext | Promise<WikiContext>
  fileCatalog?: (runId: string) => DownloadableFile[] | Promise<DownloadableFile[]>
  verifyReferences?: (runId: string, referenceIds: readonly string[], signal: AbortSignal) => boolean | Promise<boolean>
}): AgentAdapter {
  return {
    async generate(input, onDelta, signal, onPhase, onThinking) {
      signal.throwIfAborted()
      if (!options.model && input.question === '模拟故障') {
        await delay(options.chunkDelay === 0 ? 0 : 250, undefined, { signal })
        throw new Error('Simulated agent failure')
      }

      const tasks = features().tasks && !input.attachment && independentQuestions(input.question)
      if (tasks) {
        const results: AgentResult[] = []
        const previous = previousTaskTurn(input.history)
        const unfinished = previous?.answer?.kind === 'needs_more_info' || previous?.answer?.kind === 'insufficient'
        const prior = unfinished && features().dialogue ? prepareContext({ ...input, question: previous.question,
          history: input.history.slice(0, input.history.indexOf(previous)) }) : undefined
        for (const task of tasks) {
          const current = prepareContext({ ...input, question: task.question, history: [] })
          const same = prior?.scene === (task.label === '试听' ? 'trial' : 'refund')
          const conditions = same ? [!current.campus && !task.question.includes('校区') && prior.campus,
            !current.format && formatLabel(prior.format)].filter(Boolean).join('') : ''
          const question = conditions + task.question
          // Avoid reclassifying or composing a mixed response under one business intent.
          const child = createAcademicAgent({ ...options, model: undefined,
            diagnose: options.diagnose && ((event, data) => options.diagnose?.(event, { ...data, subtask: task.label })),
          })
          results.push(await child.generate({ ...input, question, history: [] }, () => {}, signal, onPhase))
        }
        const steps = results.map((part, index) => [
          tasks[index]!.label + '：' + part.title, part.deliverable?.text ?? part.steps.join('\n'), part.followUp,
        ].filter(Boolean).join('\n'))
        const title = '试听与退费分别核实'
        const combined: AgentResult = {
          title, conclusion: title, steps, kind: results.every(part => part.kind === 'answered') ? 'answered' : 'insufficient',
          deliverable: { kind: 'steps', text: steps.join('\n\n') },
          notices: [...new Set(results.flatMap(part => part.notices ?? []))],
          referenceIds: [...new Set(results.flatMap(part => part.referenceIds))],
        }
        validateResult(combined)
        if (combined.referenceIds.length && options.verifyReferences
          && !await options.verifyReferences(input.runId, combined.referenceIds, signal)) {
          throw new RequestError(502, 'UNVERIFIED_ANSWER', '答复的资料依据暂时无法核实，请重试。')
        }
        signal.throwIfAborted()
        onDelta([title, ...steps].join('\n\n'))
        return combined
      }

      const attachment = activeAttachment(input)
      const previous = input.attachment ? undefined : previousTaskTurn(input.history)?.answer?.attachmentEvidence
      const observed = attachment ? await readAttachment(attachment, input.question, options.model, signal, previous) : undefined
      let context = prepareContext(input, observed)
      const { diagnose } = options
      const previousTask = previousTaskTurn(input.history)
      if (features().shadow && options.suggestTask && diagnose) {
        const prior = previousTask && prepareContext({ ...input, history: input.history.slice(0, input.history.indexOf(previousTask)),
          question: previousTask.question })
        void compareSuggestion(options.suggestTask, context, prior, signal, data => diagnose('input', { shadow: data }))
      }
      diagnose?.('input', { ...diagnosticVersions(), retained: input.history.length, previous: topics(previousTask?.question ?? ''),
        task: topics(context.topicQuestion), intent: context.intent, scene: context.scene,
        flags: features(), action: context.action ?? (context.correctedFrom ? 'correct' : context.topicQuestion !== context.question ? 'continue' : 'new'),
        pending: context.pending, unverifiedUniformity: context.unverifiedUniformity,
        campus: features().query ? context.campusScope : context.campus ? 'unvalidated' : 'unknown', format: context.format,
        source: observed ? 'attachment_or_dialogue' : 'dialogue' })
      const knowledgeLoopEnabled = Boolean(options.model && (options.catalog || options.readDocument))
      const last = input.history.at(-1)?.answer
      const previousQuote = last?.citations.some(hit => hit.documentId === 'team-edu-v1-course-pricing') ? last.title : undefined
      const request = !attachment && context.intent === 'method' && !isDraftRequest(input.question)
        ? quoteRequest(input.question, previousQuote) : undefined
      if (request?.channel && !request.exception) {
        context = { ...context, topicQuestion: request.channel + '课程价格是多少？',
          format: request.channel === '线上' ? 'online' : 'offline' }
      }
      const guide = context.continuation ? undefined : businessEvidenceGuide(context)
      const askAppointmentChange = context.intent !== 'actual_record' && context.appointmentChange?.action === 'clarify'
      const hasChecklistTopic = Boolean(checklistTopic(context.question, input.history))
      const fixedBusiness = hasFixedBusinessPath(context, { hasGuide: Boolean(guide), hasChecklistTopic })
      let route = context.intent === 'actual_record' || guide || context.appointmentChange
        ? 'business' : routeConversation(context, Boolean(observed), Boolean(options.rankEvidence))
      const direct = observed && context.intent !== 'actual_record' && (readsAttachmentDirectly(input.question, context.intent)
        || (context.intent === 'method' && isConditionReply(input.question)))
      if (knowledgeLoopEnabled && fixedBusiness && route !== 'social') route = 'business'

      let answer: AgentResult | undefined
      const observedSources = new Map<string, SearchMatch>()
      const model = options.model
      const fileCatalog = !fixedBusiness && !direct && route !== 'social' && route !== 'draft'
        && !isDraftRequest(input.question) && isFileRequest(input.question) ? options.fileCatalog : undefined
      let usedKnowledgeLoop = false
      let wiki: WikiContext | undefined
      let priceTopic: string | undefined
      if (options.wikiLookup && !fileCatalog && !fixedBusiness && !observed && route !== 'social') {
        priceTopic = priceDraftTopic(context, input)
        if (priceTopic) context = { ...context, topicQuestion: priceTopic }
        try {
          wiki = await options.wikiLookup(input.runId, context)
        } catch {
          // A damaged or unavailable index must not disable the normal knowledge tools.
          wiki = { mode: 'none', guides: [], passages: [], isCurrent: () => true }
        }
      }
      const activeWiki = wiki && (wiki.guides.length > 0 || wiki.passages.length > 0 || priceTopic) ? wiki : undefined
      const quote = !priceTopic && route !== 'draft' && !isDraftRequest(input.question)
        ? courseQuote(context, activeWiki) : undefined
      const priorMatches = !request?.followUp || last?.citations.some(hit => activeWiki?.passages.some(source =>
        source.documentId === 'team-edu-v1-course-pricing' && source.documentId === hit.documentId &&
        source.version === hit.version && source.passageId === hit.passageId))
      if (request && !priceTopic && !fileCatalog && (!quote || !priorMatches || request.exception || !request.channel)) {
        answer = quoteGuidance(!request.channel && !request.exception)
      } else if (quote) {
        answer = quote
        for (const passage of activeWiki!.passages) observedSources.set(passage.referenceId, passage)
      } else if (fileCatalog) {
        onPhase?.('retrieving')
        answer = await answerFileRequest({ ...options, input, signal, files: await fileCatalog(input.runId) })
      } else if (model && knowledgeLoopEnabled && route !== 'social' && !direct && !fixedBusiness) {
        try {
          answer = await runKnowledgeLoop({ ...options, model, input, context, signal, onPhase, observed: observedSources,
            onThinking: activeWiki?.guides.length ? undefined : onThinking, wiki: activeWiki, priceTopic })
        } catch (error) {
          signal.throwIfAborted()
          if (!priceTopic || (error instanceof RequestError && error.code !== 'MODEL_UNAVAILABLE')) throw error
          answer = safePriceDraft(priceTopic)
        }
        usedKnowledgeLoop = answer !== undefined
      } else if (priceTopic) {
        answer = safePriceDraft(priceTopic)
      }
      let generatedText = usedKnowledgeLoop
      if (answer) {
        onPhase?.('composing')
      } else {
        if (model) {
          const classified = await classifyRoute(context, route, model, signal, {
            hasAttachment: Boolean(attachment), hasGuide: Boolean(guide), hasChecklistTopic,
          })
          route = classified.route
          context = withClassifiedScene(context, classified.scene)
        }
        let passages: SearchMatch[] = []
        let matchedGuide: typeof guide
        if (route === 'business' && context.intent !== 'actual_record' && !direct && !askAppointmentChange) {
          onPhase?.('retrieving')
          const checkedCampuses = new Set<string>()
          const search: Search = async (id, query, abort, scope) => {
            query = protectQuery(context, query, diagnose)
            diagnose?.('tool', { proposed: 'rules', actual: 'search_knowledge', terms: topics(query),
              campus: Boolean(scope?.campus), format: scope?.format })
            const matches = await options.search(id, query, abort, scope)
            // Exact scope filters may hide an alias or a local exception beyond the search limit.
            const candidates = [...matches]
            if (features().retrieval && context.intent === 'trial_rule') {
              const alias = scope?.campus && !scope.campus.endsWith('校区') ? scope.campus + '校区' : undefined
              const hinted = !scope?.campus && matches.find(hit => hit.status === 'reviewed' &&
                hit.scope?.campus?.kind === 'specific' && getCampus(hit.title))
              const campus = alias || (hinted && getCampus(hinted.title))
              if (campus && !checkedCampuses.has(campusKey(campus))) {
                checkedCampuses.add(campusKey(campus))
                diagnose?.('tool', { proposed: 'rules', actual: 'search_knowledge', reason: 'check_local_scope',
                  terms: topics(query), campus: true, format: scope?.format })
                candidates.push(...await options.search(id, query, abort, { ...scope, campus }))
              }
            }
            diagnose?.('evidence', { candidates: fragments(candidates) })
            return candidates
          }
          const evidence = await retrieveEvidence(context, search, input.runId, signal,
            () => onPhase?.('checking_scope'), options.rankEvidence, guide)
          passages = evidence.passages
          diagnose?.('evidence', { selected: fragments(passages), filter: 'scope_relevance_rank',
            excluded: features().diagnostics ? evidence.excluded : undefined })
          for (const passage of passages) observedSources.set(passage.referenceId, passage)
          matchedGuide = evidence.matchedGuide
        }
        const answerModel = passages.some(({ documentId }) => isTeamKnowledgeId(documentId)) ? undefined : model
        onPhase?.('composing')
        if (!model && route === 'draft' && any(words('退款', '退费'), ordered('退还', '费')).test(context.topicQuestion)
          && words('家长').test(context.topicQuestion)) {
          answer = refundFallback(context.topicQuestion, true)
        } else if (route !== 'business') {
          generatedText = Boolean(model && route !== 'social' && route !== 'clarify'
            && !(route === 'draft' && fixedConversationDraft(context)))
          answer = await answerConversation(route, context, input, model, signal, onThinking)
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
        } else if (matchedGuide?.task === 'trialPreparation') {
          answer = await generateAnswer({ ...context, intent: 'trial_checklist' }, passages, undefined, signal)
        } else if (matchedGuide) {
          answer = generateGuidedAnswer(context, matchedGuide, passages)
        } else {
          answer = await generateAnswer(context, passages, answerModel, signal)
        }
        if (route === 'business' && !matchedGuide && !askAppointmentChange && !answer.deliverable
          && answer.kind !== 'attachment_read' && answer.kind !== 'needs_verification' && isDraftRequest(context.question)) {
          const draft = businessDraft(context)
          if (draft) answer.steps.unshift(`给家长的回复草稿：${draft}`)
        }
      }
      let result = fileCatalog ? answer : applyPersonalMemory(answer, context, input.personalMemory)
      if (observed && result.kind !== 'conversation') {
        const effectiveConditions = { ...(context.campus ? { campus: context.campus } : {}), ...(context.format ? { format: context.format } : {}) }
        const { sourceText, ...evidence } = observed
        result.attachmentEvidence = { ...evidence, effectiveConditions,
          ...(observed.mediaType.startsWith('image/') && sourceText ? { sourceText } : {}) }
      }

      // Keep the fixed rescheduling instructions intact, including the proposed time.
      if (model && !quote && !fileCatalog && !usedKnowledgeLoop && !context.appointmentChange
        && !(knowledgeLoopEnabled && fixedBusiness) && shouldComposeBusinessAnswer(result, context)) {
        generatedText = true
        result = await composeBusinessAnswer(result, context, input.history, model, signal, onThinking)
        result = retainAppliedMemory(result, input.personalMemory)
      }
      if (result.kind !== 'conversation' && result.kind !== 'attachment_read') {
        result.conclusion = result.title
        if (result.steps.length && !result.deliverable) {
          result.deliverable = { kind: 'steps', text: result.steps.join('\n') }
        }
      }
      if (wiki && !wiki.isCurrent()) {
        if (!priceTopic) throw new RequestError(409, 'WIKI_CHANGED', '引用资料已变化，请重新提问。')
        result = safePriceDraft(priceTopic)
      }
      const before = result
      let hit: GuardHit | undefined
      const skipped = fileCatalog || direct || result.kind === 'needs_verification' || result.kind === 'attachment_read'
      try {
        if (!skipped) result = guardPolicyClaims(context, result, observedSources, value => { hit = value },
          generatedText ? 'candidate' : 'local')
      } catch (error) {
        diagnose?.('output', { status: 'error', rule: 'policy.error' })
        throw error
      }
      const status = skipped ? 'skipped' : result === before ? 'pass' : 'replaced'
      diagnose?.('evidence', { cited: fragments(result.referenceIds.flatMap(id => observedSources.get(id) ?? [])) })
      diagnose?.('output', { before: topics(before.title), after: topics(result.title),
        beforeKind: before.kind, afterKind: result.kind, replaced: result !== before,
        retainedTask: context.scene === 'trial' ? words('试听', '试课').test(result.title) : undefined,
        ...(features().diagnostics ? { status } : {}),
        rule: result === before ? status : 'policy.other', ...hit })
      validateResult(result)
      const { deliverable, steps } = result
      const body = deliverable && (deliverable.kind !== 'steps' || deliverable.text !== steps.join('\n'))
        ? [deliverable.text] : steps
      const visibleText = (result.kind === 'conversation' ? body : [result.conclusion ?? result.title, ...body, result.followUp])
        .filter(Boolean).join('\n\n')
      if (result.kind === 'answered' && !result.referenceIds.length) {
        throw new RequestError(502, 'UNVERIFIED_ANSWER', '答复的资料依据暂时无法核实，请重试。')
      }
      if (result.referenceIds.length && options.verifyReferences
        && !await options.verifyReferences(input.runId, result.referenceIds, signal)) {
        signal.throwIfAborted()
        throw new RequestError(502, 'UNVERIFIED_ANSWER', '答复的资料依据暂时无法核实，请重试。')
      }
      signal.throwIfAborted()
      const characters = Array.from(visibleText)
      const chunkSize = Math.max(8, Math.ceil(characters.length / 100))
      for (let index = 0; index < characters.length; index += chunkSize) {
        if (options.chunkDelay) await delay(options.chunkDelay, undefined, { signal })
        onDelta(characters.slice(index, index + chunkSize).join(''))
      }
      return result
    },
  }
}
