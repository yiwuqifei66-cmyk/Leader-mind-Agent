import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isConditionReply, isRefundStageReply, prepareContext } from './agent/context.js'
import { isBusinessProcedureRequest, isDraftRequest, isUnknownReply, isVagueRequest } from './agent/dialogue.js'
import { RequestError } from './contracts.js'
import type { Answer, Run } from './contracts.js'
import { writeTransaction } from './database.js'

export type WikiGapTopic =
  | 'consultation'
  | 'enrollment'
  | 'finance'
  | 'communication'
  | 'supervision'
  | 'forms'
  | 'pending_review'

export type WikiGapType =
  | 'missing_policy'
  | 'missing_scope_rule'
  | 'missing_template'
  | 'conflicting_policy'
  | 'pending_review'

export type WikiGapScope = 'online' | 'offline' | 'general'

export type WikiGapStatus = 'pending' | 'confirmed' | 'resolved' | 'dismissed'

export type WikiGapAction = 'confirm' | 'resolve' | 'dismiss'

export interface WikiGapItem {
  id: string
  topic: WikiGapTopic
  topicLabel: string
  gapType: WikiGapType
  gapTypeLabel: string
  scope: WikiGapScope
  scopeLabel: string
  count: number
  lastSeenAt: string
  status: WikiGapStatus
  revision: number
  updatedAt: string
}

export const wikiGapTopicLabels: Record<WikiGapTopic, string> = {
  consultation: '招生咨询与试听',
  enrollment: '报名排课与开班',
  finance: '收费退费与报销',
  communication: '家长沟通与话术',
  supervision: '督导考核与带教',
  forms: '常用协议与表格',
  pending_review: '待核查',
}

export const wikiGapTypeLabels: Record<WikiGapType, string> = {
  missing_policy: '缺少制度或流程',
  missing_scope_rule: '缺少适用口径',
  missing_template: '缺少模板或清单',
  conflicting_policy: '规则口径冲突',
  pending_review: '待核查',
}

export const wikiGapScopeLabels: Record<WikiGapScope, string> = {
  online: '线上',
  offline: '线下',
  general: '通用范围',
}

type GapRow = {
  id: string
  topic: WikiGapTopic
  gap_type: WikiGapType
  scope: WikiGapScope
  occurrence_count: number
  last_seen_at: string
  status: WikiGapStatus
  revision: number
  updated_at: string
}

type MessageRecord = {
  id: string
  question: string
  rowid: number
  attachment_id: string | null
}

type HistoryMessageRow = {
  id: string
  question: string
  attachment_id: string | null
}

const activeGapStores = new WeakMap<DatabaseSync, WikiGapStore>()

