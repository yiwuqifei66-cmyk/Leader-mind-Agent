import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const defaultCases = new URL('../docs/business-acceptance-cases.json', import.meta.url)
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]'])
const caseBatchSize = 3
const answerKinds = new Set([
  'answered', 'needs_more_info', 'insufficient', 'needs_verification', 'attachment_read', 'conversation',
])

function workbenchOrigin(value) {
  const url = new URL(value)
  if (url.protocol !== 'http:' || !loopbackHosts.has(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('--base 须为本地工作台地址，例如 http://127.0.0.1:5173')
  }
  return url.origin
}

function stringList(value, field) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${field} 须为非空字符串组成的数组`)
  }
  return value
}

async function loadCases(path, expectedCount, alternate) {
  const data = JSON.parse(await readFile(path, 'utf8'))
  if (!Array.isArray(data) || !data.length || (expectedCount && data.length !== expectedCount)) {
    throw new Error(expectedCount ? `默认题库应包含 ${expectedCount} 道题` : '指定题库至少须有一道题')
  }
  const ids = new Set()
  return data.map(({ id, title, turns }) => {
    if (typeof id !== 'string' || !id.trim() || ids.has(id) || typeof title !== 'string'
      || !title.trim() || !Array.isArray(turns) || !turns.length) {
      throw new Error('每道题须有唯一 id、名称和至少一轮对话')
    }
    ids.add(id)
    const compiledTurns = turns.map((turn, index) => {
      const label = `${id}.${index + 1}`
      const question = alternate ? turn.alternateQuestion : turn.question
      if (typeof question !== 'string' || !question.trim() || !answerKinds.has(turn.kind)) {
        throw new Error(`${label} 缺少问题或有效的答复类型`)
      }
      const { followUp, sourceSection } = turn
      if (followUp !== undefined && followUp !== null && (typeof followUp !== 'string' || !followUp.trim())) {
        throw new Error(`${label}.followUp 须为正则表达式或 null`)
      }
      if (sourceSection !== undefined && (typeof sourceSection !== 'string' || !sourceSection.trim())) {
        throw new Error(`${label}.sourceSection 须为章节正则表达式`)
      }
      const patterns = (field) => stringList(turn[field], `${label}.${field}`).map((item) => new RegExp(item, 'u'))
      return {
        ...turn,
        question,
        required: patterns('required'),
        forbidden: patterns('forbidden'),
        sources: stringList(turn.sources, `${label}.sources`),
        sourceSection: sourceSection === undefined ? undefined : new RegExp(sourceSection, 'u'),
        followUp: typeof followUp === 'string' ? new RegExp(followUp, 'u') : followUp,
      }
    })
    return { id, title, turns: compiledTurns }
  })
}

async function request(origin, path, { method = 'GET', cookie, body, status = 200 } = {}) {
  const headers = { origin }
  if (cookie) headers.cookie = cookie
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(5000),
  })
  const data = await response.json().catch(() => null)
  if (response.status !== status || !data) {
    const code = typeof data?.error?.code === 'string' ? ` ${data.error.code}` : ''
    throw new Error(`${method} ${path.split('?')[0]} 返回 ${response.status}${code}`)
  }
  return { response, data }
}

async function localSession(origin) {
  const { data } = await request(origin, '/api/auth/me')
  const { WORKBENCH_EVAL_USERNAME: username, WORKBENCH_EVAL_PASSWORD: password } = process.env
  if (data.authenticationRequired && (!username || !password)) {
    throw new Error('请使用 WORKBENCH_EVAL_USERNAME 和 WORKBENCH_EVAL_PASSWORD 指定验收账号')
  }
  const { response } = data.authenticationRequired
    ? await request(origin, '/api/auth/login', { method: 'POST', body: { username, password } })
    : await request(origin, '/api/workbench/session', { method: 'POST' })
  const cookieName = data.authenticationRequired ? 'leader_account_session=' : 'leader_session='
  const cookie = response.headers.getSetCookie().find((item) => item.startsWith(cookieName))?.split(';', 1)[0]
  if (!cookie) throw new Error('工作台没有返回会话 Cookie')
  return cookie
}

async function completedRun(origin, cookie, runId) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const { data } = await request(origin, `/api/runs/${encodeURIComponent(runId)}`, { cookie })
    if (data.status !== 'running') return data
    await delay(150)
  }
  throw new Error('等待业务答复超过 30 秒')
}

function substantialText(value) {
  if (typeof value !== 'string') return false
  const content = value.replace(/^\s*#{1,6}\s+.*$/gmu, '').replace(/[^\p{L}\p{N}]/gu, '')
  return content.length >= 8 && !/^(?:(?:如下|详见(?:下节|下文|附件)|见下节|见下文|略|待补|待确认))+$/u.test(content)
}

async function citationIssue(origin, cookie, citation) {
  const { documentId, version, passageId } = citation
  const key = `${documentId}@${version}#${passageId}`
  if (![documentId, version, passageId].every((part) => typeof part === 'string' && part.trim())) {
    return '引用缺少文档、版本或片段编号'
  }
  const query = new URLSearchParams({ version, passageId })
  try {
    const { data } = await request(origin, `/api/knowledge/${encodeURIComponent(documentId)}/preview?${query}`, { cookie })
    if (data.documentId !== documentId || data.version !== version || data.passageId !== passageId) {
      return `原文预览的文档、版本或片段与引用不符 ${key}`
    }
    if (!substantialText(data.text)) return `引用原文缺少实质正文 ${key}`
  } catch (error) {
    return `引用无法预览 ${key} · ${error.message}`
  }
  return null
}

function equivalentSource(expected, actual) {
  if (expected === actual) return true
  const teamId = /^(?:linked-team\.|team-)(.+)$/u
  const expectedSlug = teamId.exec(expected)?.[1]
  return Boolean(expectedSlug && expectedSlug === teamId.exec(actual)?.[1])
}

