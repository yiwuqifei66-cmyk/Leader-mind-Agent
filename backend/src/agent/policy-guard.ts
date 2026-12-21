import { features } from './features.js'
import type { GuardHit } from './diagnostics.js'
import type { AgentResult } from '../contracts.js'
import type { AgentContext } from './context.js'
import { fitsKnownScope } from './evidence.js'
import type { SearchMatch } from './retrieval.js'
import { isReviewedSharedPolicy } from './wiki-scene.js'

const refundTopic = /退费|退款|退还|退课|退学费|违约金|手续费/u
const supervisionTopic = /投诉|督导|(?<!试)听课|巡班|教学检查|教师违规/u
const transferTopic = /转班|调班|换班/u
const attendanceTopic = /缺勤|缺课|未到课|没(?:有)?(?:来上课|上课|到课)/u
const amountOrFormula = /[%‰￥¥]|百分之|千分之|[÷×]|[零一二三四五六七八九十百千万两半\d]+(?:元|块钱|成|折|个?工作日|天内|小时内|个月内)|(?:单价|费用|金额|违约金|手续费).{0,8}(?:等于|除以|乘以|[=/])/u
const refundDecision = /(?:全额|立即|直接|当天|今天|可以|保证|一定|允许|不予|不能|无需)(?:给您|办理)?(?:全额)?(?:退还|退款|退费|退回|到账|减免|免扣)|不扣费|免收|全免|专项审批/u
const requirement = /一律|必须|务必|须(?:按|附|交|提供|提交)|需(?:要)?(?:额外)?(?:提交|提供|补充|附上)/u
const invoiceTopic = /发票|开票|公对公|公司对公司|转对公/u
const originalPaymentReturn = /退回原(?:个人)?款/u
const feeCalculation = /应退额|应退金额|退费金额|退款金额|扣费|违约金|手续费|课时单价/u
const enforcement = /必须|务必|强制|一律|应当|须(?:由|及时|提交|登记|上传|留存)|扣分|处罚|罚款|打卡|记红线|不予受理|(?:提交|上传|留存|保留).{0,16}截图|截图.{0,8}(?:上报|存档|提交|受理)/u

