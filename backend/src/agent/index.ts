import { RequestError, validateResult, type AgentAdapter, type AgentInput, type AgentResult, type DownloadableFile } from '../contracts.js'
import { isUsableKnowledgePassage } from '../knowledge.js'
import type { WikiContext } from '../wiki-query.js'
import { normalizeWebSearchHits, type WebSearchProvider } from '../web-search.js'
import type { ModelClient } from './model-client.js'
import type { AgentContext } from './context.js'
import type { Diagnose } from './diagnostics.js'
import type { EvidenceRanker, Search, SearchMatch } from './retrieval.js'
import { applicable, fitsKnownScope } from './evidence.js'
import { attachmentAnswer, readAttachment } from './attachment-reader.js'
import { noticesForReferences, webReferenceNotice, sampleNotice, personalNotice, leaderScriptNotice, webOnlyNotice } from './answer.js'
import { planning, composing, planSchema, claimSchema, readTasks, readReferences, verify,
  type Claim, type Task, type Verifier } from './loop.js'

type Options = {
  search: Search
  model?: ModelClient
  verifier?: Verifier
  verifierTimeoutMs?: number
  diagnose?: Diagnose
  rankEvidence?: EvidenceRanker
  webSearch?: WebSearchProvider
  wikiLookup?: (runId: string, context: AgentContext) => WikiContext | Promise<WikiContext>
  readDocument?: (runId: string, documentId: string, signal: AbortSignal) => SearchMatch[] | Promise<SearchMatch[]>
  fileCatalog?: (runId: string) => DownloadableFile[] | Promise<DownloadableFile[]>
  verifyReferences?: (runId: string, ids: readonly string[], signal: AbortSignal, hits: SearchMatch[]) => boolean | Promise<boolean>
}

function verifierTimeoutMs(override?: number) {
  const raw = process.env.AGENT_VERIFIER_TIMEOUT_MS
  const timeout = override ?? (raw && /^\d+$/.test(raw) ? Number(raw) : 0)
  // Node timers overflow to 1 ms above the signed 32-bit limit.
  return Number.isInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647 ? timeout : 15_000
}

// Check server-owned strings after assembly as well as the raw claim sequence.
// A model may split one notice across multiple fields or checklist rows.
function validateNoticeIsolation(candidate: AgentResult, claims: Claim[]) {
  const compact = (text: string) => Array.from(text).filter(char => char.trim()).join('')
  const reserved = [sampleNotice, personalNotice, leaderScriptNotice, webOnlyNotice, webReferenceNotice].map(compact)
  const fields = [
    candidate.title, candidate.conclusion, candidate.steps.join(''), candidate.followUp,
    candidate.deliverable?.text, claims.map(claim => claim.text).join(''),
  ]
  for (const value of fields) {
    if (!value) continue
    const text = compact(value)
    if (reserved.some(notice => text.includes(notice))) throw Error('Reserved notice')
  }
}

function fallback(): AgentResult {
  return { kind: 'needs_verification', title: '当前依据不足，暂时无法确认',
    steps: ['请联系有权限的教务人员，核实现行制度及对应业务记录。'], referenceIds: [] }
}

function commitmentGuidance(): AgentResult {
  const conclusion = '费用、名额或办理结果须先核实，暂不能向家长作出保证。'
  const steps = [
    '请向负责教务核实现行收费标准和免费适用条件。',
    '请有权限的人员在业务系统核对可预约名额及办理记录，再向家长反馈核实结果。',
  ]
  return { kind: 'needs_verification', title: conclusion, conclusion, steps,
    deliverable: { kind: 'steps', text: steps.join('\n') }, referenceIds: [] }
}

function recordGuidance(): AgentResult {
  const conclusion = '目前无法确认个人办理进度，请以业务系统记录为准。'
  const steps = [
    '请有权限的教务人员按学员和单号查找对应的业务记录。',
    '如涉及退款，请在退款申请及审批记录中核对该学员这一笔的当前节点和更新时间，到账情况请财务核对支付流水。',
  ]
  return { kind: 'needs_verification', title: conclusion, conclusion, steps,
    deliverable: { kind: 'steps', text: steps.join('\n') }, referenceIds: [] }
}

async function retrieve(options: Options, input: AgentInput, tasks: Task[], signal: AbortSignal) {
  const wiki: WikiContext[] = []
  const observed = new Map<string, SearchMatch>()
  const batches = await Promise.all(tasks.map(async task => {
    const context = { question: input.question, topicQuestion: task.query, ...task.scope }
    const queries = [...new Set([input.question, task.query])]
    const [snapshot, groups] = await Promise.all([
      options.wikiLookup?.(input.runId, context),
      Promise.all(queries.map(query => options.search(input.runId, query, signal, task.scope))),
    ])
    if (snapshot) wiki.push(snapshot)
    const hits = [...(snapshot?.passages ?? []), ...groups.flat()]
      .filter(hit => hit.referenceId && isUsableKnowledgePassage(hit.text) && fitsKnownScope(task.scope, hit))
      .filter(hit => task.intent === 'reference' || task.intent === 'file' || applicable(task.scope, hit, true))
    return options.rankEvidence?.(hits, task.query) ?? hits
  }))
  const seen = new Set<string>()
  for (const hit of batches.flat()) {
    const key = JSON.stringify([hit.documentId, hit.version, hit.passageId])
    if (seen.has(key)) continue
    if (observed.has(hit.referenceId)) throw Error('Ambiguous reference')
    seen.add(key)
    observed.set(hit.referenceId, structuredClone(hit))
  }
  return { observed, wiki }
}

