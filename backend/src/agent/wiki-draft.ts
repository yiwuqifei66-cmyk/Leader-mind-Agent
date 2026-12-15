import type { AgentInput, AgentResult } from '../contracts.js'
import { priceConcern } from '../wiki-query.js'
import type { AgentContext } from './context.js'
import type { SearchMatch } from './retrieval.js'

const communication = /怎么(?:回|说|沟通|劝|跟进|应对)|如何(?:回复|回应|沟通|应对)|话术|微信|帮我回|发给|写.{0,6}(?:回复|一段)|怎么跟.{0,5}说/u
const refinement = /^(?:再|帮我|请|能不能|给我|麻烦|说得|写得|改得|改成|更|稍微|用|一点|一些|一下|短|简短|简洁|精简|口语|自然|换个说法|换一种说法|换一版|直述|委婉|直接|点|些|儿|线下|线上|试听前|试听后|总价高|高|了|的|吧|[\s，,。！!])+$/u

export function priceDraftTopic(context: AgentContext, input: AgentInput): string | undefined {
  if (context.intent !== 'method' || context.appointmentChange || input.attachment) return
  let topic = input.question
  // Some purely stylistic changes do not carry a business scene in the normal router.
  if (refinement.test(input.question)) {
    const turns = [input.question]
    for (const turn of input.history.slice(-6).reverse()) {
      if (!turn.answer || turn.answer.deliverable?.kind !== 'parent_message') break
      turns.unshift(turn.question)
      if (!refinement.test(turn.question)) break
    }
    if (!communication.test(turns.join(' ')) && communication.test(context.topicQuestion)) turns.unshift(context.topicQuestion)
    topic = turns.join(' ')
  }
  if (!priceConcern.test(topic) || !communication.test(topic) || /朋友圈|审批|审核|退费|发票|到账|出题/u.test(topic)) return
  return topic
}

export function safePriceDraft(topic: string): AgentResult {
  const student = /(?:给|跟|回|发给)(?:学员|学生)/u.test(topic) && !topic.includes('家长')
  const you = student ? '你' : '您'
  const learner = student ? '你' : '孩子'
  const short = /短|精简|简洁/u.test(topic)
  const direct = short || /直述|直接/u.test(topic)
  const later = topic.lastIndexOf('试听后') > topic.lastIndexOf('试听前')
  const offline = topic.lastIndexOf('线下') > topic.lastIndexOf('线上')
  const change = /换个说法|换一种说法|换一版/u.test(topic)
  const cost = direct ? '学费是统一标价的。' : '一整期的费用确实得好好算算。学费这边大家都是同一个标准。'
  const payment = topic.includes('分期') ? '分期的事我先核实一下再回' + you + '。' : ''
  const benefit = later
    ? '刚才试听下来，' + learner + '原来卡住的地方，听完能自己讲清楚了吗？要是这种讲法适合' + learner + '，我们就聊聊报名安排。'
    : short
      ? '让' + learner + '带个问题来试听，看看听完能不能自己解决，再决定报不报。'
    : change
      ? '值不值得报，咱们用一节课来判断。让' + learner + '带个平时没弄懂的问题来试听，看看听完能不能自己解决。'
      : '咱们可以让' + learner + '带一个平时没弄懂的问题' + (offline ? '来现场试听' : '来试听') +
        '，看看老师怎么讲，听完再让' + learner + '用自己的话说一遍。能听明白、自己会用，这钱才花得值。' + you + '看哪天方便？'
  const text = cost + payment + benefit
  return { kind: 'insufficient', title: '可以这样回', steps: [text],
    deliverable: { kind: 'parent_message', text }, referenceIds: [] }
}

// A single pricing passage may contain a table for both formats.
function applicableTerms(source: string, format: string) {
  if (!format) return []
  const terms: string[] = []
  let column = -1
  for (const line of source.split('\n')) {
    if (line.includes('|')) {
      const cells = line.split('|')
      if (line.includes('线上') && line.includes('线下')) column = cells.findIndex(cell => cell.includes(format))
      else if (column >= 0 && cells[column]) terms.push(cells[column]!)
    } else {
      column = -1
      terms.push(...line.split(/[，。；]/u).filter(part => part.includes(format) && !part.includes(format === '线上' ? '线下' : '线上')))
    }
  }
  return terms.map(term => term.replace(/\s/g, ''))
}

export function checkPriceDraft(result: AgentResult, topic: string, observed: Map<string, SearchMatch>): AgentResult {
  const text = result.deliverable?.text ?? ''
  const visible = [result.title, text, result.followUp].join(' ').normalize('NFKC')
  const cited = result.referenceIds.map(id => observed.get(id)).filter((hit): hit is SearchMatch =>
    !!hit && hit.status === 'reviewed' && hit.category === 'policy' && hit.visibility !== 'personal')
  const claims = visible.match(/\d[\d,.]*\s*(?:元|块|次|节|课时|小时|天|折|%|周|月|年|期)|[¥￥]\s*\d+|\d{3,}/gu) ?? []
  const format = topic.match(/线上|线下/gu)?.at(-1) ?? ''
  const terms = cited.flatMap(hit => applicableTerms(hit.text, format))
  const unsupported = claims.some(claim => !terms.some(term => term.includes(claim.replace(/\s/g, ''))))
    || (format && visible.includes(format === '线上' ? '线下' : '线上'))
    || (result.kind === 'answered' && !cited.length)
  const risky = /折扣|优惠|打折|便宜|争取|减免|特价|内部价|商量价格|送课|赠课|额外送|免费|保过|保证|一定能|转账|转入|限额|付款|收款|缴费|先交|定金|占位|发红包|减\d|少收|降价|让价|申请.{0,6}价/u
  const installment = visible.includes('分期') && (!/分期.{0,12}(?:核实|确认一下|问一下)/u.test(visible)
    || /(?:可以|支持|不能|无法|不行|能办).{0,4}分期|分期.{0,5}(?:可以|支持|不行|没问题)/u.test(visible))
  const wrongStage = topic.lastIndexOf('试听前') > topic.lastIndexOf('试听后') && /试听下来|刚才上课|听完这节课了/u.test(visible)
  if (result.deliverable?.kind !== 'parent_message' || unsupported || risky.test(visible) || installment || wrongStage
    || !/统一|公示|明码|同一.{0,3}标准/u.test(text) || !/学|课堂|练习|试听|老师/u.test(text)
    || /无法回答|资料不足|知识库|没有依据|无法提供/u.test(text)) return safePriceDraft(topic)
  return result
}
