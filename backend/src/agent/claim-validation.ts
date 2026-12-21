import { channel, feeFact, feeLines, has, trialFact, words } from './terms.js'
import type { SearchMatch } from './retrieval.js'

const refund = words('返款', '返还学费', '退款', '退费', '退还', '退回', '退钱', '退课', '退学费', '原款', '原个人款', '违约金', '手续费', '应退', '扣费')
const invoice = words('开票', '发票', '公对公', '公司对公司', '转对公', '出票')
const settlement = words('到账', '入账', '收到钱', '收到款', '到卡', '钱已到', '款已到', '打款了', '已打款', '退到您卡上', '进钱包', '打到卡', '钱会到', '钱就到', '收到这笔钱')
const decision = words('拍板', '放行', '获批', '批准', '审批通过了', '已审批通过', '已经审批通过', '审核通过了', '已通过审核', '已经通过审核',
  '通过了', '已批复', '批好', '批下来', '批了', '同意了', '已同意', '已经同意', '已获同意', '点头',
  '审批已通过', '审核已通过', '通过审批了', '已通过审批', '已经通过审批', '包过', '保证通过',
  '肯定能退', '一定能退', '保证退', '准能收到', '一定收到', '肯定收到', '保证收到', '已退回', '已退款', '已返款', '马上打款')
const headings = new Set(['沟通', '处理建议', '回复家长', '家长话术', '对公开票', '公司发票', '退费申请', '退款说明', '已核实部分现行条款', '退款材料清单', '退费材料核对', '时限说明', '给家长的回复'])
const reminders = new Set([
  '以上依据含脱敏演示资料,办理时以教务确认的现行口径为准', '以上含个人资料,仅供工作准备参考',
  '以上含经验话术,办理事项以适用的现行制度为准',
  '现有资料不足', '现有资料无法确认这项教务处理办法', '请补充相关场景,或向负责教务核实现行口径',
  '现行已审核制度中存在冲突条款,相关争议事项暂无法直接确认,请联系教务负责人核实最新生效口径',
  '写作', '您好,稍后向您反馈',
  '先确认退费申请阶段', '是否已经提交决定了下一步是补材料,还是核对已有申请的处理情况', '这笔退费已经提交申请了吗',
  '退费处理方向', '既然已经提交,先请负责岗位核对申请、审批和处理记录,再确认能否答复家长',
  '先核对退费申请是否已提交', '如尚未提交,向负责岗位确认申请依据和需要准备的材料', '这笔退费能否办理仍需核对适用制度和申请依据',
  '核对退费合同和付款记录', '退费请另行核实', '现行已审核制度存在冲突,暂无法直接确认', '退款暂需核实', '退款待核实',
  '退款到账时间需要向财务核实', '开票需要提供的材料请向财务核实', '先核对合同',
  '返款审批结果待核实', '返款到账时间待核实', '审批结果待核实', '到账时间待核实', '退款审批结果待核实', '退款请向财务核实', '退款到账时间待核实', '请先核实退款审批结果',
])

function disclaimer(text: string) {
  for (const subject of ['', '退款', '原款', '这笔退款']) {
    for (const time of ['', '目前', '暂时', '现在']) {
      for (const verb of ['无法保证', '不能保证', '不保证', '不能承诺', '不承诺', '无法承诺', '无法确定']) {
        const prefix = subject + time + verb
        if (text.startsWith(prefix) && ['下周到账', '明天到账', '到账时间', '退款到账时间', '何时到账',
          '具体到账时间', '退款金额', '审批通过', '退款审批通过', '到账'].includes(text.slice(prefix.length))) return true
      }
    }
  }
  return false
}

export function sentences(text: string) {
  return text.normalize('NFKC').split(/[。！？!?；;\n]+/u)
    .map(line => Array.from(line).filter(char => char.trim() && !'*_`'.includes(char)).join('')).filter(Boolean)
}

type Location = { line: string; field: string; sentence: number }

const trialLabels = new Set(['试听', '试听预约', '试听安排', '试听审批', '试听费用', '线上试听', '线下试听', '待核实', '试课前的准备', '写作', '对话答复'])
const trialPrompts = new Set(['请核对线上试听流程', '先核对学员的学习目标和可预约时段', '现有资料不足', '您好,稍后向您反馈',
  '以上依据含脱敏演示资料,办理时以教务确认的现行口径为准', '以上含个人资料,仅供工作准备参考',
  '以上含经验话术,办理事项以适用的现行制度为准'])