function clarify(tasks: Task[], claims: Claim[], observed: Map<string, SearchMatch>, field: 'campus' | 'format'): AgentResult {
  for (const claim of claims) {
    const task = tasks.find(item => item.id === claim.taskId)!
    const hit = observed.get(claim.referenceIds[0]!)
    if (task.intent === 'conversation' || task.scope[field] || claim.referenceIds.length !== 1
      || !hit || !applicable(task.scope, hit, true) || !hit.text.includes(claim.text)) throw Error('Unsupported clarification')
  }
  const question = field === 'campus' ? '请补充所在校区。' : '请说明是线上还是线下。'
  return { kind: 'needs_more_info', title: '请补充办理条件', steps: [question],
    referenceIds: [...new Set(claims.flatMap(claim => claim.referenceIds))] }
}

function render(tasks: Task[], claims: Claim[], observed: Map<string, SearchMatch>): AgentResult {
  const intent = tasks[0]!.intent
  const ids = [...new Set(claims.flatMap(claim => claim.referenceIds))]
  const cited = ids.map(id => observed.get(id)!)
  const notices = noticesForReferences(cited, ids)
  const steps = claims.map(claim => {
    const task = tasks.find(item => item.id === claim.taskId)!
    const hits = claim.referenceIds.map(id => observed.get(id)!)
    if (task.intent === 'conversation' && tasks.length === 1 && !hits.length) return claim.text
    if (!hits.length || hits.some(hit => !fitsKnownScope(task.scope, hit))) throw Error('Missing source')
    if (task.intent !== 'reference' && task.intent !== 'file' && hits.some(hit => !applicable(task.scope, hit))) {
      throw Error('Untrusted policy')
    }
    if (task.intent !== 'method' && (hits.length !== 1 || !hits[0]!.text.includes(claim.text))) throw Error('Expected exact quote')
    switch (task.intent) {
      case 'checklist': return '□ ' + claim.text
      case 'parent_message': return '您好，相关安排如下。' + claim.text
      case 'reference': return '待核参考原文：' + claim.text
      default: return claim.text
    }
  })
  if (intent === 'conversation' && tasks.length === 1 && !ids.length) {
    return { kind: 'conversation', conversationMode: 'general', title: '回复', steps, referenceIds: [] }
  }
  const kind = tasks.length === 1 && (intent === 'checklist' || intent === 'parent_message') ? intent : 'steps'
  const title = kind === 'checklist' ? '办理清单' : kind === 'parent_message' ? '家长沟通草稿'
    : notices.length ? '资料参考，办理前请核实' : '教务答复'
  return { kind: 'answered', title, conclusion: title, steps, referenceIds: ids,
    excerpts: claims.flatMap(claim => claim.referenceIds.filter(id => observed.get(id)!.text.includes(claim.text))
      .map(referenceId => ({ referenceId, quote: claim.text }))),
    deliverable: { kind, text: steps.join('\n') }, notices }
}

