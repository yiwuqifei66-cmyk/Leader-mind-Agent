import { setTimeout as delay } from 'node:timers/promises'
import type { AgentAdapter, AgentInput, AgentResult } from './contracts.js'
import type { KnowledgePassage } from './knowledge.js'

export type SearchMatch = KnowledgePassage & { referenceId: string }
export type Search = (runId: string, query: string) => SearchMatch[]

const consultation = /咨询|试听|公开课|课程介绍/
const training = /带教|演练|新人|实操|独立开展|独立处理/
const consultationTitle = '预约试听前的核对清单'
const otherTopics = [/退款|退费/, /排班|开班/, /库存|仓库/, /工资|绩效/, /学员档案|学生档案/]

function requestsActualRecord(question: string): boolean {
  const entity = /学员|学生|订单|退款|退费|报名|到课|试听|档案|课程|出勤/
  const lookup = /查一下|帮我查|查查|查出|导出|现在到哪|现在.*(?:状态|进度)|到哪[一]?步|到账了吗|是否到账|报了什么|报了哪|什么时候到账|谁.*(?:报名了|试听了|没来)|哪些.*(?:没来|已退款)/
  const person = /(?:某|这|那)(?:位|个|名)?(?:学员|学生)|[\p{Script=Han}]{1,3}同学|张三|李四|王五|小明|小红/u
  const status = /进度|状态|报了|退了|退到|到账|到课|还剩|处理完|档案.*(?:内容|信息)|试听.*(?:几点|哪天|什么时候|哪个校区|预约成功|约上)|预约.*(?:结果|几点|哪天|什么时候|成功)/
  if (/(?:学员|订单|退款|报名)(?:号|编号|单号)\s*[：:]?\s*[\da-z-]{3,}/i.test(question)) return true
  if (/怎么查|如何查|查询方法|核对流程|核对什么/.test(question)) return false
  return entity.test(question) && (lookup.test(question) || (person.test(question) && status.test(question)))
}

function campusProvided(text: string): boolean {
  return Array.from(text.matchAll(/([\p{Script=Han}a-z\d]{1,12})校区/giu), (match) => match[1] ?? '')
    .some((name) => !/哪|什么|确认|核对|适用|对应|所在|所属|需要|每个|各|该|校区/.test(name))
}

function formatProvided(text: string): boolean {
  return /线上|线下/.test(text) && !/线上.{0,3}线下|线下.{0,3}线上/.test(text)
}

function explain(input: AgentInput, search: Search): AgentResult {
  const { question, runId } = input
  if (requestsActualRecord(question)) {
    return {
      kind: 'needs_verification', title: '实际记录需要核实', referenceIds: [],
      steps: [
        '请由负责该业务的教务人员在对应的学员档案、报名或退款记录中核实。',
        '先确认校区、业务阶段和负责岗位，再核对当前节点及记录更新时间。',
      ],
      followUp: '你可以只描述业务场景，我可以提供对应的核实步骤。',
    }
  }

  const previous = input.history.at(-1)
  // Resolve a short reply to the previous question, rather than searching for “线上” alone.
  const continuation = previous?.answer?.kind === 'needs_more_info'
    && previous.answer.title === consultationTitle && !consultation.test(question)
    && /校区|线上|线下/.test(question) && question.length <= 50 && !/[?？]/.test(question)
  const earlier = continuation ? input.history.slice(input.history.findLastIndex((turn) => consultation.test(turn.question))) : []
  const context = [...earlier.map((turn) => turn.question), question]
  const query = context.join(' ')
  const matches = search(runId, query)
  let source: SearchMatch | undefined
  if (training.test(query)) {
    source = matches.find((result) => result.documentId === 'training') ?? matches[0]
  } else if (/两道|两种|区别|关系|衔接/.test(query) && consultation.test(query)) {
    source = matches.find((result) => result.documentId === 'notes') ?? matches[0]
  } else if (consultation.test(query)) {
    source = matches.find((result) => result.documentId === 'consultation-review' && result.passageId === 'p1') ?? matches[0]
  } else {
    const topic = otherTopics.find((pattern) => pattern.test(query))
    source = topic ? matches.find((hit) => topic.test(`${hit.title} ${hit.section} ${hit.text}`)) : matches[0]
  }

  if (!source) {
    return {
      kind: 'insufficient', title: '现有资料不足', referenceIds: [],
      steps: ['这一问题暂时没有足以支持处理建议的资料。'],
      followUp: '你可以补充业务环节，或请项目组收录教务已确认的处理办法。',
    }
  }

  const referenceIds = [source.referenceId]
  if (source.documentId === 'consultation-review' && source.passageId === 'p1' && consultation.test(query)) {
    const needsCampus = !context.some(campusProvided)
    const needsFormat = !context.some(formatProvided)
    let followUp: string | undefined
    if (needsCampus && needsFormat) followUp = '请补充校区，以及这次是线上还是线下试听。'
    else if (needsCampus) followUp = '请补充这次试听适用的校区。'
    else if (needsFormat) followUp = '请补充这次试听是线上还是线下。'
    return {
      kind: followUp ? 'needs_more_info' : 'answered',
      title: consultationTitle,
      steps: source.text.split(/\n\s*\n/u).flatMap((paragraph) => paragraph.split(/(?<=[。！？])/u))
        .map((sentence) => sentence.trim()).filter(Boolean).slice(0, 6),
      ...(followUp ? { followUp } : {}), referenceIds,
    }
  }

  return {
    kind: 'answered', title: source.section,
    steps: source.text.split(/\n\s*\n/u).slice(0, 4), referenceIds,
  }
}

export function createMockAgent(search: Search, chunkDelay = 32): AgentAdapter {
  return {
    async generate(input, onDelta, signal) {
      if (input.question === '模拟故障') {
        await delay(250, undefined, { signal })
        throw new Error('Simulated agent failure')
      }

      const result = explain(input, search)
      const characters = Array.from([result.title, ...result.steps, ...(result.followUp ? [result.followUp] : [])].join('\n\n'))
      for (let index = 0; index < characters.length; index += 8) {
        await delay(chunkDelay, undefined, { signal })
        onDelta(characters.slice(index, index + 8).join(''))
      }
      return result
    },
  }
}