export function bindTrialClaims(locations: Location[], approved: SearchMatch[], format: ReturnType<typeof channel>) {
  const arrangements = new Set<string>()
  for (const source of approved) {
    for (const raw of feeLines(source.text)) {
      if (raw.includes('?')) continue
      for (const line of sentences(raw)) {
        const fact = trialFact(line)
        if (!fact || fact.type === 'price') continue
        const scope = source.scope?.format
        const actual = fact.format ?? (scope === 'online' || scope === 'offline' ? scope : undefined)
        if (actual === format) arrangements.add(line)
      }
    }
  }
  const prices: NonNullable<ReturnType<typeof feeFact>>[] = []
  for (const location of locations) {
    const { line, field } = location
    if ((field === 'title' || field === 'conclusion') && trialLabels.has(line)) continue
    if (trialPrompts.has(line) || arrangements.has(line)) continue
    const fact = trialFact(line)
    if (fact?.type !== 'price') return { rejected: location }
    prices.push(fact.price)
  }
  return { prices }
}

type Facet = 'payment' | 'application' | 'materials' | 'period' | 'amount' | 'approval' | 'settlement' | 'condition' | 'unknown'

function classify(clause: string): Facet {
  if (settlement.test(clause)) return 'settlement'
  if (decision.test(clause) || ['审批通过', '审核通过', '同意退款', '已批'].includes(clause)) return 'approval'
  if (clause === '原为个人付款的' || clause.endsWith('次直播课')) return 'condition'
  if (has(clause, '工作日', '出票', '开票约')) return 'period'
  if (has(clause, '开票材料', '开票需要提供', '确认函', '须附', '付款凭证')) return 'materials'
  if (has(clause, '元', '%', '金额', '比例', '扣费')) return 'amount'
  if (has(clause, '公对公', '转对公')) return 'payment'
  if (has(clause, '申请原个人款项退款')) return 'application'
  if (has(clause, '先由公司转款', '申请退费')) return 'application'
  if (has(clause, '审批', '批准', '审核')) return 'condition'
  return refund.test(clause) ? 'condition' : 'unknown'
}

function numericField(text: string, prefix: string, suffix: string) {
  if (!text.startsWith(prefix) || !text.endsWith(suffix)) return false
  const value = text.slice(prefix.length, -suffix.length)
  return value.length > 0 && Array.from(value).every(char => '0123456789一二三四五六七八九十'.includes(char))
}

// Permit complete policy forms only. An arbitrary reviewed sentence may describe a case.
function policyForm(rule: string) {
  if (numericField(rule, '教务收到完整退费材料后须在', '个工作日内完成审核提交')) return true
  if (['线上', '线下'].some(channel => numericField(rule, channel + '班每学期安排', '次直播课'))) return true
  if (['开票约', '出票周期约'].some(start => ['个工作日', '天', '周'].some(unit => numericField(rule, start, unit)))) return true
  if (['开票材料包括', '开票需要提供'].some(start => rule === start + '公司协议和上课确认函'
    || rule === start + '公司协议和上课确认函,约一周出票')) return true
  if (rule === '退费申请由经办教务核对原合同与付款凭证') return true
  if (!rule.startsWith('课程')) return false
  // Keep course and condition identifiers attached to the exact cited rule.
  const body = rule.slice(3)
  const [charge, approval, extra] = body.split(',')
  if (extra !== undefined) return false
  if (charge && approval?.startsWith('审批须附') && approval.endsWith('表')
    && approval.length <= 10 && numericField(charge, '普通退费经审批后按未消耗金额的', '%扣费')) return true
  if (charge?.startsWith('符合条件') && charge.endsWith('且已审批的特殊退费') && charge.length <= 18
    && approval && numericField(approval, '减免手续费的', '%')) return true
  return numericField(body, '提前解约违约金按合同基数的', '%计算')
}

