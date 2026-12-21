import { words, near, type Matcher } from './terms.js'
import type { KnowledgePassage } from '../knowledge.js'
import type { SearchConditions } from '../contracts.js'
import { matchesBusinessEvidence, type BusinessEvidenceGuide } from './business-evidence.js'
import type { AgentContext } from './context.js'
import { trialChecklistFields } from './checklist.js'
import { approvalSteps, fitsKnownScope, potentialApprovalScenarios, preparationSteps } from './evidence.js'

export type SearchMatch = KnowledgePassage & { referenceId: string }
export type Search = (runId: string, query: string, signal: AbortSignal, conditions?: SearchConditions) => SearchMatch[] | Promise<SearchMatch[]>
export type EvidenceRanker = (matches: readonly SearchMatch[], query: string) => SearchMatch[]

const sceneEvidence = {
  trial: words('预约试听', '安排试听', '线上试听', '线下试听', '试听预约', '试听前', '试听条件', '试听名额', '试听核对', '试听审批', '咨询审核'),
  review_relation: { test: (text: string) => text.includes('两道审核') || near(text, '审核', 16, '关系', '衔接', '区别', '区分', '独立步骤') },
  handover: words('交接', '移交', '接手'),
  morning_reading: words('晨读', '带读'),
  training: words('新人', '带教', '后备', '演练', '实操'),
  refund: words('退款', '退费'),
  schedule: words('排班', '开班', '分班'),
  profile: words('学员档案', '学生档案', '学籍', '交接'),
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

// Common actors such as 家长 or 老师 alone do not establish a match for these workflows.
const workflowAnchors: Array<[Matcher, Matcher]> = [
  [words('投诉'), words('投诉', '争议', '申诉', '升级处理')],
  [words('缺勤', '缺课', '没来上课', '没有来上课', '没上课', '没有上课', '没到课', '没有到课'), words('到课', '缺课', '考勤', '请假', '缺勤', '出勤')],
  [{ test: text => words('听课', '巡班', '课堂督导').test(text.replaceAll('试听课', '')) }, { test: text => words('听课', '巡班', '教学督导', '课堂观察', '教师反馈').test(text.replaceAll('试听课', '')) }],
  [{ test: text => near(text, '开班', 6, '清单', '检查', '准备') }, words('开班', '建群', '首课', '建联')],
  [{ test: text => words('复课').test(text.replaceAll('回复课', '')) }, { test: text => words('复课', '恢复上课').test(text.replaceAll('回复课', '')) }],
  [words('转班', '换班'), words('调班', '转班', '换班', '班级调整')],
  [words('作业'), words('作业', '教学跟进', '课后反馈')],
  [words('价格', '报价', '收费标准'), words('价格', '报价', '收费标准')],
  [words('赠送课时', '课时转给', '课时转让'), words('赠送课时', '课时转给', '课时转让', '课时转赠')],
  [{ test: text => near(text, '换', 3, '老师', '教师') }, { test: text => near(text, '换', 3, '老师', '教师') || words('教学交接', '师资调整').test(text) }],
  [words('级别测评', '水平测试', '重新测试'), words('测评', '水平测试', '重新测试')],
  [{ test: text => text.includes('调整班级') || near(text, '换到', 5, '级别') }, words('调班', '调整班级', '转班', '调级', '升班')],
]
const genericTerms = new Set([
  '家长', '学员', '孩子', '学生', '老师', '教师', '教务', '这个', '那个', '这名', '帮我', '问题', '事情',
  '希望', '想要', '课程', '学习', '进行', '工作', '提出', '要求', '已经', '直接', '现在', '目前', '出现',
  '之后', '安排', '情况', '一下子',
  '结果', '准确', '一个', '觉得', '下课', '我们', '质疑', '沟通', '资料', '检查', '系统',
  '学校', '家庭', '一点', '完整', '提前', '时间', '结束', '修改', '调整', '联系', '自己',
  '上课', '分钟', '经常', '还有', '其他', '反馈', '记录', '近期', '回复', '进度', '办理',
])
const sensitiveTopics = [
  words('退费', '退款', '退还', '违约金'), words('红线', '黄线', '处罚', '违规', '扣分'),
  words('付款', '支付', '转账', '收款', '收据', '发票', '缴费'), words('朋友圈', '发圈', '私域'), words('报价', '价格', '收费', '价目'),
]
const commonWords = new Set(['哪些', '什么', '怎么', '如何', '应该', '需要', '能否', '是否', '可以', '一下', '多少', '请问', '步骤', '流程', '处理', '方法', '具体', '相关', '办法', '怎么做', '怎么办'])

function matchScore(context: AgentContext, hit: SearchMatch): number {
  const heading = `${hit.title} ${hit.section}`
  const text = `${heading} ${hit.text}`
  const workflow = context.intent === 'method'
    ? workflowAnchors.find(([request]) => request.test(context.topicQuestion)) : undefined
  if (workflow && !workflow[1].test(heading) && !(hit.status === 'reviewed' && workflow[1].test(hit.text))) return 0
  if (near(context.topicQuestion, '投诉', 6, '老师', '教师') && words('退款', '退费').test(hit.section)
    && !words('退费', '退款').test(context.topicQuestion)) return 0
  if (workflow && workflow[1].test(hit.section)) return 4
  if (context.scene === 'general') {
    const shared = hit.category !== 'leader_script' && hit.visibility !== 'personal'
    if (shared && !workflow && sensitiveTopics.some(topic => topic.test(hit.section))
      && !sensitiveTopics.some(topic => topic.test(hit.section) && topic.test(context.topicQuestion))) return 0
    const terms = new Set(Array.from(segmenter.segment(context.topicQuestion.toLowerCase()))
      .filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2 && !commonWords.has(segment))
      .map(({ segment }) => segment))
    const lowerText = text.toLowerCase()
    const matched = [...terms].filter(term => lowerText.includes(term))
    if (shared) {
      const specific = matched.filter(term => !genericTerms.has(term))
      const headingMatch = specific.some(term => heading.toLowerCase().includes(term))
      if (!headingMatch || (hit.status === 'sample' && specific.length < 2 && terms.size > 2)) return 0
    }
    return matched.length
  }

  const anchor = sceneEvidence[context.scene]
  if (!anchor.test(text)) return 0

  // A training or handover passage may mention trials without covering the booking checklist.
  if (context.scene === 'trial' && words('交接', '带教', '新人', '演练', '关系', '资料出处').test(heading)
    && !words('试听前', '试听预约', '试听准备', '试听核对', '预约试听').test(hit.section)) return 0

  const relevance = anchor.test(hit.section) ? 3 : anchor.test(heading) ? 2 : 1
  return relevance
}