export function createAcademicAgent(options: Options): AgentAdapter {
  return {
    async generate(input, onDelta, signal, onPhase) {
      signal.throwIfAborted()
      let stop!: () => void
      let verifying = false
      const cancelled = new Promise<AgentResult>((resolve, reject) => {
        stop = () => verifying ? resolve(fallback()) : reject(signal.reason)
        signal.addEventListener('abort', stop, { once: true })
      })
      try {
        const pending = run(input, onDelta, signal, phase => {
          verifying = phase === 'verifying_citations'
          onPhase?.(phase)
        })
        return await Promise.race([pending, cancelled])
      } finally {
        signal.removeEventListener('abort', stop)
      }
    },
  }

  async function run(input: AgentInput, onDelta: (text: string) => void, signal: AbortSignal,
    onPhase: Parameters<AgentAdapter['generate']>[3]) {
    signal.throwIfAborted()
    const { model, verifier, verifyReferences } = options
    if (!model || !verifier) return fallback()
    let candidate: AgentResult
    const generate: ModelClient['generate'] = async (request, abort) => {
      abort.throwIfAborted()
      try {
        return await model.generate(request, abort)
      } catch {
        abort.throwIfAborted()
        throw new RequestError(502, 'INVALID_AGENT_RESULT', '回复格式暂时无法校验，请重试。')
      }
    }
    try {
      onPhase?.('checking_scope')
      const file = input.attachment ?? input.previousAttachment
      const prior = input.history.at(-1)?.answer?.attachmentEvidence
      const attachment = file && await readAttachment(file, model, signal, prior)
      const history = input.history.slice(-12).map(({ question, answer }) => ({
        question, ...(answer && { answer: { kind: answer.kind, title: answer.title,
          steps: answer.steps.join('\n').slice(0, 3200), followUp: answer.followUp } }),
      }))
      const context = { question: input.question, history, personalMemory: input.personalMemory, attachment }
      const tasks = readTasks(await generate({ instructions: planning, input: JSON.stringify(context),
        reasoningEffort: 'medium', schema: planSchema }, signal)).map(task => ({ ...task, missing: [] }))
      signal.throwIfAborted()
      options.diagnose?.('input', { tasks: tasks.length })
      const hasRecord = tasks.some(task => task.intent === 'actual_record')
      const searchable = hasRecord
        ? tasks.filter(task => task.intent !== 'actual_record' && task.intent !== 'conversation')
        : tasks
      if (!searchable.length) return recordGuidance()
      onPhase?.('retrieving')
      const evidence = await retrieve(options, input, searchable, signal)
      signal.throwIfAborted()
      if (tasks.some(task => task.commitmentRisk)) return commitmentGuidance()
      if (hasRecord) return recordGuidance()

      let claims: Claim[] = []
      const wiki = evidence.wiki
      let observed = evidence.observed
      if (tasks.length === 1 && tasks[0]!.intent === 'attachment' && attachment) {
        candidate = attachmentAnswer(attachment)
      } else {
        const files = tasks.some(task => task.intent === 'file') ? await options.fileCatalog?.(input.runId) : undefined
        signal.throwIfAborted()
        let selectedFile: DownloadableFile | undefined
        if (files && tasks.length === 1 && options.readDocument) {
          const matches = files.filter(item => item.fileName === tasks[0]!.query || item.title === tasks[0]!.query)
          if (matches.length !== 1) return fallback()
          selectedFile = matches[0]!
          const direct = await options.readDocument(input.runId, selectedFile.documentId, signal)
          observed = new Map(direct.filter(hit => isUsableKnowledgePassage(hit.text)).map(hit => [hit.referenceId, hit]))
        }
        signal.throwIfAborted()
        const facts = [...observed].map(([id, hit]) => ({ ...hit, id }))
        let webSources: AgentResult['webSources']
        if (input.webSearch && options.webSearch && !file && tasks.every(task => task.intent === 'method' || task.intent === 'conversation')) {
          onPhase?.('searching_web')
          webSources = normalizeWebSearchHits(await options.webSearch.search(input.question, signal))
            .map((hit, i) => ({ ...hit, id: 'web-' + (i + 1) }))
        }
        const guides = wiki.flatMap(item => item.guides).map(guide => ({
          ...guide,
          sourceReferences: guide.sourceKeys.map((key, index) => ({
            ...key, ordinal: 'S' + (index + 1),
            referenceId: facts.find(hit => hit.documentId === key.documentId &&
              hit.version === key.version && hit.passageId === key.passageId)?.id,
          })),
        }))
        onPhase?.('composing')
        const draft = readReferences(await generate({ instructions: composing, schema: claimSchema,
          reasoningEffort: 'medium', input: JSON.stringify({ ...context, tasks, facts, webSources, guides }) }, signal), tasks, observed)
        claims = draft.claims
        candidate = draft.clarification
          ? clarify(tasks, claims, observed, draft.clarification)
          : render(tasks, claims, observed)
        if (webSources?.length) {
          candidate.webSources = webSources
          candidate.notices = [...(candidate.notices ?? []), webReferenceNotice]
        }
        if (selectedFile) candidate.files = [selectedFile]
      }
      if ([candidate.title, ...candidate.steps, candidate.deliverable?.text ?? ''].join('').length > 32000) return fallback()
      validateResult(candidate)
      validateNoticeIsolation(candidate, claims)
      signal.throwIfAborted()
      onPhase?.('verifying_citations')
      const hits = candidate.referenceIds.map(id => observed.get(id)!)
      const current = async () => {
        signal.throwIfAborted()
        if (hits.length && (!verifyReferences || !await verifyReferences(input.runId, candidate.referenceIds, signal, hits))) return false
        for (const snapshot of wiki) {
          if (!await snapshot.isCurrent()) return false
        }
        return true
      }
      if (!await current()) return fallback()
      const facts = [...observed.values()].map(({ referenceId: id, text, scope, status }) => ({
        id, text, scope: scope ?? {}, status,
      }))
      const review = {
        tasks: tasks.map(task => ({ ...task, originalQuestion: input.question })),
        candidate: { ...candidate, claims },
        facts,
      }
      const passed = await verify(verifier, review, signal,
        verifierTimeoutMs(options.verifierTimeoutMs)).catch(() => false)
      signal.throwIfAborted()
      if (passed === 'commitmentRisk') return commitmentGuidance()
      if (!passed || !await current()) return fallback()
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof RequestError &&
        ['INVALID_AGENT_RESULT', 'ATTACHMENT_UNREADABLE', 'MODEL_IMAGE_UNSUPPORTED'].includes(error.code)) throw error
      return fallback()
    }
    signal.throwIfAborted()
    onDelta([candidate.title, ...candidate.steps].join('\n\n'))
    return candidate
  }
}
