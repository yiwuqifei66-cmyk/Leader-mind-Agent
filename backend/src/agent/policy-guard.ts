import { features } from './features.js'
import type { GuardHit } from './diagnostics.js'
import type { AgentResult } from '../contracts.js'
import type { AgentContext } from './context.js'
import { fitsKnownScope } from './evidence.js'
import type { SearchMatch } from './retrieval.js'
import { isReviewedSharedPolicy } from './wiki-scene.js'

import { channel, priceAssertion, feeLines, priceKey, trialSubject, feeFact, feeQuestion, has, words, type Matcher } from './terms.js'
import { bindTrialClaims, sentences, unsupportedClaim } from './claim-validation.js'

const supervisionTopic = words('投诉', '督导', '听课', '巡班', '教学检查', '教师违规')
const transferTopic = words('转班', '调班', '换班')
const attendanceTopic = words('缺勤', '缺课', '未到课', '没来上课', '没有来上课', '没上课', '没有上课', '没到课', '没有到课')
const enforcement = words('必须', '务必', '强制', '一律', '应当', '须由', '须及时', '须提交', '须登记', '须上传', '须留存',
  '扣分', '处罚', '罚款', '打卡', '记红线', '不予受理', '截图')

function checkWithStaff(title: string, steps: string[], parentMessage = false): AgentResult {
  return {
    kind: 'insufficient', title, steps, referenceIds: [],
    deliverable: { kind: parentMessage ? 'parent_message' : 'steps', text: steps.join('\n') },
  }
}

export function refundFallback(question: string, parentMessage: boolean): AgentResult {
  if (parentMessage) {
    return checkWithStaff('先核对协议和审批情况，再回复具体金额', [
      '理解您希望尽快处理。我先和经办老师核对签署的协议、付款记录、已用课时和退款审批进度。',
      '目前还不能确定能退多少、何时到账。核对后我会把处理进度和下一步安排告诉您。',
    ], true)
  }
  const fee = question.includes('手续费') ? '手续费与违约金需要分别核实，不能套用另一项费用的标准。' : ''
  return checkWithStaff('现有依据不足以确认退费条件或金额', [
    fee + '请经办教务核对适用的协议版本、实际付款与课时消耗记录。',
    '请财务或授权审批人核实适用条款、例外减免及审批结果，再答复金额与到账时间。',
  ])
}