function facts(sources: SearchMatch[]) {
  const rules = new Set(sources.flatMap(source => sentences(source.text)))
  const payment = (rules.has('申请公司发票的前提是公对公转账') || rules.has('公司发票必须走公对公转账'))
    && !Array.from(rules).some(rule => has(rule, '无需公对公', '不用公对公', '不需要公对公', '不得公对公'))
  const application = rules.has('原为个人付款的,先由公司公对公转款至对应校区账户,再申请原个人款项退款')
  // Index complete, recognised forms by clause type. A shorter clause cannot
  // borrow a match from a longer rule that carries a prerequisite or exception.
  const allowed = new Map<Facet, Set<string>>()
  function bind(line: string) {
    for (const clause of line.split(',')) {
      const facet = classify(clause)
      if (facet === 'approval' || facet === 'settlement' || facet === 'unknown') continue
      const forms = allowed.get(facet) ?? new Set<string>()
      forms.add(line)
      allowed.set(facet, forms)
    }
  }
  if (payment) {
    for (const start of ['公司发票必须走公对公转账', '申请公司发票的前提是公对公转账', '先转对公', '开票需要转对公']) {
      bind(start)
      if (application) {
        bind(start + ',再申请原个人款项退款')
        bind(start + ',先由公司转款,再申请原个人款项退款')
      }
    }
    if (application) {
      bind('再申请原个人款项退款')
      bind('先由公司转款,再申请原个人款项退款')
      bind('原为个人付款的,先由公司公对公转款至对应校区账户,再申请原个人款项退款')
    }
  }
  for (const rule of rules) {
    if (policyForm(rule)) bind(rule)
  }
  return allowed
}

export function unsupportedClaim(question: string, locations: Location[], sources: SearchMatch[], strict: boolean, scoped: boolean) {
  const financial = refund.test(question) || (invoice.test(question) && (!question.includes('个人发票') || has(question, '公司发票', '对公')))
  const allowed = facts(sources)
  const preparation = ['退费前', '申请退费前需', '请', '']
  const materials = ['合同', '缴费凭证', '已上课记录', '退费申请书', '支付凭证', '收据截图', '协议编号', '剩余课时记录', '付款凭证', '原合同']
  const mixed = locations.some(item => refund.test(item.line) || settlement.test(item.line))
  const financialDraft = locations.some(({ line }) => refund.test(line) && !reminders.has(line) && !disclaimer(line))
  let paymentExplained = false
  for (const location of locations) {
    const { line, field, sentence } = location
    if ((field.startsWith('label.') || field.startsWith('fill.'))
      && ['还没提交', '还没提交申请', '已经提交', '已经提交申请'].includes(line)) continue
    const clauses = line.split(',').map(text => ({ text, facet: classify(text) }))
    const individual = clauses.findIndex(({ text, facet }) =>
      (facet === 'approval' || facet === 'settlement') && !reminders.has(text) && !disclaimer(text))
    if (individual >= 0 && !reminders.has(line) && !disclaimer(line)) {
      return { field, sentence, line, clause: individual + 1, facet: clauses[individual]!.facet }
    }
    const active = financial || financialDraft || refund.test(line)
      || (strict && invoice.test(line) && !line.includes('个人发票'))
    if (question.includes('手续费') && !question.includes('违约金') && line.includes('违约金')) return location
    const check = preparation.find(prefix => line.startsWith(prefix + '核对'))
    if (check !== undefined && line.slice(check.length + 2).replaceAll('与', '和').split('和').flatMap(item => item.split('、'))
      .every(item => materials.includes(item))) continue

    if (headings.has(line) || reminders.has(line) || disclaimer(line)) continue
    if (!scoped && mixed && has(line, '需要补充', '必须')) return location
    if (!active) continue
    if (!strict && scoped && invoice.test(question) && invoice.test(line) && !settlement.test(line)) continue
    if (line.startsWith('再申请原个人款项退款') && !paymentExplained) return location
    // Multi-clause templates above were checked as a unit to retain their conditions.
    // For everything else each clause needs its own proof, including an implicit subject.
    for (const [index, { text, facet }] of clauses.entries()) {
      if (reminders.has(text) || disclaimer(text)) continue
      if (allowed.get(facet)?.has(line)) {
        if (facet === 'payment') paymentExplained = true
        continue
      }
      return { field, sentence, line, clause: index + 1, facet }
    }
  }
}