export async function retrieveEvidence(context: AgentContext, search: Search, runId: string, signal: AbortSignal,
  onScopeCheck?: () => void, rankEvidence?: EvidenceRanker, guide?: BusinessEvidenceGuide) {
  const excluded: { documentId: string; passageId: string; version: string; reason: string }[] = []
  function exclude({ documentId, passageId, version }: SearchMatch, reason: string) {
    excluded.push({ documentId, passageId, version, reason })
  }
  const hits = new Map<string, { hit: SearchMatch; score: number }>()
  const guidedHits = new Map<string, SearchMatch>()
  const conditions = { ...(context.campus ? { campus: context.campus } : {}), ...(context.format ? { format: context.format } : {}) }

  async function collect(query: string, guidedOnly = false) {
    if (!query) return
    signal.throwIfAborted()
    const matches = await search(runId, query, signal, Object.keys(conditions).length ? conditions : undefined)
    signal.throwIfAborted()
    if (matches.length) onScopeCheck?.()
    for (const hit of matches) {
      if (!fitsKnownScope(context, hit)
        && (context.intent !== 'trial_rule' || !potentialApprovalScenarios(context, hit).length)) {
        exclude(hit, 'scope')
        continue
      }
      const key = JSON.stringify([hit.documentId, hit.version, hit.passageId])
      if (guide && matchesBusinessEvidence(guide, hit) && !guidedHits.has(key)) guidedHits.set(key, hit)
      if (guidedOnly) {
        if (!guidedHits.has(key)) exclude(hit, 'guide')
        continue
      }
      const score = matchScore(context, hit)
      if (score <= 0) exclude(hit, 'relevance')
      else if (hits.has(key)) exclude(hit, 'duplicate')
      else hits.set(key, { hit, score })
    }
    signal.throwIfAborted()
  }

  // Local checklist queries already target preparation evidence. Keep their normal
  // search budget while looking for the more specific guide among the same hits.
  const useGuideQuery = guide && (guide.task !== 'trialPreparation' || rankEvidence)
    && guide.query !== context.primaryQuery && guide.query !== context.fallbackQuery
  if (useGuideQuery) await collect(guide.query, true)
  if (guidedHits.size) return { excluded, passages: [...guidedHits.values()], matchedGuide: guide }

  const extraTerms = words('缺勤', '缺课', '没有上课').test(context.topicQuestion) ? '缺课 请假 到课记录 补课'
    : near(context.topicQuestion, '开班', 6, '清单', '检查', '准备') ? '建群交接 首课通知 开班名单'
      : undefined
  if (extraTerms && context.intent === 'method') await collect(extraTerms)
  await collect(context.primaryQuery)
  if (guidedHits.size) return { excluded, passages: [...guidedHits.values()], matchedGuide: guide }
  const firstHits = [...hits.values()]
  const hasUsefulEvidence = firstHits.some(({ hit }) => {
    if (context.intent === 'trial_rule') {
      return approvalSteps(context, hit).some((step) => !context.asksWhetherCanBook || step.approval === 'required' || step.allowsDirectBooking)
    }
    const steps = preparationSteps(context, hit)
    return context.intent === 'trial_checklist' ? trialChecklistFields(steps).length > 0 : steps.length > 0
  })
  const shouldRephrase = !hasUsefulEvidence
    || (context.intent === 'trial_rule' && (!context.campus || !context.format))
    || (context.scene !== 'general' && !firstHits.some(({ score }) => score >= 3))
  if ((!extraTerms || context.intent !== 'method') && shouldRephrase && context.fallbackQuery !== context.primaryQuery) {
    await collect(context.fallbackQuery)
  }

  if (guidedHits.size) return { excluded, passages: [...guidedHits.values()], matchedGuide: guide }
  const matches = [...hits.values()].sort((left, right) => Number(left.hit.category === 'leader_script')
    - Number(right.hit.category === 'leader_script') || right.score - left.score
    || Number(right.hit.status === 'reviewed') - Number(left.hit.status === 'reviewed')).map(({ hit }) => hit)
  const passages = rankEvidence ? rankEvidence(matches, context.topicQuestion) : matches
  for (const hit of matches) {
    if (!passages.some(item => item.referenceId === hit.referenceId)) exclude(hit, 'rank')
  }
  return { passages, excluded }
}