const SOCIAL_RE = /^(?:你们?好|您好|你好呀|你好啊|早上好|下午好|晚上好|早安|晚安|嗨|哈喽|在吗|hi|hello|hey|谢谢(?:你|您|啦|了)?|多谢|感谢(?:你|您)?|辛苦了|好的|好呀|收到|明白了|了解了|再见|拜拜|thanks|thank you|ok|(?:请问)?(?:你是谁|你会什么|你(?:都)?能做什么|你能帮我(?:做)?什么|怎么用(?:你|这个工作台)|你有什么功能))[呀啊呢\s.!！?？。~～]*$/iu
const TECHNICAL_ERROR_RE = /(?:服务异常|系统故障|网络错误|模型不可用|请求超时|连接失败|回复超时|回复生成失败|服务暂时不可用)/u
const MISSING_CONDITION_TITLE_RE = /(?:先核实.*适用条件|确认.*适用条件|先确认.*(?:阶段|你想做什么|家长的安排)|缺少.*条件|请补充.*(?:校区|形式))/u
const EXCLUDED_NOTICE_RE = /(?:个人(?:资料|知识|记忆|文档|笔记|材料|话术)|私人|仅本人|仅自己|话术库|主管话术|团队话术|leader_script|附件)/iu
const EXCLUDED_ANSWER_RE = /(?:个人(?:资料|知识|文档|笔记|材料)|你的个人|话术库|主管话术|个人话术|leader_script)/iu
const PRIVATE_OR_PERSONAL_RE = /(?:个人(?:资料|笔记|材料|记录|文档|模板|话术|清单|备忘|经验|总结|情况|隐私|反馈|知识|库|空间|上传|文件|记忆|偏好|习惯|设置|收藏|草稿|表格)|我(?:自己)?(?:的)?(?:笔记|资料|材料|记录|文档|客户|学员|学生|家长|微信|手机|班(?:级|上)?|草稿|安排|情况|聊天|对话|本地|桌面|电脑|手头|这边记的)|我(?:自己)?(?:上传|导入|保存|整理|写|记|存)的|本地(?:笔记|文档|资料|文件)|我(?:昨天|今天|刚才|之前|刚刚)?(?:跟|和|给)(?:家长|学员|学生|客户)|我带的(?:学员|学生|班)|我负责的(?:这|那)(?:位|个|名)?(?:学员|学生|家长)|私人|私下|私聊|保密|仅自己|仅本人|本人可见|只给我看|只自己看|别共享|不要共享|不要公开|别公开|不对外)/u
const IDENTIFIER_OR_PII_RE = /(?<!\d)1[3-9]\d{9}(?!\d)|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|(?<!\d)\d{17}[\dxX](?!\d)|(?:学员|订单|退款|退费|报名|工单|合同|发票|手机号|微信号|身份证|账号)(?:号|编号|单号)?\s*[:：]?\s*[a-z\d-]{4,}|(?:某|这|那)(?:位|个|名)?(?:学员|学生|孩子|小朋友|家长|老师)|[\p{Script=Han}]{1,3}(?:同学|小朋友)|张三|李四|王五|小明|小红/iu
const LEADER_SCRIPT_RE = /(?:leader_script|主管话术|个人话术|团队话术|话术库|话术草稿|核心话术|提炼话术|沉淀话术|我的话术|原话提炼|发布话术|撤回话术)/iu
const ATTACHMENT_REF_RE = /(?:(?:这|那|上一?|刚才|前面|刚刚)(?:个|份|张|段|一份|一张|次)?(?:上传的)?(?:文件|图(?:片)?|截图|文档|附件|表格|材料)|(?:文件|截图|图片|文档|附件)(?:里|中|上|内|说|写|提|显示)|(?:按|根据|结合|看)(?:这个|那个|上面|刚才|刚刚)?(?:附件|截图|图片|文件|上传的)|上传的(?:文件|图片|截图|文档|附件|材料))/u
const HISTORY_CUE_RE = /(?:上一个|前(?:面|一个)|刚才|刚刚|上面|还是(?:那|这)个|不是这个|回到|继续|展开|详细|再说|补充|更正|纠正|说错|改(?:为|成|到|线上|线下)|换(?:为|成|到)|(?:这|那)(?:一)?(?:笔|单|个|份|张|项|条|种)|里面|其中|它|文中|图中|表[里中]|(?:这|那)里(?:提|写|说|列|标)|一张表|空白(?:的)?(?:核对表|检查表|清单|表格)|改期|改约|取消)/u
const NEW_QUESTION_RE = /[?？]|怎么|如何|哪些|什么|哪一|多少|为什么|请问|能否|是否|流程|步骤|规则|要求|办理|处理|材料|制度|规定|政策|标准|口径/u
const SHARED_POLICY_SIGNAL_RE = /(?:(?:公司|团队|机构|总部|校区|教务|内部|现行|共享|官方|统一|正式).{0,10}(?:制度|规定|政策|流程|规范|标准|口径|办法|细则|规则|指南|指引|要求|知识库)|(?:现行|内部|共享|统一)(?:制度|规定|政策|流程|规范|标准|口径|办法|细则)|(?:审批|审核)(?:标准|流程|口径|规则|规定|制度)|(?:团队|共享)知识库)/u
const POLICY_QUESTION_SIGNAL_RE = /(?:制度|规定|政策|流程|规范|标准|口径|办法|细则|规则|要求|审批|审核|核对|清单|模板|表单|协议|条件|步骤|指南|指引|提前多久|怎么(?:办|处理|安排|执行|走|落地|操作|报|申请|确认)|如何(?:办|处理|安排|执行|落地|操作|申请|确认)|能否|能不能|可不可以|是否(?:需要|可以|能)|要不要|需不需要|需要.*(?:吗|多久|什么|哪些))/u