function normalize(text: string): string {
  return text.normalize('NFKC').replace(/[\s*_`]/gu, '')
}

function sentences(text: string): string[] {
  return text.split(/[。！？；;\n]+/u).map(normalize).filter(Boolean)
}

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
  const fee = /手续费/u.test(question) ? '手续费与违约金需要分别核实，不能套用另一项费用的标准。' : ''
  return checkWithStaff('现有依据不足以确认退费条件或金额', [
    fee + '请经办教务核对适用的协议版本、实际付款与课时消耗记录。',
    '请财务或授权审批人核实适用条款、例外减免及审批结果，再答复金额与到账时间。',
  ])
}

/** Check the final copyable answer before any text is streamed. Never retain unsafe drafts in other fields. */
export function guardPolicyClaims(
  context: AgentContext, result: AgentResult, observed: ReadonlyMap<string, SearchMatch>, report?: (hit: GuardHit) => void,
): AgentResult {
  if (result.kind === 'needs_verification' || result.kind === 'attachment_read') return result
  const question = context.topicQuestion === context.question ? context.question
    : [context.topicQuestion, context.question].join(' ')
  const fields = [result.title, result.conclusion, ...result.steps, result.deliverable?.text, result.followUp]
  const names = ['title', 'conclusion', ...result.steps.map((_, i) => 'steps.' + i), 'deliverable', 'followUp']
  const locations = fields.flatMap((value, index) => value ? sentences(value).map((line, i) =>
    ({ line, field: names[index]!, sentence: i + 1 })) : [])
  const claims = locations.map(item => item.line)
  const approved = result.referenceIds.map(id => observed.get(id))
    .filter(isReviewedSharedPolicy).filter(hit => fitsKnownScope(context, hit))

  // Compare whole sentences so a condition or a negation cannot be dropped from a copied clause.
  function unsupported(topic: RegExp, risky: (claim: string) => boolean): boolean {
    const rules = new Set(approved.filter(hit => topic.test([hit.title, hit.section, hit.text].join(' ')))
      .flatMap(hit => sentences(hit.text)))
    return claims.some(claim => risky(claim) && !rules.has(claim))
  }

  if (transferTopic.test(question)) {
    const assumedCause = attendanceTopic.test(question) && !/时间冲突|时段冲突/u.test(question)
      && claims.some(line => /按时间冲突处理|因时间冲突缺|缺勤原因是/u.test(line))
    const omittedTransfer = attendanceTopic.test(question) && !claims.some(line => transferTopic.test(line))
    if (assumedCause || omittedTransfer || unsupported(transferTopic, line => /转课|退补差|补差价|直接批准|无需审批/u.test(line))) {
      const nextSteps = attendanceTopic.test(question)
        ? ['先核对到课记录并询问实际原因。请任课老师结合课堂表现和作业评估学习难点，与家长沟通可行的支持方式。']
        : []
      return checkWithStaff('先区分调班和换课程，再判断办理条件', [
        ...nextSteps,
        '确认是否仍读同一课程。请排班负责人核实名额、时段和调班条件；涉及更换课程时另请经办人核实协议与费用，先不承诺结果。',
      ])
    }
  }
  if (/转课|线上转.{0,3}线下|线下转.{0,3}线上/u.test(question)
    && unsupported(/转课|课程互转/u, line => amountOrFormula.test(line) || /一律|必须|须签署/u.test(line))) {
    return checkWithStaff('请先确认转课条件和适用的费用规则', [
      '请经办教务核实原课程、目标课程、已用课时和签署的协议，确认申请期限和审批流程。',
      '费用有变化时，请财务核对订单、优惠和适用的差价计算规则，再告知办理结果。',
    ])
  }
  const scoped = features().output
  const strict = scoped && features().claims
  const invoiceContext = invoiceTopic.test(question) || claims.some(line => invoiceTopic.test(line))
  if (strict && invoiceContext) {
    const invoiceRules = new Set(approved.filter(hit => hit.version.trim() && invoiceTopic.test(hit.text + hit.title))
      .flatMap(hit => sentences(hit.text)))
    const unsupportedInvoice = locations.find(({ line }) => {
      const materials = /公司协议|上课确认函|营业执照|纳税人识别号|税号|开票材料(?:包括|为|有|是)|(?:开票|发票).{0,8}(?:提交|提供|附上)(?!的?材料请)/u
      const period = /(?:[一二三四五六七八九十两半\d]+个?(?:工作日|周|天|小时|月)|下周|明天|月底)/u
      return (materials.test(line) || (period.test(line) && /开票|出票|发票/u.test(line))) && !invoiceRules.has(line)
    })
    if (unsupportedInvoice) {
      report?.({ rule: 'invoice.evidence', field: unsupportedInvoice.field, sentence: unsupportedInvoice.sentence, crossSentence: false })
      return checkWithStaff('请先核实公司开票要求', ['我先向财务确认开票所需材料和出票时间，再回复您。'],
        result.deliverable?.kind === 'parent_message')
    }
  }
  const mentionsRefund = (line: string) => refundTopic.test(line) || (scoped && originalPaymentReturn.test(line)) || (strict && /原(?:个人)?款/u.test(line))
  if (mentionsRefund(question) || claims.some(line => mentionsRefund(line) || feeCalculation.test(line))) {
    const conflatedFees = /手续费/u.test(question) && !/违约金/u.test(question)
      && claims.some(line => /违约金/u.test(line) && amountOrFormula.test(line))
    // Scope only generic requirements to their clause. Keep monetary and approval checks on the full sentence.
    const invoiceRequest = scoped && invoiceTopic.test(question)
    function riskyRequirement(line: string) {
      if (!invoiceRequest) return requirement.test(line)
      if (strict) {
        return line.split(',').some(clause => {
          if (!requirement.test(clause)) return false
          if (mentionsRefund(clause) || /才能退|交回|退回/u.test(clause)) return true
          const payment = /(?:公对公|公司对公司|转对公)(?:转账|转款)?$/u.test(clause)
            && approved.some(hit => hit.version.trim() && /公司发票|对公开票/u.test(hit.text) && /公对公|公司对公司/u.test(hit.text))
          return !payment
            && !/开票需要提供的材料请向财务核实/u.test(clause)
        })
      }
      return line.split(',').some(clause => requirement.test(clause)
        && (!invoiceTopic.test(clause) || mentionsRefund(clause) || feeCalculation.test(clause)))
    }
    const riskyTerms = (line: string) => amountOrFormula.test(line) || refundDecision.test(line) || riskyRequirement(line)
      || (feeCalculation.test(line) && /\d+\.\d+|乘|除以|扣除|[=\/+]/u.test(line))
      || /必附|必交|需上传|应退额|免手续费|已获批|免违约金/u.test(line)
    const asksForDecision = /(?:全额|全部|能否|能不能|可以).{0,5}(?:退款|退费|退还)|减免多少|扣多少/u.test(question)
    // Structured Wiki may already have removed the disputed clause and retained verified facts.
    const lacksDecisionEvidence = asksForDecision && result.kind === 'answered' && approved.length === 0
    const rules = new Set(approved.filter(hit => mentionsRefund([hit.title, hit.section, hit.text].join(' ')))
      .flatMap(hit => sentences(hit.text)))
    // A later reminder cannot assign refund semantics to an earlier trial requirement.
    // A refund subject can, however, govern a subsequent amount, approval or payment promise.
    let refundActive = mentionsRefund(question)
    const approvalClaim = /(?:无需|免于|不必|需要|须|需|直接|可以|应由|由|要).{0,10}(?:审批|批准|审核)|已(?:经)?(?:获批|批准|通过|审批|审核(?!制度|资料|条款|文件))|(?:审批|审核)(?:通过|完成)|免审/u
    const paymentClaim = /(?:明天|今天|后天|日内|保证|一定|将|会|已|准时|最晚|即可|周[一二三四五六日]|[0-9]日).{0,8}到账|(?:退还|退款|退费|应退|扣除|扣费|退回|金额)[:：为]?[0-9]/u
    const hit = locations.find(({ line }) => {
      const explicit = mentionsRefund(line) || feeCalculation.test(line)
      if (explicit) refundActive = true
      else if (/试听|试课|公开课|排课/u.test(line)) refundActive = false
      if (strict && refundActive) {
        const promise = line.split(',').some(clause =>
          !/^(?:目前|暂时|现在)?(?:无法|不能|不敢|不)(?:保证|承诺|确定)/u.test(clause)
          && /(?:审批|审核|申请)(?:已|已经)?(?:获|得到|被)?(?:同意|批准|通过)|(?:今天|明天|后天|下周|月底|周末|肯定|准能|一定|保证|最迟|已).{0,10}(?:到账|收到(?:钱|款|退款)|入账)/u.test(clause))
        if (promise) return true
        if (/^(?:目前|暂时|现在)?(?:无法|不能|不敢|不)(?:保证|承诺|确定)[^,]{0,10}到账$/u.test(line)) return false
        if (!explicit && /开票|出票/u.test(line) && !/到账|审批|才能退/u.test(line)
          && approved.some(hit => hit.version.trim() && sentences(hit.text).includes(line))) return false
      }
      const decision = approvalClaim.test(line) || paymentClaim.test(line)
        || /减免(?:一半|全部)|[一二三四五六七八九十两\d]+个?(?:工作日|天|小时)到账/u.test(line)
      const relevant = refundActive || /到账|扣费|应退/u.test(line)
      return (!scoped || relevant) && (riskyTerms(line) || (scoped && decision)) && !rules.has(line)
    })
    if (lacksDecisionEvidence || conflatedFees || hit) {
      const parentMessage = result.deliverable?.kind === 'parent_message'
        || (/家长/u.test(question) && /回复|怎么说|话术|怎么回|直接发/u.test(question))
      report?.({ rule: lacksDecisionEvidence ? 'refund.decision' : conflatedFees ? 'refund.fees' : 'refund.claim',
        field: hit?.field ?? 'question', sentence: hit?.sentence ?? 1,
        crossSentence: Boolean(hit && !mentionsRefund(hit.line) && !mentionsRefund(question)) })
      if (scoped && context.intent === 'trial_rule' && !refundTopic.test(question)) {
        return checkWithStaff('请核实试听审批依据', ['能否直接安排试听需核对适用的现行条款。退费事项请经办人另行核实。'], parentMessage)
      }
      return refundFallback(question, parentMessage)
    }
  }
  if (!supervisionTopic.test(question) && claims.some(line => /处罚|巡班|红黄线|教学督导/u.test(line))
    && unsupported(supervisionTopic, line => enforcement.test(line))) {
    return checkWithStaff('缺少对应业务的正式处理依据', [
      '请向负责岗位核实当前业务的适用条款和下一步操作，先不要依据其他场景的记录作出承诺。',
    ])
  }
  const policyTopic = /投诉/u.test(question) ? /投诉/u : /督导|(?<!试)听课|巡班|教学检查|教师违规/u
  if (supervisionTopic.test(question) && (unsupported(policyTopic, line => enforcement.test(line))
    || (result.kind === 'insufficient' && !result.referenceIds.length && /投诉|听课|课堂/u.test(question)))) {
    if (/投诉/u.test(question)) {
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