/** Check the final copyable answer before any text is streamed. Never retain unsafe drafts in other fields. */
export function guardPolicyClaims(
  context: AgentContext, result: AgentResult, observed: ReadonlyMap<string, SearchMatch>, report?: (hit: GuardHit) => void,
  origin: 'candidate' | 'local' = 'candidate',
): AgentResult {
  if (result.kind === 'needs_verification' || result.kind === 'attachment_read') return result
  const question = context.topicQuestion === context.question ? context.question
    : [context.topicQuestion, context.question].join(' ')
  const extra = [
    ...(result.notices ?? []).map((text, i) => ['notices.' + i, text] as const),
    ...(result.clarifications ?? []).flatMap(({ label, fill }, i) =>
      [['label.' + i, label], ['fill.' + i, fill]] as const),
  ]
  const fields = [result.title, result.conclusion, ...result.steps, result.deliverable?.text, result.followUp, ...extra.map(([, text]) => text)]
  const names = ['title', 'conclusion', ...result.steps.map((_, i) => 'steps.' + i), 'deliverable', 'followUp', ...extra.map(([name]) => name)]
  const locations = fields.flatMap((value, index) => value ? sentences(value).map((line, i) =>
    ({ line, field: names[index]!, sentence: i + 1 })) : [])
  const claims = locations.map(item => item.line)
  const available = Array.from(observed.values()).filter(isReviewedSharedPolicy)
    .filter(hit => fitsKnownScope(context, hit) && hit.version.trim())
  const cited = available.filter(hit => result.referenceIds.includes(hit.referenceId))
  // Never combine fragments from competing versions of the same document.
  const approved = cited.filter(hit => !available.some(other =>
    hit.documentId === other.documentId && hit.version !== other.version))

  const scoped = features().output
  const strict = scoped && features().claims
  const format = context.format ?? channel(question)
  const trialMethod = origin === 'candidate' && context.intent === 'method' && context.scene === 'trial'
  const binding = trialMethod ? bindTrialClaims(locations, approved, format) : undefined
  if (binding?.rejected) {
    const { field, sentence } = binding.rejected
    report?.({ rule: 'trial.evidence', field, sentence, crossSentence: sentence > 1 })
    return checkWithStaff('请核实试听安排与费用', [
      '请向负责教务核实适用制度和收费条件。个案进度请由有权限的经办人核对业务记录。',
    ], result.deliverable?.kind === 'parent_message')
  }
  const hit = unsupportedClaim(question, locations, approved, strict, scoped)
  if (hit) {
    const parent = result.deliverable?.kind === 'parent_message'
      || (question.includes('家长') && has(question, '回复', '怎么说', '话术', '怎么回', '直接发'))
    const billing = 'facet' in hit && hit.facet === 'payment'
      || has(hit.line, '开票', '出票', '发票', '确认函')
    report?.({ rule: billing ? 'invoice.evidence' : 'refund.claim', field: hit.field,
      sentence: hit.sentence, crossSentence: !scoped || hit.sentence > 1 })
    if (billing && !has(hit.line, '退款', '退费')) {
      return checkWithStaff('请先核实公司开票要求', ['我先向财务确认开票所需材料和出票时间，再回复您。'], parent)
    }
    if (scoped && context.intent === 'trial_rule' && !has(question, '退款', '退费')) {
      return checkWithStaff('请核实试听审批依据', ['能否直接安排试听需核对适用的现行条款。退费事项请经办人另行核实。'], parent)
    }
    if (transferTopic.test(question)) {
      return checkWithStaff('请核实调班条件', ['先确认是否仍读同一课程，再由经办人核对审批记录及费用。'], parent)
    }
    return refundFallback(question, parent)
  }
  const trial = trialMethod || trialSubject.test(question) || claims.some(line =>
    trialSubject.test(line.replaceAll('试听优惠价', '').replaceAll('试听结束', '')) && priceAssertion.test(line))
  const prices = binding?.prices ?? claims.filter(line => priceAssertion.test(line)).map(feeFact)
  if (trial && (prices.length || (result.kind === 'answered' && feeQuestion.test(question)))) {
    const facts = new Set<string>()
    let citedPrice = false
    // An omitted conflicting source can veto a claim, but cannot support one.
    for (const source of available) {
      for (const line of feeLines(source.text)) {
        if (!trialSubject.test(line)) continue
        const fact = feeFact(line)
        if (!fact) continue
        const scope = source.scope?.format
        const actual = fact.format ?? (scope === 'online' || scope === 'offline' ? scope : undefined)
        if (actual !== format) continue
        facts.add(priceKey({ ...fact, format: actual }))
        if (approved.includes(source)) citedPrice = true
      }
    }
    const supported = prices.length && prices.every(price =>
      price && facts.has(priceKey({ ...price, format: price.format ?? format })))
    if (!citedPrice || facts.size !== 1 || !supported) {
      const message = '请向校区教务核实适用的试听费用及减免条件。'
      // Preserve independent reminders on an already insufficient, steps-only answer.
      if (!trialMethod && result.kind === 'insufficient' && !result.referenceIds.length && !result.deliverable
        && locations.filter(item => priceAssertion.test(item.line)).every(item => item.field.startsWith('steps.'))) {
        result.steps = result.steps.map(step => sentences(step).some(line => priceAssertion.test(line)) ? message : step)
        return result
      }
      return checkWithStaff('请核实试听收费标准', [message])
    }
  }

  // Compare whole sentences so a condition or a negation cannot be dropped from a copied clause.
  function unsupported(topic: Matcher, risky: (claim: string) => boolean): boolean {
    const rules = new Set(approved.filter(hit => topic.test([hit.title, hit.section, hit.text].join(' ')))
      .flatMap(hit => sentences(hit.text)))
    return claims.some(claim => risky(claim) && !rules.has(claim))
  }

  if (transferTopic.test(question)) {
    const assumedCause = attendanceTopic.test(question) && !words('时间冲突', '时段冲突').test(question)
      && claims.some(line => words('按时间冲突处理', '因时间冲突缺', '缺勤原因是').test(line))
    const omittedTransfer = attendanceTopic.test(question) && !claims.some(line => transferTopic.test(line))
    if (assumedCause || omittedTransfer || unsupported(transferTopic, line => words('转课', '退补差', '补差价', '直接批准', '无需审批').test(line))) {
      const nextSteps = attendanceTopic.test(question)
        ? ['先核对到课记录并询问实际原因。请任课老师结合课堂表现和作业评估学习难点，与家长沟通可行的支持方式。']
        : []
      return checkWithStaff('先区分调班和换课程，再判断办理条件', [
        ...nextSteps,
        '确认是否仍读同一课程。请排班负责人核实名额、时段和调班条件；涉及更换课程时另请经办人核实协议与费用，先不承诺结果。',
      ])
    }
  }
  if (words('转课', '线上转', '线下转').test(question)
    && unsupported(words('转课', '课程互转'), line => has(line, '元', '%', '折', '单价', '费用', '金额', '工作日') || words('一律', '必须', '须签署').test(line))) {
    return checkWithStaff('请先确认转课条件和适用的费用规则', [
      '请经办教务核实原课程、目标课程、已用课时和签署的协议，确认申请期限和审批流程。',
      '费用有变化时，请财务核对订单、优惠和适用的差价计算规则，再告知办理结果。',
    ])
  }
  if (!supervisionTopic.test(question) && claims.some(line => words('处罚', '巡班', '红黄线', '教学督导').test(line))
    && unsupported(supervisionTopic, line => enforcement.test(line))) {
    return checkWithStaff('缺少对应业务的正式处理依据', [
      '请向负责岗位核实当前业务的适用条款和下一步操作，先不要依据其他场景的记录作出承诺。',
    ])
  }
  const policyTopic = words('投诉').test(question) ? words('投诉') : words('督导', '听课', '巡班', '教学检查', '教师违规')
  if (supervisionTopic.test(question) && (unsupported(policyTopic, line => enforcement.test(line))
    || (result.kind === 'insufficient' && !result.referenceIds.length && words('投诉', '听课', '课堂').test(question)))) {
    if (words('投诉').test(question)) {
      return checkWithStaff('先私下核实投诉，再确认处理流程', [
        '可在群里简短回应“收到您的反馈，我会单独联系您了解情况”，避免公开争辩或透露学员信息。',
        '私下听取具体事例，与相关老师核实。请负责人确认登记方式、升级路径和反馈时点，再向家长跟进。',
      ])
    }
    return checkWithStaff('先反馈观察事实，正式评价标准请督导负责人确认', [
      '记录课堂环节、老师提问和学员回应的实际情况。和授课老师核对观察，避免直接认定违规。',
      '可尝试增加学员独立表达和同伴练习，约定下次听课再看参与情况。请负责人确认评价依据与记录要求。',
    ])
  }
  return result
}