const ACTION_TO_STATUS: Record<WikiGapAction, WikiGapStatus> = {
  confirm: 'confirmed',
  resolve: 'resolved',
  dismiss: 'dismissed',
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function hashMessageKey(messageId: string): string {
  return sha256Hex(`wiki-gap-msg:v1:${messageId}`)
}

function hashConversationRef(conversationId: string): string {
  return sha256Hex(`wiki-gap-conv:v1:${conversationId}`)
}

function newGapBucketId(): string {
  return `gap_${randomBytes(8).toString('hex')}`
}

function safeParseAnswer(raw: string | null | undefined): Answer | undefined {
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as Answer
  } catch {
    return undefined
  }
}

function isSensitiveOrPrivateQuestion(text: string): boolean {
  return PRIVATE_OR_PERSONAL_RE.test(text)
    || IDENTIFIER_OR_PII_RE.test(text)
    || LEADER_SCRIPT_RE.test(text)
    || ATTACHMENT_REF_RE.test(text)
}

function isExcludedAnswerContext(answer: Answer | undefined): boolean {
  if (!answer) return false
  if (answer.kind === 'attachment_read') return true
  if (answer.attachmentEvidence) return true
  if (answer.usedMemories && answer.usedMemories.length > 0) return true
  if (answer.citations.some((citation) => citation.visibility === 'personal' || citation.category === 'leader_script')) return true
  if (answer.files?.some((file) => file.visibility === 'personal')) return true
  if (answer.notices?.some((notice) => EXCLUDED_NOTICE_RE.test(notice))) return true
  if (EXCLUDED_ANSWER_RE.test(answer.title) || answer.steps.some((step) => EXCLUDED_ANSWER_RE.test(step))) return true
  return false
}

function isExcludedQuestionText(text: string): boolean {
  if (SOCIAL_RE.test(text)) return true
  if (isSensitiveOrPrivateQuestion(text)) return true
  if (isDraftRequest(text) && !SHARED_POLICY_SIGNAL_RE.test(text) && !isBusinessProcedureRequest(text)) return true
  return false
}

function mightDependOnHistory(question: string): boolean {
  if (HISTORY_CUE_RE.test(question)) return true
  if (isConditionReply(question) || isRefundStageReply(question)
    || isUnknownReply(question) || isVagueRequest(question)) return true
  return question.length <= 40 && !NEW_QUESTION_RE.test(question)
}

function isEligibleSharedPolicyGap(topic: WikiGapTopic, intent: string, text: string): boolean {
  if (topic === 'pending_review') {
    return SHARED_POLICY_SIGNAL_RE.test(text)
  }
  if (intent === 'trial_rule' || intent === 'trial_checklist' || intent === 'refund_case') {
    return true
  }
  return POLICY_QUESTION_SIGNAL_RE.test(text) || SHARED_POLICY_SIGNAL_RE.test(text)
}

