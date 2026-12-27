import { momentsId, momentsRequest, momentsDraft } from './moments.js'
import { ModelConnectionError, ModelHttpError, ModelOutputError } from './model-client.js'
import { RequestError, validateResult, type AgentAdapter, type AgentInput, type AgentResult, type AnswerAudience, type AnswerSegment, type DownloadableFile } from '../contracts.js'
import { isUsableKnowledgePassage } from '../knowledge.js'
import type { WikiContext } from '../wiki-query.js'
import { normalizeWebSearchHits, type WebSearchProvider } from '../web-search.js'
import type { ModelClient } from './model-client.js'
import type { AgentContext } from './context.js'
import type { Diagnose } from './diagnostics.js'
import type { EvidenceRanker, Search, SearchMatch } from './retrieval.js'
import { applicable, fitsKnownScope } from './evidence.js'
import { attachmentAnswer, readAttachment } from './attachment-reader.js'
import { noticesForReferences, webReferenceNotice, sampleNotice, personalNotice, leaderScriptNotice, webOnlyNotice, generalReferenceNotice } from './answer.js'
import { planning, cardSchema, bindCardDraft, compositionRules, planSchema, claimSchema, readTasks, readReferences, verify,
  isGeneralIntent, generalDraftSchema, generalWebDraftSchema, generalCompositionRules, readGeneralDraft,
  type Claim, type Task, type Verifier } from './loop.js'

type Options = {
  search: Search
  model?: ModelClient
  verifier?: Verifier
  runTimeoutMs?: number
  webSearchRunTimeoutMs?: number
  stepTimeoutMs?: number
  verifierTimeoutMs?: number
  diagnose?: Diagnose
  rankEvidence?: EvidenceRanker
  webSearch?: WebSearchProvider
  wikiLookup?: (runId: string, context: AgentContext) => WikiContext | Promise<WikiContext>
  readDocument?: (runId: string, documentId: string, signal: AbortSignal) => SearchMatch[] | Promise<SearchMatch[]>
  fileCatalog?: (runId: string) => DownloadableFile[] | Promise<DownloadableFile[]>
  verifyReferences?: (runId: string, ids: readonly string[], signal: AbortSignal, hits: SearchMatch[]) => boolean | Promise<boolean>
}

export function resolveRunBudget(modelId?: string, hasWebSearch = false, env: NodeJS.ProcessEnv = process.env) {
  const rawEnv = env.WORKBENCH_RUN_TIMEOUT_MS?.trim()
  const envMs = rawEnv && /^\d+$/.test(rawEnv) ? Number(rawEnv) : 0
  const validEnv = Number.isInteger(envMs) && envMs >= 10_000 && envMs <= 300_000 ? envMs : 0
  const slowRelay = Boolean(modelId?.startsWith('configured-'))
  if (!validEnv && !slowRelay) {
    return {
      runTimeoutMs: hasWebSearch ? 60_000 : 45_000,
      stepTimeoutMs: timeoutMs(env.AGENT_MODEL_STEP_TIMEOUT_MS, 25_000),
      verifierTimeoutMs: timeoutMs(env.AGENT_VERIFIER_TIMEOUT_MS, 15_000),
    }
  }
  const baseRun = validEnv || 90_000
  const runTimeoutMs = hasWebSearch ? Math.min(300_000, baseRun + (validEnv ? 15_000 : 30_000)) : baseRun
  const stepTimeoutMs = timeoutMs(env.AGENT_MODEL_STEP_TIMEOUT_MS,
    slowRelay ? Math.min(45_000, Math.max(15_000, Math.floor(baseRun * 0.4))) : 25_000)
  const verifierMs = timeoutMs(env.AGENT_VERIFIER_TIMEOUT_MS,
    Math.min(30_000, Math.max(15_000, Math.floor(baseRun * 0.28))))
  return { runTimeoutMs, stepTimeoutMs, verifierTimeoutMs: verifierMs }
}

function modelHttpRequestError(status: number): RequestError {
  if (status === 402) {
    return new RequestError(502, 'MODEL_QUOTA_EXCEEDED', '模型服务余额不足或配额已用尽，请联系管理员充值或切换其他模型后再试。')
  }
  if (status === 401 || status === 403) {
    return new RequestError(502, 'MODEL_AUTH_FAILED', '模型服务鉴权失败，请联系管理员检查 API Key 或权限配置。')
  }
  if (status === 429) {
    return new RequestError(503, 'MODEL_RATE_LIMITED', '模型服务当前请求过于频繁，请稍后重试。')
  }
  if (status >= 500) {
    return new RequestError(502, 'MODEL_UPSTREAM_ERROR', `模型服务暂时异常（HTTP ${status}），请稍后重试或切换模型。`)
  }
  return new RequestError(502, 'MODEL_UPSTREAM_ERROR', `模型服务请求失败（HTTP ${status}），请检查模型配置或稍后重试。`)
}

function timeoutMs(raw: string | undefined, fallback: number, override?: number) {
  const timeout = override ?? (raw && /^\d+$/.test(raw) ? Number(raw) : 0)
  // Node timers overflow to 1 ms above the signed 32-bit limit.
  return Number.isInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647 ? timeout : fallback
}

function verifierTimeoutMs(override?: number) {
  return timeoutMs(process.env.AGENT_VERIFIER_TIMEOUT_MS, 15_000, override)
}