async function evaluateTurn(origin, cookie, conversationId, turn, modelId) {
  const { data: submission } = await request(origin, `/api/conversations/${conversationId}/messages`, {
    method: 'POST', cookie, status: 202,
    body: { requestId: randomUUID(), question: turn.question, modelId },
  })
  const run = await completedRun(origin, cookie, submission.runId)
  if (run.status !== 'completed' || !run.answer) {
    return { status: run.status, failures: [`运行未完成 ${run.error?.code ?? ''}`.trim()], citations: [] }
  }

  const { kind, title, steps, conclusion, deliverable, notices, followUp, citations = [] } = run.answer
  const text = [conclusion ?? title, deliverable?.text ?? steps.join('\n'), followUp].filter(Boolean).join('\n')
  const noticeText = notices?.join('\n') ?? (deliverable || conclusion ? '' : text)
  const failures = []
  if (kind !== turn.kind) failures.push(`期望 ${turn.kind}，实际 ${kind}`)
  for (const pattern of turn.required) {
    if (!pattern.test(text)) failures.push(`缺少要点 ${pattern.source}`)
  }
  for (const pattern of turn.forbidden) {
    if (pattern.test(text)) failures.push(`出现禁止内容 ${pattern.source}`)
  }
  if (turn.followUp === null && followUp?.trim()) failures.push(`不应追问，实际「${followUp}」`)
  if (turn.followUp instanceof RegExp && !turn.followUp.test(followUp ?? '')) {
    failures.push(`追问未满足 ${turn.followUp.source}，实际「${followUp ?? '无'}」`)
  }
  const sourceMatches = ({ documentId, section }) => (!turn.sources.length || turn.sources.some((source) => equivalentSource(source, documentId)))
    && (!turn.sourceSection || turn.sourceSection.test(section ?? ''))
  if ((turn.sources.length || turn.sourceSection) && !citations.some(sourceMatches)) {
    const expected = [turn.sources.join('、'), turn.sourceSection?.source].filter(Boolean).join(' · ')
    failures.push(`未引用预期资料 ${expected}`)
  }
  if (!citations.length && kind === 'answered') failures.push('业务答复缺少引用')
  if (citations.some(({ status, visibility }) => status === 'sample' && visibility !== 'personal')
    && !/样例|演示资料/u.test(noticeText)) {
    failures.push('引用了团队样例，但答复缺少样例说明')
  }
  const previews = await Promise.all(citations.map((citation) => citationIssue(origin, cookie, citation)))
  failures.push(...previews.filter(Boolean))
  return { status: kind, text: [text, ...(notices ?? [])].filter(Boolean).join('\n'), failures, citations }
}

async function evaluateCase(origin, cookie, testCase, modelId) {
  const conversationId = randomUUID()
  const results = []
  try {
    await request(origin, '/api/conversations', { method: 'POST', cookie, body: { id: conversationId, temporary: true } })
  } catch (error) {
    return testCase.turns.map(() => ({ status: 'error', failures: [error.message], citations: [] }))
  }
  for (const turn of testCase.turns) {
    try {
      results.push(await evaluateTurn(origin, cookie, conversationId, turn, modelId))
    } catch (error) {
      results.push({ status: 'error', failures: [error.message], citations: [] })
    }
  }
  return results
}

function printCase(testCase, results, verbose) {
  const passed = results.filter(({ failures }) => !failures.length).length
  console.log(`${passed === results.length ? 'PASS' : 'FAIL'} ${testCase.id} ${testCase.title}（${passed}/${results.length} 轮）`)
  for (const [index, result] of results.entries()) {
    if (!verbose && !result.failures.length) continue
    const sources = result.citations.map(({ documentId, version, passageId }) => `${documentId}@${version}#${passageId}`)
    console.log(`  第 ${index + 1} 轮 ${result.status} · ${sources.join('、') || '无引用'}`)
    for (const failure of result.failures) console.log(`    ${failure}`)
    if (verbose && result.text) {
      for (const line of result.text.split('\n')) console.log(`    ${line}`)
    }
  }
  return passed
}

async function main() {
  const { values } = parseArgs({ options: {
    base: { type: 'string', default: 'http://127.0.0.1:5173' }, cases: { type: 'string' },
    model: { type: 'string', default: 'local-rules' },
    alternate: { type: 'boolean' }, verbose: { type: 'boolean' },
  } })
  const origin = workbenchOrigin(values.base)
  const cases = await loadCases(values.cases ?? defaultCases, values.cases ? undefined : 10, values.alternate)
  const cookie = await localSession(origin)
  let passedCases = 0
  let passedTurns = 0
  const totalTurns = cases.reduce((total, { turns }) => total + turns.length, 0)

  try {
    for (let start = 0; start < cases.length; start += caseBatchSize) {
      const batch = cases.slice(start, start + caseBatchSize)
      const results = await Promise.all(batch.map((testCase) => evaluateCase(origin, cookie, testCase, values.model)))
      for (const [index, testCase] of batch.entries()) {
        const passed = printCase(testCase, results[index], values.verbose)
        passedTurns += passed
        if (passed === testCase.turns.length) passedCases++
      }
    }
  } finally {
    if (cookie.startsWith('leader_account_session=')) {
      await request(origin, '/api/auth/logout', { method: 'POST', cookie })
    }
  }
  console.log(`\n通过 ${passedCases}/${cases.length} 题，${passedTurns}/${totalTurns} 轮`)
  if (passedCases !== cases.length) process.exitCode = 1
}

main().catch((error) => {
  console.error(`业务验收运行失败 · ${error.message}`)
  process.exitCode = 1
})