function toGapItem(row: GapRow): WikiGapItem {
  return {
    id: row.id,
    topic: row.topic,
    topicLabel: wikiGapTopicLabels[row.topic],
    gapType: row.gap_type,
    gapTypeLabel: wikiGapTypeLabels[row.gap_type],
    scope: row.scope,
    scopeLabel: wikiGapScopeLabels[row.scope],
    count: row.occurrence_count,
    lastSeenAt: row.last_seen_at,
    status: row.status,
    revision: row.revision,
    updatedAt: row.updated_at,
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isWikiGapAction(value: unknown): value is WikiGapAction {
  return value === 'confirm' || value === 'resolve' || value === 'dismiss'
}

function classifyTopic(scene: string, text: string): WikiGapTopic {
  if (scene === 'trial' || scene === 'review_relation' || scene === 'handover') return 'consultation'
  if (scene === 'refund') return 'finance'
  if (scene === 'schedule' || scene === 'morning_reading' || scene === 'profile') return 'enrollment'
  if (scene === 'training') return 'supervision'

  if (/口语测评|测评|试听|公开课|咨询|体验课|邀约|约课/u.test(text)) return 'consultation'
  if (/退费|退款|收费|学费|报价|价格|缴费|发票|开票|报销|财务|收款|转账/u.test(text)) return 'finance'
  if (/报名|排班|排课|分班|开班|调班|晨读|考勤|档案/u.test(text)) return 'enrollment'
  if (/家长沟通|沟通话术|话术|异议|回访|跟进|通知家长/u.test(text)) return 'communication'
  if (/带教|新人|后备教务|考核|督导|演练|培训|转正/u.test(text)) return 'supervision'
  if (/核对表|检查表|表单|模板|材料清单|协议|合同/u.test(text)) return 'forms'
  return 'pending_review'
}

function classifyGapType(
  topic: WikiGapTopic,
  intent: string,
  answer: Answer,
): WikiGapType {
  if (topic === 'pending_review') return 'pending_review'
  if (/冲突|不一致|口径不同/u.test(answer.title)
    || answer.steps.some((step) => /冲突|口径不同/u.test(step))) {
    return 'conflicting_policy'
  }
  if (intent === 'trial_checklist' || /核对表|检查表|模板|表单|清单/u.test(answer.title)) {
    return 'missing_template'
  }
  if (intent === 'trial_rule'
    || /审批口径|适用口径/u.test(answer.title)
    || answer.steps.some((step) => /缺少.*口径|未明确.*适用/u.test(step))) {
    return 'missing_scope_rule'
  }
  return 'missing_policy'
}

function hasGapTables(db: DatabaseSync): boolean {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('wiki_gaps', 'wiki_gap_events')",
  ).all() as Array<{ name: string }>
  return rows.length === 2
}

export function recordCompletedRunGap(db: DatabaseSync, run: Run, answer: Answer): void {
  const store = activeGapStores.get(db)
  if (!store) return
  store.captureCompletedRun(run, answer)
}

export function removeConversationGapContributions(db: DatabaseSync, conversationId: string): void {
  if (!hasGapTables(db)) return
  const sourceRef = hashConversationRef(conversationId)
  const affected = db.prepare(
    'SELECT DISTINCT gap_id AS gapId FROM wiki_gap_events WHERE source_ref = ?',
  ).all(sourceRef) as Array<{ gapId: string }>
  if (!affected.length) return

  db.prepare('DELETE FROM wiki_gap_events WHERE source_ref = ?').run(sourceRef)
  const now = new Date().toISOString()
  for (const { gapId } of affected) {
    const stats = db.prepare(
      `SELECT COUNT(*) AS count, MIN(occurred_at) AS firstSeenAt, MAX(occurred_at) AS lastSeenAt
       FROM wiki_gap_events WHERE gap_id = ?`,
    ).get(gapId) as { count: number; firstSeenAt: string | null; lastSeenAt: string | null } | undefined
    if (!stats || stats.count <= 0 || !stats.firstSeenAt || !stats.lastSeenAt) {
      db.prepare('DELETE FROM wiki_gaps WHERE id = ?').run(gapId)
    } else {
      db.prepare(
        `UPDATE wiki_gaps
         SET occurrence_count = ?, first_seen_at = ?, last_seen_at = ?, revision = revision + 1, updated_at = ?
         WHERE id = ?`,
      ).run(stats.count, stats.firstSeenAt, stats.lastSeenAt, now, gapId)
    }
  }
}

export class WikiGapStore {
  private closed = false

  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wiki_gaps (
        id TEXT PRIMARY KEY NOT NULL,
        topic TEXT NOT NULL CHECK (topic IN ('consultation', 'enrollment', 'finance', 'communication', 'supervision', 'forms', 'pending_review')),
        gap_type TEXT NOT NULL CHECK (gap_type IN ('missing_policy', 'missing_scope_rule', 'missing_template', 'conflicting_policy', 'pending_review')),
        scope TEXT NOT NULL CHECK (scope IN ('online', 'offline', 'general')),
        occurrence_count INTEGER NOT NULL CHECK (occurrence_count >= 1),
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'resolved', 'dismissed')),
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS wiki_gaps_bucket ON wiki_gaps(topic, gap_type, scope);
      CREATE INDEX IF NOT EXISTS wiki_gaps_status_last_seen ON wiki_gaps(status, last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS wiki_gap_events (
        dedup_key TEXT PRIMARY KEY NOT NULL,
        gap_id TEXT NOT NULL REFERENCES wiki_gaps(id) ON DELETE CASCADE,
        source_ref TEXT NOT NULL,
        topic TEXT NOT NULL CHECK (topic IN ('consultation', 'enrollment', 'finance', 'communication', 'supervision', 'forms', 'pending_review')),
        gap_type TEXT NOT NULL CHECK (gap_type IN ('missing_policy', 'missing_scope_rule', 'missing_template', 'conflicting_policy', 'pending_review')),
        scope TEXT NOT NULL CHECK (scope IN ('online', 'offline', 'general')),
        occurred_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS wiki_gap_events_gap_occurred ON wiki_gap_events(gap_id, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS wiki_gap_events_source_ref ON wiki_gap_events(source_ref);
    `)
    activeGapStores.set(this.db, this)
  }

  close(): void {
    this.closed = true
    if (activeGapStores.get(this.db) === this) {
      activeGapStores.delete(this.db)
    }
  }

  list(): WikiGapItem[] {
    const rows = this.db.prepare(
      `SELECT id, topic, gap_type, scope, occurrence_count, last_seen_at, status, revision, updated_at
       FROM wiki_gaps
       WHERE occurrence_count >= 1
       ORDER BY last_seen_at DESC, occurrence_count DESC, id ASC`,
    ).all() as GapRow[]
    return rows.map(toGapItem)
  }

  decide(id: string, body: unknown): WikiGapItem {
    if (typeof id !== 'string' || !id.trim() || id.length > 64) {
      throw new RequestError(400, 'INVALID_INPUT', '缺口编号无效。')
    }
    if (!isPlainRecord(body)) {
      throw new RequestError(400, 'INVALID_INPUT', '请提供有效的审核参数。')
    }
    const { revision, action } = body
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
      throw new RequestError(400, 'INVALID_INPUT', '请提供有效的当前版本号。')
    }
    if (!isWikiGapAction(action)) {
      throw new RequestError(400, 'INVALID_INPUT', '审核操作无效，仅支持 confirm、resolve 或 dismiss。')
    }

    const gapId = id.trim()
    const nextStatus = ACTION_TO_STATUS[action]
    return writeTransaction(this.db, () => {
      const existing = this.db.prepare(
        `SELECT id, topic, gap_type, scope, occurrence_count, last_seen_at, status, revision, updated_at
         FROM wiki_gaps WHERE id = ?`,
      ).get(gapId) as GapRow | undefined
      if (!existing) {
        throw new RequestError(404, 'NOT_FOUND', '找不到该知识缺口记录。')
      }
      if (existing.revision !== revision) {
        throw new RequestError(409, 'WIKI_GAP_CHANGED', '缺口状态已变化，请刷新后重试。')
      }
      const now = new Date().toISOString()
      const updated = this.db.prepare(
        `UPDATE wiki_gaps
         SET status = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ?`,
      ).run(nextStatus, now, gapId, revision)
      if (!updated.changes) {
        throw new RequestError(409, 'WIKI_GAP_CHANGED', '缺口状态已变化，请刷新后重试。')
      }
      const row = this.db.prepare(
        `SELECT id, topic, gap_type, scope, occurrence_count, last_seen_at, status, revision, updated_at
         FROM wiki_gaps WHERE id = ?`,
      ).get(gapId) as GapRow | undefined
      if (!row) {
        throw new RequestError(404, 'NOT_FOUND', '找不到该知识缺口记录。')
      }
      return toGapItem(row)
    })
  }

  captureCompletedRun(run: Run, answer: Answer): void {
    if (this.closed || activeGapStores.get(this.db) !== this) return
    if (run.status !== 'completed') return
    if (answer.kind !== 'insufficient') return
    if (isExcludedAnswerContext(answer)) return
    if (answer.clarifications && answer.clarifications.length > 0) return
    if (TECHNICAL_ERROR_RE.test(answer.title) || answer.steps.some((step) => TECHNICAL_ERROR_RE.test(step))) return
    if (MISSING_CONDITION_TITLE_RE.test(answer.title)) return

    const conversation = this.db.prepare(
      'SELECT temporary FROM conversations WHERE id = ?',
    ).get(run.conversationId) as { temporary: number } | undefined
    if (!conversation || Boolean(conversation.temporary)) return

    const message = this.db.prepare(
      'SELECT id, question, rowid, attachment_id FROM messages WHERE id = ?',
    ).get(run.messageId) as MessageRecord | undefined
    if (!message || message.attachment_id) return

    const trimmedQuestion = message.question.trim()
    if (trimmedQuestion.length < 2) return
    if (isExcludedQuestionText(trimmedQuestion)) return

    const needsHistory = mightDependOnHistory(trimmedQuestion)
    if (!needsHistory) {
      const preliminaryTopic = classifyTopic('general', trimmedQuestion)
      if (!isEligibleSharedPolicyGap(preliminaryTopic, 'method', trimmedQuestion)) return
    }

    const dedupKey = hashMessageKey(run.messageId)
    if (this.db.prepare('SELECT 1 FROM wiki_gap_events WHERE dedup_key = ?').get(dedupKey)) return

    let history: Array<{ question: string; answer?: Answer }> = []
    if (needsHistory) {
      const earlierRows = this.db.prepare(
        'SELECT id, question, attachment_id FROM messages WHERE conversation_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 12',
      ).all(run.conversationId, message.rowid) as HistoryMessageRow[]
      if (earlierRows.length > 0) {
        if (earlierRows.some((entry) => Boolean(entry.attachment_id) || isSensitiveOrPrivateQuestion(entry.question.trim()))) {
          return
        }
        const latestAnswerStmt = this.db.prepare(
          'SELECT answer FROM runs WHERE message_id = ? ORDER BY rowid DESC LIMIT 1',
        )
        const earlierTurnsNewestFirst: Array<{ question: string; answer?: Answer }> = []
        for (const entry of earlierRows) {
          const latest = latestAnswerStmt.get(entry.id) as { answer: string | null } | undefined
          const priorAnswer = safeParseAnswer(latest?.answer)
          if (isExcludedAnswerContext(priorAnswer)) {
            return
          }
          earlierTurnsNewestFirst.push({
            question: entry.question,
            answer: priorAnswer,
          })
        }
        history = [...earlierTurnsNewestFirst].reverse().map(({ question, answer: priorAnswer }) => ({
          question,
          ...(priorAnswer ? { answer: priorAnswer } : {}),
        }))
      }
    }

    const context = prepareContext({
      runId: run.id,
      question: trimmedQuestion,
      history,
    })

    if (context.intent === 'actual_record') return
    if (context.cannotSupplyDetails || context.hasOrphanedConditions) return
    if (context.intent === 'refund_case' && context.refundStage === 'submitted') return

    const combinedText = context.topicQuestion === trimmedQuestion
      ? trimmedQuestion
      : `${context.topicQuestion}\n${trimmedQuestion}`
    if (isExcludedQuestionText(combinedText)) return

    const topic = classifyTopic(context.scene, combinedText)
    if (!isEligibleSharedPolicyGap(topic, context.intent, combinedText)) return

    const gapType = classifyGapType(topic, context.intent, answer)
    const scope: WikiGapScope = context.format === 'online'
      ? 'online'
      : context.format === 'offline'
        ? 'offline'
        : 'general'

    const sourceRef = hashConversationRef(run.conversationId)
    const now = new Date().toISOString()

    writeTransaction(this.db, () => {
      const existsEvent = this.db.prepare(
        'SELECT 1 FROM wiki_gap_events WHERE dedup_key = ?',
      ).get(dedupKey)
      if (existsEvent) return

      const existingGap = this.db.prepare(
        'SELECT id, status FROM wiki_gaps WHERE topic = ? AND gap_type = ? AND scope = ?',
      ).get(topic, gapType, scope) as { id: string; status: WikiGapStatus } | undefined

      let gapId: string
      if (!existingGap) {
        gapId = newGapBucketId()
        this.db.prepare(
          `INSERT INTO wiki_gaps (id, topic, gap_type, scope, occurrence_count, first_seen_at, last_seen_at, status, revision, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, 'pending', 1, ?)`,
        ).run(gapId, topic, gapType, scope, now, now, now)
      } else {
        gapId = existingGap.id
        const reopen = existingGap.status === 'resolved' || existingGap.status === 'dismissed'
        this.db.prepare(
          `UPDATE wiki_gaps
           SET occurrence_count = occurrence_count + 1,
               last_seen_at = CASE WHEN last_seen_at < ? THEN ? ELSE last_seen_at END,
               status = CASE WHEN ? THEN 'pending' ELSE status END,
               revision = CASE WHEN ? THEN revision + 1 ELSE revision END,
               updated_at = ?
           WHERE id = ?`,
        ).run(now, now, Number(reopen), Number(reopen), now, gapId)
      }

      this.db.prepare(
        `INSERT INTO wiki_gap_events (dedup_key, gap_id, source_ref, topic, gap_type, scope, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(dedupKey, gapId, sourceRef, topic, gapType, scope, now)
    })
  }
}