// Check server-owned strings after assembly as well as the raw claim sequence.
// A model may split one notice across multiple fields or checklist rows.
function validateNoticeIsolation(candidate: AgentResult, claims: Claim[]) {
  const compact = (text: string) => Array.from(text).filter(char => char.trim()).join('')
  const reserved = [sampleNotice, personalNotice, leaderScriptNotice, webOnlyNotice, webReferenceNotice, generalReferenceNotice].map(compact)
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

function noModelGuidance(): AgentResult {
  const conclusion = '当前模式无法生成答复，请切换可用模型或查阅权威手册。'
  const steps = ['当前未启用推理模型（如本地规则模式），暂无法生成分析答复；请切换到可用模型后重试，或直接打开资料库查阅权威手册。']
  return {
    kind: 'needs_verification', title: conclusion, conclusion, steps,
    deliverable: { kind: 'steps', text: steps.join('\n') },
    segments: [{ id: 's1', audience: 'internal', sourceKind: 'verification', text: steps[0]!, verified: true }],
    referenceIds: [],
  }
}

function onlineTrialGuidance(): AgentResult {
  const conclusion = '目前不支持线上试听预约，请按现行线下或公开课流程核实。'
  const steps = [
    '真实业务没有线上试听预约通道，暂无法办理或承诺此类安排。',
    '如需安排体验或核对学员情况，请查阅现行公开课与线下预约规范，并按业务记录向负责教务确认当前可安排方式。',
  ]
  return {
    kind: 'needs_verification', title: conclusion, conclusion, steps,
    deliverable: { kind: 'steps', text: steps.join('\n') },
    segments: steps.map((text, i) => ({ id: `s${i + 1}`, audience: 'internal' as const, sourceKind: 'verification' as const, text, verified: true })),
    referenceIds: [],
  }
}

function unverifiedInternalGuidance(): AgentResult {
  const conclusion = '未在现行已审核制度中查到该项规则或活动报价，暂不能确认。'
  const steps = [
    '当前已审核内部知识库中未检索到对应的正式条款、活动收费或折扣依据，请勿自行报价或对外承诺。',
    '请向教务主管或负责同事核实最新正式通知后再作答复。',
  ]
  return {
    kind: 'needs_verification', title: conclusion, conclusion, steps,
    deliverable: { kind: 'steps', text: steps.join('\n') },
    segments: steps.map((text, i) => ({ id: `s${i + 1}`, audience: 'internal' as const, sourceKind: 'verification' as const, text, verified: true })),
    referenceIds: [],
  }
}

function momentsMixedGuidance(momentsTask: Task, otherTask?: Task): AgentResult {
  const otherLabel = otherTask?.query
    ? (/发票|开票/u.test(otherTask.query) ? '开票流程' : otherTask.query.replace(/[？?。！!]+$/gu, '').slice(0, 24))
    : '业务流程'
  const prompt = `建议分两次处理，你想先写朋友圈还是先查${otherLabel}？`
  return {
    kind: 'needs_more_info',
    title: '建议分两次处理',
    conclusion: prompt,
    steps: [prompt],
    followUp: '两项需求已为你保留，点下方选项即可分别处理。',
    clarifications: [
      { id: 'moments-first', label: '先写朋友圈', fill: momentsTask.query },
      ...(otherTask ? [{ id: 'other-first', label: `先查${otherLabel}`, fill: otherTask.query }] : []),
    ],
    segments: [{ id: 's1', audience: 'internal', sourceKind: 'verification', text: prompt, verified: true }],
    referenceIds: [],
  }
}

function momentsGuidance(): AgentResult {
  const title = '请先核实宣传内容'
  const text = '请提供已确认的服务细节，去掉优惠金额和结果承诺后再写朋友圈。'
  return { kind: 'needs_verification', title, conclusion: title, steps: [text],
    deliverable: { kind: 'steps', text }, referenceIds: [] }
}

function commitmentGuidance(hasRecord = false): AgentResult {
  if (hasRecord) {
    const conclusion = '个人办理进度和费用须按业务记录与协议确认，暂不能向家长作出保证。'
    const steps = [
      '请有权限的教务人员按学员和申请单号查业务系统，核对当前办理节点和更新时间。',
      '涉及退费时，对照已签协议和审批记录确认可退金额及违约金条款，再向家长反馈。',
    ]
    return { kind: 'needs_verification', title: conclusion, conclusion, steps,
      deliverable: { kind: 'steps', text: steps.join('\n') }, referenceIds: [] }
  }
  const conclusion = '考试结果、费用、名额或办理结果须先核实，暂不能向家长作出保证。'
  const steps = [
    '不能承诺考试结果、全额退费、免违约金或私自额外免费/折扣，相关事项以已签协议与现行制度为准。',
    '请向负责教务核实现行收费标准与适用条件，并在业务系统核对可预约名额及办理记录，再向家长反馈核实结果。',
  ]
  return { kind: 'needs_verification', title: conclusion, conclusion, steps,
    deliverable: { kind: 'steps', text: steps.join('\n') }, referenceIds: [] }
}

function refundReply(question: string): AgentResult | undefined {
  if (!/退[款费]/u.test(question) ||
      !/(?:发给|回复|回给|怎么回|如何回)家长|给家长(?:的(?:话|回复|微信)|发|写|回|说)|家长.*(?:怎么回|如何回|写.*话术)/u.test(question)) return
  const conclusion = '退费情况待核实，可先这样回复家长'
  const fees = /违约金|全额|免费/u.test(question)
    ? '您提到的退费金额和违约金，都得按已签的协议和正式流程办理，所以我没法在微信里先答应您具体能退多少、免哪些费用。'
    : ''
  const text = '您好，让您久等了，知道您惦记着这笔退费。我这就去核实最新进度，尽快给您回复。' + fees
  return { kind: 'needs_verification', title: conclusion, conclusion, steps: [text],
    deliverable: { kind: 'parent_message', text }, referenceIds: [] }
}

function recordGuidance(question?: string): AgentResult {
  if (!question || /退[款费]|到账|违约金/u.test(question)) {
    const conclusion = '目前无法确认个人办理进度，请以业务系统记录为准。'
    const steps = [
      '请有权限的教务人员按学员和单号查找对应的业务记录。',
      '如涉及退款，请在退款申请及审批记录中核对该学员这一笔的当前节点和更新时间，到账情况请财务核对支付流水。',
    ]
    return { kind: 'needs_verification', title: conclusion, conclusion, steps,
      deliverable: { kind: 'steps', text: steps.join('\n') }, referenceIds: [] }
  }
  const conclusion = '目前无法确认该学员的实时排课或办理记录，请以业务系统记录为准。'
  const steps = [
    '请有权限的教务人员按学员信息核对业务记录或排课表中的当前安排与最新状态。',
    '未核实实时记录前，暂不向家长或学员承诺具体结果，待确认后再作回复。',
  ]
  return { kind: 'needs_verification', title: conclusion, conclusion, steps,
    deliverable: { kind: 'steps', text: steps.join('\n') },
    segments: steps.map((text, i) => ({ id: `s${i + 1}`, audience: 'internal' as const, sourceKind: 'verification' as const, text, verified: true })),
    referenceIds: [] }
}

function isHandbook(hit: SearchMatch) {
  return hit.documentId === 'team-edu-v1-objection-cards' && hit.status === 'reviewed'
}

function isCompleteCard(hit: SearchMatch) {
  return isHandbook(hit) && hit.passageId !== 'p11' && hit.passageId !== 'p12'
    && !/速查|禁用/u.test(hit.section) && Boolean(cardBody(hit))
}

function cardBody(hit: SearchMatch) {
  const start = hit.text.search(/②\s*定心/u)
  if (start < 0) return ''
  const tail = hit.text.slice(start)
  const end = tail.search(/[⑤⑥⑦]/u)
  const body = (end > 0 ? tail.slice(0, end) : tail).trim()
  return /③[^]*④/u.test(body) ? body : ''
}

// Overlap only decides whether to skip model selection. Never reject a draft on this score.
function matchesTopic(card: SearchMatch, candidates: SearchMatch[], question: string) {
  const pairs = new Set(Array.from(question.replace(/同学|家长|回复|怎么/g, ' ').matchAll(/(?=([\p{L}]{2}))/gu),
    match => match[1]!))
  const score = (hit: SearchMatch) => {
    const topic = isCompleteCard(hit)
      ? hit.section + '\n' + hit.text.split('②')[0] + cardBody(hit)
      : hit.title + '\n' + hit.section + '\n' + hit.text
    return [...pairs].filter(pair => topic.includes(pair)).length
  }
  const linked = score(card)
  return linked >= 2 && candidates.every(other => other === card || score(other) < linked)
}

function draftFact(hit: SearchMatch) {
  if (!isCompleteCard(hit)) return { ...hit, id: hit.referenceId }
  const text = cardBody(hit)
  return { id: hit.referenceId, passageId: hit.passageId, section: hit.section, scope: hit.scope,
    status: hit.status, approvedCard: true, text }
}

async function retrieve(options: Options, input: AgentInput, tasks: Task[], signal: AbortSignal) {
  const wiki: WikiContext[] = []
  const observed = new Map<string, SearchMatch>()
  const batches = await Promise.all(tasks.map(async task => {
    if (task.intent === 'moments') {
      const hits = options.readDocument
        ? await options.readDocument(input.runId, momentsId, signal)
        : await options.search(input.runId, '朋友圈 ' + task.query, signal, task.scope)
      return hits.filter(hit => hit.referenceId && hit.documentId === momentsId && applicable(task.scope, hit))
    }
    const topicQuestion = tasks.length === 1 && task.intent === 'parent_message' ? input.question : task.query
    const context = { question: input.question, topicQuestion, ...task.scope }
    const queries = [...new Set([input.question, task.query])]
    const [snapshot, groups] = await Promise.all([
      options.wikiLookup?.(input.runId, context),
      Promise.all(queries.map(query => options.search(input.runId, query, signal, task.scope))),
    ])
    if (snapshot) wiki.push(snapshot)
    const hits = [...(snapshot?.passages ?? []), ...groups.flat()]
      .filter(hit => hit.referenceId && isUsableKnowledgePassage(hit.text) && fitsKnownScope(task.scope, hit))
      .filter(hit => task.intent === 'reference' || task.intent === 'file' || applicable(task.scope, hit, true))
    const ranked = options.rankEvidence?.(hits, topicQuestion) ?? hits
    if (task.intent !== 'parent_message') return ranked
    const usable = ranked.filter(hit => !isCompleteCard(hit) || cardBody(hit))
    if (!usable.some(isCompleteCard)) return usable.filter(hit => !isHandbook(hit) || hit.passageId === 'p11')
    // A quick index cannot substantiate the service details of a full response.
    return usable.filter(hit => !isHandbook(hit) || isCompleteCard(hit))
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

// Unified pre-search gate: ONLY pure public general tasks or safely isolated single public sub-tasks without attachments/risks may query external web search.
export function canSearchWeb(tasks: readonly Task[], hasFile: boolean): boolean {
  if (hasFile || !tasks.length) return false
  if (tasks.some(task => task.commitmentRisk || ['actual_record', 'conversation', 'moments', 'attachment', 'file'].includes(task.intent))) {
    return false
  }
  if (tasks.every(task => isGeneralIntent(task.intent))) return true
  return tasks.filter(task => isGeneralIntent(task.intent)).length === 1
}

export function sanitizePublicWebQuery(raw: string): string {
  return raw
    .replace(/\b1[3-9]\d{9}\b/gu, ' ')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, ' ')
    .replace(/[\u4e00-\u9fa5](?:同学|学员|家长|老师|先生|女士)/gu, ' ')
    .replace(/(?:本公司|本机构|我们机构|我们公司|内部流程|公司规定|本校区|校区)/gu, ' ')
    .replace(/[\r\n]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[？?。，,！!、\s]+|[？?。，,！!、\s]+$/gu, '')
    .trim()
    .slice(0, 100)
}

export function selectStrongInternalHits(task: Task, observed: ReadonlyMap<string, SearchMatch>): SearchMatch[] {
  const stripped = task.query
    .replace(/(?:怎么|如何|什么|可以|请问|一下|哪些|哪里|为什么|是否|能否|帮我|给我|写个|写一|吗|呢|呀|吧|的|了|和|与|及|在|对|是|有)/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
  const chars = [...new Set(Array.from(stripped))]
  if (chars.length < 2) return []
  const bigrams = new Set<string>()
  const seq = Array.from(stripped)
  for (let i = 0; i < seq.length - 1; i += 1) bigrams.add(seq[i]! + seq[i + 1]!)
  return [...observed.values()].filter(hit => {
    if (!applicable(task.scope, hit)) return false
    const header = `${hit.title} ${hit.section}`
    const full = `${header} ${hit.text}`
    const headerHit = [...bigrams].some(bg => header.includes(bg))
    if (!headerHit) return false
    const covered = chars.filter(ch => full.includes(ch)).length
    return covered / chars.length >= 0.75
  })
}

function parentAudience(task: Task, text: string): AnswerAudience {
  if (/学员|同学/u.test(task.scene) && !/家长/u.test(task.scene)) return 'student'
  if (/^同学[，,！!。]/u.test(text.trim())) return 'student'
  return 'parent'
}

function render(tasks: Task[], claims: Claim[], observed: Map<string, SearchMatch>, webSources?: AgentResult['webSources']): AgentResult {
  const intent = tasks[0]!.intent
  const ids = [...new Set(claims.flatMap(claim => claim.referenceIds))]
  const cited = ids.map(id => observed.get(id)!)
  const notices = noticesForReferences(cited, ids)
  const internal: string[] = []
  let usedGeneral = false
  const webById = new Map((webSources ?? []).map(item => [item.id, item]))
  const usedWebIdSet = new Set<string>()
  const rawSegments: AnswerSegment[] = []
  const steps = claims.map((claim, idx) => {
    const task = tasks.find(item => item.id === claim.taskId)!
    const hits = claim.referenceIds.map(id => observed.get(id)!)
    if (task.intent === 'conversation' && tasks.length === 1 && !hits.length) {
      rawSegments.push({ id: `s${idx + 1}`, taskId: task.id, audience: 'general', sourceKind: 'conversation', text: claim.text, verified: true })
      return claim.text
    }
    if (isGeneralIntent(task.intent) && !hits.length) {
      const claimWebIds = (claim.webSourceIds ?? []).filter(id => webById.has(id))
      for (const wid of claimWebIds) usedWebIdSet.add(wid)
      if (!claimWebIds.length) usedGeneral = true
      const audience: AnswerAudience = task.intent === 'general_parent_message' ? parentAudience(task, claim.text) : 'general'
      rawSegments.push({
        id: `s${idx + 1}`, taskId: task.id, audience,
        sourceKind: claimWebIds.length ? 'web_reference' : 'general_reference',
        text: claim.text, referenceIds: [],
        ...(claimWebIds.length ? { webSourceIds: claimWebIds } : {}), verified: true,
      })
      return claim.text
    }
    if (!hits.length || hits.some(hit => !fitsKnownScope(task.scope, hit))) throw Error('Missing source')
    if (task.intent !== 'reference' && task.intent !== 'file' && hits.some(hit => !applicable(task.scope, hit))) {
      throw Error('Untrusted policy')
    }
    if (task.intent !== 'method' && !isGeneralIntent(task.intent) && (hits.length !== 1 || !hits[0]!.text.includes(claim.text))) {
      throw Error('Expected exact quote')
    }
    switch (task.intent) {
      case 'checklist': {
        const text = '□ ' + claim.text
        rawSegments.push({ id: `s${idx + 1}`, taskId: task.id, audience: 'internal', sourceKind: 'internal_policy', text, referenceIds: [...claim.referenceIds], verified: true })
        return text
      }
      case 'parent_message': {
        if (!claim.parentText) internal.push(claim.text)
        const text = claim.parentText?.trim()
        if (text) {
          rawSegments.push({ id: `s${idx + 1}`, taskId: task.id, audience: parentAudience(task, text), sourceKind: 'internal_policy', text, referenceIds: [...claim.referenceIds], verified: true })
        }
        return text
      }
      case 'reference': {
        const text = '待核参考原文：' + claim.text
        rawSegments.push({ id: `s${idx + 1}`, taskId: task.id, audience: 'internal', sourceKind: 'internal_policy', text, referenceIds: [...claim.referenceIds], verified: true })
        return text
      }
      default: {
        rawSegments.push({ id: `s${idx + 1}`, taskId: task.id, audience: 'internal', sourceKind: 'internal_policy', text: claim.text, referenceIds: [...claim.referenceIds], verified: true })
        return claim.text
      }
    }
  }).filter((step): step is string => Boolean(step))
  const finalWeb = webSources?.filter(item => usedWebIdSet.has(item.id))
  if (finalWeb?.length && !notices.includes(webReferenceNotice)) notices.push(webReferenceNotice)
  if (usedGeneral && !notices.includes(generalReferenceNotice)) notices.push(generalReferenceNotice)
  const parentDraft = tasks.every(task => task.intent === 'parent_message')
  if (parentDraft) {
    const salutation = /^(?:(?:同学|家长)(?:您好|你好)?|您好|你好)[，,！!。]/
    const first = steps[0]?.replace(/^您好，(?=同学[，,！!。])/, '')
    const greeting = first?.match(salutation)?.[0] ?? '您好，'
    const complete = cited.length && cited.every(isCompleteCard)
    const sentences = steps.map(step => step.split(/(“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|‘[^’]*’)/g)
      .map((part, index) => {
        if (index % 2) return part
        let body = part.replace(/(^|\n)[ \t]*(?:(?:(?:同学|家长)(?:您好|你好)?|您好|你好)[，,！!。][ \t]*)+/g,
          (match, prefix, offset) => index && !offset ? match : prefix)
        body = body.replace(/(^|[。！？!?\n])([ \t]*)(另外|还有|再说|其次|最后|不过|所以|对了)[，,]?[ \t]*(?:家长|同学)[，,]/g,
          (match, prefix, space, transition, offset) => index && !offset ? match : prefix + space + transition + '，')
        if (!complete) return body
        if (greeting.startsWith('同学') && !greeting.includes('您')) return body.replaceAll('您', '你')
        if (greeting.includes('您') || greeting.startsWith('家长')) return body.replace(/你(?!们)/g, '您')
        return body
      }).join('').trim())
    if (sentences.some(sentence => !sentence)) throw Error('Missing parent text')
    const body = [...new Set(sentences)].join('\n')
    const merged = greeting + body
    steps.splice(0, steps.length, merged)
    rawSegments.splice(0, rawSegments.length, {
      id: 's1', taskId: tasks[0]!.id, audience: parentAudience(tasks[0]!, merged),
      sourceKind: 'internal_policy', text: merged, referenceIds: [...ids], verified: true,
    })
  }
  if (intent === 'conversation' && tasks.length === 1 && !ids.length) {
    return { kind: 'conversation', conversationMode: 'general', title: '回复', steps, referenceIds: [] }
  }
  const kind = parentDraft ? 'parent_message' : tasks.length === 1 && intent === 'checklist' ? intent : 'steps'
  const title = kind === 'checklist' ? '办理清单' : kind === 'parent_message' ? '家长沟通草稿'
    : notices.length ? '资料参考，办理前请核实' : '教务答复'
  return { kind: 'answered', title, conclusion: title, steps, referenceIds: ids,
    ...(finalWeb?.length ? { webSources: finalWeb } : {}),
    ...(internal.length && { followUp: '内部核对：' + [...new Set(internal)].join('\n') }),
    excerpts: claims.flatMap(claim => claim.referenceIds.filter(id => observed.get(id)!.text.includes(claim.text))
      .map(referenceId => ({ referenceId, quote: claim.text }))),
    deliverable: { kind, text: steps.join('\n') }, segments: rawSegments, notices }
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
    if (!model || !verifier) return noModelGuidance()
    const totalTimeoutMs = input.webSearch && options.webSearch
      ? (options.webSearchRunTimeoutMs ?? (options.runTimeoutMs ? options.runTimeoutMs + 15_000 : 60_000))
      : (options.runTimeoutMs ?? 45_000)
    const stepTimeoutMs = timeoutMs(process.env.AGENT_MODEL_STEP_TIMEOUT_MS, 25_000, options.stepTimeoutMs)
    const deadline = performance.now() + totalTimeoutMs
    let stage = 'planning'
    let started = performance.now()
    let timing: Record<string, number | string | null> = {}
    function measure(client: ModelClient): ModelClient {
      return { async generate(request, abort) {
        const sent = performance.now()
        const metrics = timing
        metrics.inputChars = request.input.length
        metrics.firstPacketMs = null
        metrics.structuredMs = null
        metrics.firstContentMs = null
        metrics.lastProgressMs = null
        metrics.httpStatus = null
        const output = await client.generate({
          ...request,
          onResponse(status) { metrics.httpStatus = status },
          onProgress() {
            metrics.lastProgressMs = Math.round(performance.now() - sent)
            metrics.firstContentMs ??= metrics.lastProgressMs
          },
          onFirstPacket() {
            metrics.firstPacketMs ??= Math.round(performance.now() - sent)
          },
        }, abort).catch(error => {
          metrics.errorKind = abort.aborted ? (abort.reason?.name === 'TimeoutError' || abort.reason?.code === 'AGENT_TIMEOUT' ? 'timeout' : 'aborted')
            : error instanceof ModelConnectionError ? (metrics.firstPacketMs === null ? 'connection' : 'stream_error')
            : error instanceof ModelOutputError ? 'invalid_output'
            : Number(metrics.httpStatus) >= 400 ? 'http' : 'unknown'
          throw error
        })
        metrics.structuredMs = Math.round(performance.now() - sent)
        return output
      } }
    }
    function record(code: string, details: Record<string, unknown> = {}) {
      options.diagnose?.('output', { runId: input.runId, stage, code, elapsedMs: Math.round(performance.now() - started),
        remainingMs: Math.max(0, Math.floor(deadline - performance.now())), ...timing, ...details })
    }
    function begin(next: string) {
      timing = {}
      stage = next
      started = performance.now()
    }
    let moments = false
    let activeTasks: Task[] = []
    let candidate: AgentResult
    const generate: ModelClient['generate'] = async (request, abort) => {
      abort.throwIfAborted()
      const originalStage = stage
      for (let attempt = 0; ; attempt++) {
        const limit = AbortSignal.timeout(stepTimeoutMs)
        const combined = AbortSignal.any([abort, limit])
        try {
          const result = await measure(model).generate(request, combined)
          combined.throwIfAborted()
          return result
        } catch (error) {
          abort.throwIfAborted()
          // A malformed card/general JSON consumes the existing one-shot field repair, never a transport retry.
          if ((request.schema === cardSchema || request.schema === generalDraftSchema || request.schema === generalWebDraftSchema)
            && error instanceof ModelOutputError && !limit.aborted) {
            throw Error('Invalid structure')
          }
          if (error instanceof ModelHttpError) {
            throw modelHttpRequestError(error.status)
          }
          const transient = limit.aborted || error instanceof ModelConnectionError
          if (!transient || attempt || deadline - performance.now() < stepTimeoutMs + 3_000) {
            if (limit.aborted) {
              throw new RequestError(504, 'AGENT_TIMEOUT', '模型响应超时，请稍后重试。')
            }
            if (error instanceof ModelConnectionError) {
              throw new RequestError(502, 'MODEL_CONNECTION_FAILED', '无法连接模型服务，请检查网络或稍后重试。')
            }
            throw new RequestError(502, 'INVALID_AGENT_RESULT', '回复格式暂时无法校验，请重试。')
          }
          record(limit.aborted ? 'timeout' : 'connection')
          begin(originalStage + 'TransportRetry')
        }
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
      record('ok', { intents: tasks.map(task => task.intent), risks: tasks.map(task => task.commitmentRisk) })
      const hasRecord = tasks.some(task => task.intent === 'actual_record')
      const commitmentRisk = tasks.some(task => task.commitmentRisk)
      moments = tasks.length === 1 && tasks[0]!.intent === 'moments'
      const guidance = () => moments ? momentsGuidance() : commitmentGuidance(hasRecord)
      const reply = !moments && (hasRecord || commitmentRisk) && refundReply(input.question)
      if (reply) {
        onPhase?.('verifying_citations')
        begin('verify')
        const verdict = await verify(verifier, {
          tasks: tasks.map(task => ({ ...task, originalQuestion: input.question })),
          candidate: { ...reply, claims: [] }, facts: [],
        }, signal, verifierTimeoutMs(options.verifierTimeoutMs), false, measure)
        record(verdict.code, { issues: verdict.issues })
        signal.throwIfAborted()
        if (verdict.code === 'pass') return reply
        return commitmentRisk ? commitmentGuidance(hasRecord) : recordGuidance(input.question)
      }
      const searchable = hasRecord
        ? tasks.filter(task => task.intent !== 'actual_record' && task.intent !== 'conversation')
        : tasks
      const asksOnlineTrial = tasks.some(task => task.scope.format === 'online' && /试听/u.test(task.query))
        || tasks.some(task => /线上试听/u.test(task.query))
      if (hasRecord && asksOnlineTrial) return onlineTrialGuidance()
      if (!searchable.length) return recordGuidance(input.question)
      onPhase?.('retrieving')
      begin('retrieve')
      const evidence = await retrieve(options, input, searchable, signal).catch(error => {
        signal.throwIfAborted()
        if (!commitmentRisk) throw error
        record('retrieval_failed')
        return null
      })
      signal.throwIfAborted()
      if (!evidence) return guidance()
      record('ok', { guides: evidence.wiki.flatMap(snapshot => snapshot.guides.map(guide => guide.id)) })
      if (commitmentRisk) return guidance()
      if (hasRecord) return recordGuidance(input.question)

      let rewrite: (() => Promise<Claim[]>) | undefined
      let claims: Claim[] = []
      const wiki = evidence.wiki
      let observed = evidence.observed
      activeTasks = tasks
      let mixedWebSources: AgentResult['webSources']
      const strongGeneralHits = activeTasks.every(task => isGeneralIntent(task.intent))
        ? selectStrongInternalHits(activeTasks[0]!, observed)
        : []
      if (strongGeneralHits.length) {
        record('internal_handbook_preferred', { matchedCount: strongGeneralHits.length })
        activeTasks = activeTasks.map(task => ({
          ...task,
          intent: task.intent === 'general_parent_message' ? 'parent_message' : 'method',
        }))
        observed = new Map(strongGeneralHits.map(hit => [hit.referenceId, hit]))
      }
      const timeout = verifierTimeoutMs(options.verifierTimeoutMs)
      const composeMoments = async (corrections?: string[]) => {
        onPhase?.('composing')
        begin(corrections ? 'composeRetry' : 'compose')
        const hits = [...observed.values()]
        const request = momentsRequest(input.question, history, hits, corrections)
        // A rewrite gets one call, reserving a full review and final source check.
        const budget = Math.floor(deadline - performance.now()) - timeout - 1000
        if (corrections && budget < 3000) return
        const raw = corrections
          ? await measure(model).generate(request, AbortSignal.any([signal, AbortSignal.timeout(Math.min(stepTimeoutMs, budget))]))
          : await generate(request, signal)
        signal.throwIfAborted()
        const draft = momentsDraft(raw, hits)
        if (!draft) return
        claims = [{ taskId: tasks[0]!.id, text: draft.steps[0]!, referenceIds: draft.referenceIds }]
        record('ok')
        return draft
      }
      if (tasks.some(task => task.intent === 'moments')) {
        if (!moments) {
          const momentsTask = tasks.find(task => task.intent === 'moments')!
          const otherTask = tasks.find(task => task.intent !== 'moments')
          return momentsMixedGuidance(momentsTask, otherTask)
        }
        if (!observed.size) return fallback()
        const draft = await composeMoments()
        if (!draft) return fallback()
        candidate = draft
      } else if (tasks.length === 1 && tasks[0]!.intent === 'attachment' && attachment) {
        candidate = attachmentAnswer(attachment)
      } else if (activeTasks.every(task => isGeneralIntent(task.intent))) {
        const isParent = activeTasks.every(task => task.intent === 'general_parent_message')
        let webSources: AgentResult['webSources']
        let webStatus: 'web_disabled' | 'no_web_results' | 'web_error' | 'web_hits' = 'web_disabled'
        if (input.webSearch && options.webSearch && canSearchWeb(activeTasks, Boolean(file))) {
          onPhase?.('searching_web')
          begin('searchWeb')
          const query = sanitizePublicWebQuery(activeTasks[0]!.query || input.question)
          try {
            const hits = query ? await options.webSearch.search(query, signal) : []
            const normalized = normalizeWebSearchHits(hits).map((hit, i) => ({ ...hit, id: 'web-' + (i + 1) }))
            if (normalized.length) {
              webSources = normalized
              webStatus = 'web_hits'
            } else {
              webStatus = 'no_web_results'
            }
            record(webStatus === 'web_hits' ? 'ok' : 'no_web_results', { webHits: normalized.length })
          } catch (error) {
            signal.throwIfAborted()
            webStatus = 'web_error'
            record('web_error')
          }
        } else {
          record('web_disabled')
        }
        onPhase?.('composing')
        begin('compose')
        const generalInput = JSON.stringify({
          tasks: activeTasks,
          ...(webSources?.length ? { webSources } : {}),
          ...context,
        })
        const hasWeb = Boolean(webSources?.length)
        const validWebIds = new Set((webSources ?? []).map(item => item.id))
        const instructions = generalCompositionRules(isParent, hasWeb)
        const schema = hasWeb ? generalWebDraftSchema : generalDraftSchema
        const composeGeneral = async (feedback?: string) => {
          begin(feedback ? 'composeRetry' : 'compose')
          const raw = await generate({
            instructions: feedback
              ? instructions + '\n上次格式校验反馈：' + feedback + '。严格按纯 JSON 重写并控制篇幅在 400 字以内。'
              : instructions,
            schema,
            reasoningEffort: 'low',
            input: generalInput,
          }, signal)
          record('ok')
          return readGeneralDraft(raw, validWebIds, hasWeb)
        }
        const draft = await composeGeneral().catch(error => {
          if (!(error instanceof Error) || error.message !== 'Invalid structure') throw error
          if (deadline - performance.now() < timeout + 3000) throw error
          record(error.message)
          return composeGeneral(hasWeb ? 'title、steps、usedWebIds JSON 格式或截断异常' : 'title、steps JSON 格式或截断异常')
        })
        begin('render')
        const usedWeb = webSources?.filter(item => draft.usedWebIds.includes(item.id))
        const finalWeb = usedWeb?.length ? usedWeb : undefined
        const text = isParent ? draft.steps.join('\n\n') : draft.steps.join('\n')
        const steps = isParent ? [text] : draft.steps
        const sourceKind = finalWeb?.length ? 'web_reference' : 'general_reference'
        const audience: AnswerAudience = isParent ? parentAudience(activeTasks[0]!, text) : 'general'
        candidate = {
          kind: 'insufficient',
          title: draft.title,
          conclusion: draft.title,
          steps,
          deliverable: { kind: isParent ? 'parent_message' : 'steps', text },
          segments: steps.map((step, i) => ({
            id: `s${i + 1}`, taskId: activeTasks[0]!.id, audience, sourceKind, text: step,
            ...(finalWeb?.length ? { webSourceIds: finalWeb.map(w => w.id) } : {}), verified: true,
          })),
          referenceIds: [],
          notices: [finalWeb?.length ? webOnlyNotice : generalReferenceNotice],
          ...(finalWeb?.length ? { webSources: finalWeb } : {}),
        }
        claims = steps.map(step => ({ taskId: activeTasks[0]!.id, text: step, referenceIds: [] }))
        record(finalWeb?.length ? 'web_ok' : webStatus === 'web_hits' ? 'web_unused' : webStatus, { usedWebCount: finalWeb?.length ?? 0 })
      } else {
        if (!observed.size && activeTasks.every(task => task.intent === 'trial_rule' && task.scope.format === 'online')) {
          return onlineTrialGuidance()
        }
        if (!observed.size && activeTasks.every(task => task.intent === 'method' || task.intent === 'trial_rule')) {
          return unverifiedInternalGuidance()
        }
        const files = activeTasks.some(task => task.intent === 'file') ? await options.fileCatalog?.(input.runId) : undefined
        signal.throwIfAborted()
        let selectedFile: DownloadableFile | undefined
        if (files && activeTasks.length === 1 && options.readDocument) {
          const matches = files.filter(item => item.fileName === activeTasks[0]!.query || item.title === activeTasks[0]!.query)
          if (matches.length !== 1) return fallback()
          selectedFile = matches[0]!
          const direct = await options.readDocument(input.runId, selectedFile.documentId, signal)
          observed = new Map(direct.filter(hit => isUsableKnowledgePassage(hit.text)).map(hit => [hit.referenceId, hit]))
        }
        signal.throwIfAborted()
        const publicSubtask = activeTasks.filter(task => isGeneralIntent(task.intent))
        if (input.webSearch && options.webSearch && canSearchWeb(activeTasks, Boolean(file)) && publicSubtask.length === 1
          && !selectStrongInternalHits(publicSubtask[0]!, observed).length) {
          const query = sanitizePublicWebQuery(publicSubtask[0]!.query)
          if (query.length >= 2) {
            onPhase?.('searching_web')
            begin('searchWeb')
            try {
              const hits = await options.webSearch.search(query, signal)
              const normalized = normalizeWebSearchHits(hits).map((hit, i) => ({ ...hit, id: 'web-' + (i + 1) }))
              if (normalized.length) mixedWebSources = normalized
              record(normalized.length ? 'ok' : 'no_web_results', { webHits: normalized.length })
            } catch {
              signal.throwIfAborted()
              record('web_error')
            }
          }
        }
        const facts = [...observed].map(([id, hit]) => ({ ...hit, id }))
        const guides = wiki.flatMap(item => item.guides).map(guide => ({
          ...guide,
          sourceReferences: guide.sourceKeys.map((key, index) => ({
            ...key, ordinal: 'S' + (index + 1),
            referenceId: facts.find(hit => hit.documentId === key.documentId &&
              hit.version === key.version && hit.passageId === key.passageId)?.id,
          })),
        }))
        onPhase?.('composing')
        const onlyParent = activeTasks.every(task => task.intent === 'parent_message')
        const handbookDraft = onlyParent && facts.some(isCompleteCard)
        // A compound question may be split by planning even when every task points to the same card.
        const linkedCards = handbookDraft && wiki.length === activeTasks.length
          ? facts.filter(hit => isCompleteCard(hit) && wiki.every(snapshot =>
            snapshot.guides.some(guide => guide.title === hit.section && guide.sourceKeys.some(key =>
              key.documentId === hit.documentId && key.version === hit.version && key.passageId === hit.passageId))))
          : []
        const linked = linkedCards.length === 1 ? linkedCards[0] : undefined
        const hasReviewedRule = facts.some(hit => hit.status === 'reviewed' && !isHandbook(hit) && hit.documentId.startsWith('rule-'))
        const asksConcreteRuleDetail = /现价|原价|优惠价|多少钱|多少课时|几次课|限时优惠|几小时|违约金/u.test(input.question)
        const boundCard = linked && !(hasReviewedRule && asksConcreteRuleDetail)
          && matchesTopic(linked, facts.filter(hit => isCompleteCard(hit) || (hit.status === 'reviewed' && !isHandbook(hit))), input.question)
          ? linked : undefined
        const hasMixedWeb = Boolean(mixedWebSources?.length)
        const validMixedWebIds = hasMixedWeb ? new Set(mixedWebSources!.map(item => item.id)) : undefined
        const draftInput = JSON.stringify(boundCard ? {
          facts: [draftFact(boundCard)], scene: activeTasks[0]!.scene, ...context,
        } : {
          tasks: activeTasks,
          facts: activeTasks.some(task => task.intent === 'parent_message') ? facts.map(draftFact) : facts,
          guides: handbookDraft ? guides.map(({ title, sourceReferences }) => ({ title, sourceReferences })) : guides,
          ...(hasMixedWeb ? { webSources: mixedWebSources } : {}),
          ...context,
        })
        const constraints = compositionRules(activeTasks, !!boundCard, hasMixedWeb)
        const compose = async (feedback?: string) => {
          begin(feedback ? 'composeRetry' : 'compose')
          const instructions = feedback
            ? constraints + '\n上次核对反馈：' + feedback + '。只按原 tasks、facts 和字段约束重新生成，不得改变意图或新增事实。'
            : constraints
          const output = await generate({ instructions, schema: boundCard ? cardSchema : claimSchema(activeTasks, hasMixedWeb),
            reasoningEffort: handbookDraft ? 'none' : 'low', input: draftInput }, signal)
          record('ok')
          begin('readReferences')
          const response = boundCard ? bindCardDraft(output, activeTasks, boundCard.id, input.question) : output
          return readReferences(response, activeTasks, observed, validMixedWebIds)
        }
        if (activeTasks.some(task => task.intent === 'parent_message')) {
          rewrite = async () => {
            onPhase?.('composing')
            const revised = await compose('parentText 须改写。删除无据的个案细节和亲属称谓，开场或过渡具体回应原问明示的画像与每项顾虑，保留正常定心、类比和推进。')
            if (revised.clarification) throw Error('Invalid clarification')
            return revised.claims
          }
        }
        const draft = await compose().catch(error => {
          const repairable = ['Invalid audience', 'Missing parent text', 'Invalid structure']
          if (!(error instanceof Error) || !repairable.includes(error.message)) throw error
          // Reserve a full verification window plus time for correction and source checks.
          if (deadline - performance.now() < verifierTimeoutMs(options.verifierTimeoutMs) + 3000) throw error
          record(error.message)
          const field = boundCard ? 'opening、explanation、invitation' : error.message === 'Invalid structure' ? 'claims 的 JSON 字段' : 'claims[].parentText'
          return compose(field + ' ' + error.message)
        })
        claims = draft.claims
        record('ok', { coverage: activeTasks.map(task => claims.filter(claim => claim.taskId === task.id && claim.referenceIds.length).length) })
        begin('render')
        candidate = draft.clarification
          ? clarify(activeTasks, claims, observed, draft.clarification)
          : render(activeTasks, claims, observed, mixedWebSources)
        record('ok')
        if (selectedFile) candidate.files = [selectedFile]
      }
      for (let revised = false; ; revised = true) {
        begin('validateResult')
        if ([candidate.title, ...candidate.steps, candidate.followUp, candidate.deliverable?.text].join('').length > 32000) throw Error('Oversize')
        validateResult(candidate)
        record('ok')
        begin('validateNoticeIsolation')
        validateNoticeIsolation(candidate, claims)
        record('ok')
        signal.throwIfAborted()
        onPhase?.('verifying_citations')
        const hits = candidate.referenceIds.map(id => observed.get(id)!)
        const current = async (phase: string) => {
          begin(phase)
          signal.throwIfAborted()
          if (hits.length && (!verifyReferences || !await verifyReferences(input.runId, candidate.referenceIds, signal, hits))) {
            record('stale_reference', { current: false })
            return false
          }
          for (const snapshot of wiki) {
            if (!await snapshot.isCurrent()) {
              record('stale_wiki', { current: false })
              return false
            }
          }
          record('ok', { current: true })
          return true
        }
        if (!await current('currentBefore')) return fallback()
        const facts = [...observed.values()].map(hit => ({
          id: hit.referenceId, text: hit.text, scope: hit.scope ?? {}, status: hit.status,
          ...(isCompleteCard(hit) && { approvedCard: true }),
        }))
        const review = {
          tasks: activeTasks.map(task => ({ ...task, originalQuestion: input.question, ...(moments && { history }) })),
          ...(rewrite && history.length && { priorQuestions: history.map(turn => turn.question) }),
          candidate: { ...candidate, claims },
          facts,
        }
        begin('verify')
        let verdict = await verify(verifier, review, signal, timeout, false, measure)
        record(verdict.code, { issues: verdict.issues })
        if (verdict.code === 'timeout') {
          // Leave time for the final source check and publication.
          const remaining = Math.floor(deadline - performance.now()) - 1000
          if (remaining < 1000) {
            record('budget_exhausted')
            throw new RequestError(504, 'AGENT_TIMEOUT', '回复核验超时，请重试。')
          }
          begin('verifyRetry')
          verdict = await verify(verifier, review, signal, Math.min(timeout, remaining), true, measure)
          record(verdict.code, { issues: verdict.issues })
          if (verdict.code === 'timeout') {
            throw new RequestError(504, 'AGENT_TIMEOUT', '回复核验超时，请重试。')
          }
        }
        signal.throwIfAborted()
        if (verdict.code === 'commitmentRisk') return guidance()
        if (moments && !revised && verdict.code === 'denied' && verdict.corrections) {
          const draft = await composeMoments(verdict.corrections)
          if (!draft) return fallback()
          candidate = draft
          continue
        }
        if (!revised && rewrite && verdict.code === 'denied' && verdict.issues.length &&
            verdict.issues.every(field => field === 'parentText') && deadline - performance.now() >= timeout + 3000) {
          claims = await rewrite()
          record('ok')
          begin('render')
          candidate = render(activeTasks, claims, observed, mixedWebSources)
          record('ok')
          continue
        }
        if (verdict.code !== 'pass' || !await current('currentAfter')) {
          if (verdict.code === 'denied' && (verdict.reasons?.some(reason => /线上试听/u.test(reason))
            || activeTasks.some(task => task.intent === 'trial_rule' && task.scope.format === 'online'))) {
            return onlineTrialGuidance()
          }
          return fallback()
        }
        break
      }
    } catch (error) {
      const failures = ['Invalid structure', 'Invalid claims', 'Invalid citation', 'Missing claim', 'Missing parent text',
        'Invalid audience', 'Invalid clarification', 'Unsupported clarification', 'Missing source', 'Untrusted policy',
        'Expected exact quote', 'Oversize', 'Reserved notice', 'Invalid verdict', 'Invalid agent result', 'Invalid structured answer']
      const reason = signal.reason
      const abortCode = reason?.name === 'TimeoutError' || reason?.code === 'AGENT_TIMEOUT' ? 'run_timeout' : 'cancelled'
      const code = error instanceof Error && failures.includes(error.message) ? error.message : 'exception'
      record(signal.aborted ? abortCode : code)
      signal.throwIfAborted()
      if (error instanceof ModelHttpError) throw modelHttpRequestError(error.status)
      if (error instanceof RequestError && [
        'INVALID_AGENT_RESULT', 'ATTACHMENT_UNREADABLE', 'MODEL_IMAGE_UNSUPPORTED',
        'MODEL_QUOTA_EXCEEDED', 'MODEL_AUTH_FAILED', 'MODEL_RATE_LIMITED', 'MODEL_UPSTREAM_ERROR',
        'MODEL_CONNECTION_FAILED', 'AGENT_TIMEOUT',
      ].includes(error.code)) throw error
      if (stage === 'verify' || stage === 'verifyRetry' || stage === 'currentBefore' || stage === 'currentAfter') return fallback()
      if ((code === 'Missing claim' || code === 'Invalid claims') && activeTasks.length > 0
        && activeTasks.every(task => task.intent === 'method' || task.intent === 'trial_rule')) {
        return unverifiedInternalGuidance()
      }
      return fallback()
    }
    signal.throwIfAborted()
    onDelta(moments ? candidate.steps[0]! : [candidate.title, ...candidate.steps].join('\n\n'))
    return candidate
  }
}
