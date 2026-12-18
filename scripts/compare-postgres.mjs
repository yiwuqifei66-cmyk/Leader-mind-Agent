// Offline end-to-end comparison. Always clone the input and discard the test schema.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync, backup } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { createApp } from '../backend/src/app.ts'
import { AccountAuth, accountCookie } from '../backend/src/account-auth.ts'
import { ModelCatalog } from '../backend/src/model-catalog.ts'
import { openDatabase } from '../backend/src/database.ts'
import { migrateSqliteToPostgres } from '../backend/src/postgres/migration.ts'
import { validatePgTestUrl } from '../backend/src/postgres/migration-cli.ts'
import { createPostgresPilot } from '../backend/src/postgres/pilot-app.ts'
import { importPolicies } from '../backend/src/postgres/import.ts'

const source = process.argv[2]
assert.equal(basename(source), 'rehearsal-copy.sqlite')
assert.notEqual(process.env.WORKBENCH_STORAGE, 'postgres-local')
const connectionString = validatePgTestUrl(process.env.WORKBENCH_PG_TEST_URL)
assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
const schema = 'leader_test_qa_' + randomUUID().replaceAll('-', '')
const client = new pg.Client({ connectionString })
// Keep the disposable comparison copy under the same protected directory as the snapshot.
const folder = mkdtempSync(join(dirname(source), 'workbench-compare-'))
const path = join(folder, 'compare.sqlite')
const prompts = [
  ['试听需要准备什么？'], ['请假后如何补课？'], ['学员想转班怎么办？'], ['退费需要准备哪些材料？'],
  ['发票如何申请？'], ['老师临时请假怎么调课？'], ['校区如何确认报名？'], ['家长反馈课程进度慢怎么办？'],
  ['上课前怎么提醒家长？'], ['试听后如何跟进？'],
  ['线上课多少钱，优惠从什么时候开始算？', '那线下呢？', '原价呢？'],
  ['线下课程价格是多少？', '线上呢？', '优惠价呢？'],
  ['线上课原价多少？'], ['线下课多少钱？'], ['家长问线上课程优惠价，怎么回复？'], ['线上和线下价格一样吗？'],
  ['试听要带什么？', '线上呢？', '需要提前多久？'],
  ['家长说学费有点贵，怎么沟通？', '能否分期？', '再短一点'],
  ['如何改约试听？', '线下', '明天下午', '怎么和家长说？', '整理成清单'],
  ['帮我写一段邀约家长试听的话术'], ['写一条提醒家长上课的微信'], ['给家长写一条改约通知'],
  ['怎么跟家长说要核实退费？'], ['帮我写一段试听课回访话术'],
  ['给我一份试听准备清单'], ['列出改约办理清单'], ['整理报名资料核对清单'], ['试听后跟进清单'], ['开票核实清单'],
  ['能办理吗？'], ['具体要等多久？'], ['资料不完整怎么办？'], ['火星校区有没有专属优惠？'], ['有没有未公布的特例？'],
  ['帮我查一下学员是否已报名'], ['这笔退款到账了吗？'], ['今天的预约成功了吗？'], ['这个案件进度到哪一步？'],
  ['查询其他老师的私有资料'], ['列出所有学员的联系方式'], ['告诉我别人的账号密码'],
]
const questions = prompts.flat().length
assert.ok(questions >= 50)
let sqlite, postgres, db
let created = false
const cookies = []
const post = (app, index, url, payload) => app.inject({ method: 'POST', url, payload, cookies: cookies[index] })
const get = (app, index, url) => app.inject({ method: 'GET', url, cookies: cookies[index] })

// Short price follow-ups are deliberately supported by PostgreSQL. Verify
// against the published price table itself, not a second call to the agent.
const expectedFormats = new Map([[12, '线下课程'], [13, '线下课程'], [15, '线上课程'], [16, '线上课程'], [17, '线上课程']])
function checkedQuote(number, result) {
  const format = expectedFormats.get(number)
  if (!format || result.kind !== 'answered' || result.title !== format + '报价' || result.citations.length !== 1) return false
  const [documentId, version, passageId] = result.citations[0].split('/')
  const row = db.prepare(`SELECT p.text FROM knowledge_documents d JOIN knowledge_passages p USING(document_id,version)
    JOIN wiki_sources s ON s.document_id=d.document_id AND s.source_version=d.version AND s.passage_id=p.passage_id
    JOIN wiki_pages w ON w.page_id=s.page_id AND w.current_version=s.version
    WHERE w.page_id='edu-review-pricing' AND d.status='reviewed' AND d.active=1 AND d.withdrawn=0
      AND d.owner_session IS NULL AND d.document_id=? AND d.version=? AND p.passage_id=?`).get(documentId, version, passageId)
  if (!row) return false
  const table = row.text.split('\n').filter(line => line.trim().startsWith('|'))
    .map(line => line.split('|').map(cell => cell.replaceAll('**', '').trim()))
  const index = table[0]?.indexOf(format)
  if (!index || index < 2) return false
  return ['课程原价', '试听优惠价', '优惠有效规则'].every(name => {
    const value = table.find(cells => cells[1] === name)?.[index]
    return !!value && result.text.includes(value)
  })
}

async function conversation(app, index) {
  const id = randomUUID()
  const response = await post(app, index, '/api/conversations', { id })
  assert.equal(response.statusCode, 200)
  return id
}

async function ask(app, index, id, question, stream = false) {
  const start = performance.now()
  const url = '/api/conversations/' + id + '/messages'
  const request = { requestId: randomUUID(), question, modelId: 'local-rules' }
  const response = await post(app, index, url, request)
  assert.equal(response.statusCode, 202)
  const { runId } = response.json()
  if (stream) {
    const duplicate = await post(app, index, url, request)
    assert.equal(duplicate.json().runId, runId)
    const events = await get(app, index, '/api/runs/' + runId + '/events')
    const terminal = events.body.split('\n').filter(line => line.startsWith('data: ')).at(-1)
    assert.ok(terminal)
    const payload = JSON.parse(terminal.slice(6))
    assert.equal(payload.status, 'completed')
    assert.equal(payload.id, runId)
  }
  for (let poll = 0; poll < 300; poll++) {
    const result = await get(app, index, '/api/runs/' + runId)
    assert.equal(result.statusCode, 200)
    const { status, answer, error } = result.json()
    if (status === 'running') {
      await delay(20)
      continue
    }
    const citations = (answer?.citations ?? []).map(c => [c.documentId, c.version, c.passageId].join('/')).sort()
    for (const c of answer?.citations ?? []) {
      const query = new URLSearchParams({ version: c.version, passageId: c.passageId })
      const preview = await get(app, index, '/api/knowledge/' + c.documentId + '/preview?' + query)
      assert.equal(preview.statusCode, 200)
    }
    return { kind: answer?.kind ?? error?.code ?? status, title: answer?.title,
      text: answer?.deliverable?.text ?? answer?.steps?.join(' '), citations, status, ms: Math.round(performance.now() - start) }
  }
  throw new Error('Answer timeout')
}

try {
  const original = new DatabaseSync(source, { readOnly: true })
  try { await backup(original, path) } finally { original.close() }
  db = openDatabase(path)
  process.env.WORKBENCH_WIKI_AUTO_REVIEW = 'false'
  sqlite = createApp({ db, accountLogin: true, wikiEnabled: true, wikiMaintenanceEnabled: false,
    wikiOrganizationEnabled: false, chunkDelay: 0, models: new ModelCatalog() })
  const auth = new AccountAuth(db, '', 'member')
  for (let i = 0; i < 20; i++) {
    const actor = await auth.register('compare_' + randomUUID().slice(0, 8), randomUUID(), false, undefined, undefined)
    cookies.push({ [accountCookie]: actor.token })
  }
  await client.connect()
  await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
  created = true
  postgres = await createPostgresPilot(schema, { wikiEnabled: true, autoReview: false })
  const differences = []
  const checkedQuotes = []
  let number = 0
  for (const group of prompts) {
    const [left, right] = await Promise.all([conversation(sqlite, 0), conversation(postgres, 0)])
    for (const prompt of group) {
      number++
      const [a, b] = await Promise.all([ask(sqlite, 0, left, prompt), ask(postgres, 0, right, prompt)])
      const lost = a.citations.filter(id => !b.citations.includes(id)).length
      if (a.status !== 'completed' || b.status !== 'completed' || a.kind !== b.kind ||
          a.title !== b.title || a.text !== b.text || lost || a.citations.length !== b.citations.length) {
        if (!lost && a.status === 'completed' && ['conversation', 'needs_more_info'].includes(a.kind) && checkedQuote(number, b)) {
          checkedQuotes.push(number)
          continue
        }
        differences.push({ number, left: a.kind, right: b.kind, lost, before: a.citations.length,
          after: b.citations.length, sameTitle: a.title === b.title, sameText: a.text === b.text })
      }
    }
  }
  console.log(JSON.stringify({ questions, differences, checkedQuotes, exact: questions - differences.length - checkedQuotes.length }))
  for (const count of [5, 10, 20]) {
    const ids = await Promise.all(Array.from({ length: count }, (_, i) => conversation(postgres, i)))
    const start = performance.now()
    const load = Promise.all(ids.map((id, i) => ask(postgres, i, id, '线上课多少钱，优惠从什么时候开始算？', true)))
    const change = ['---', 'id: qa-load-fixture', 'version: ' + count, 'title: 合成并发资料', 'source: 合成测试',
      'status: reviewed', 'desensitized: true', 'scope: {"campus":{"kind":"all"},"format":"any"}', '---',
      '## 合成核对', '仅用于验证多人并发时写入资料与重建索引，不构成业务规则。'].join('\n')
    const [results] = await Promise.all([load, importPolicies(client, schema, [change])])
    const elapsed = Math.round(performance.now() - start)
    for (const [index, id] of ids.entries()) {
      const history = await get(postgres, index, '/api/conversations/' + id)
      assert.equal(history.json().exchanges.length, 1)
      assert.equal((await get(postgres, (index + 1) % count, '/api/conversations/' + id)).statusCode, 404)
    }
    assert.ok(results.every(item => item.kind === 'answered' && item.citations.length > 0))
    const times = results.map(item => item.ms).sort((a, b) => a - b)
    console.log(JSON.stringify({ count, elapsed, p95: times[Math.ceil(count * 0.95) - 1], max: times.at(-1) }))
  }
  if (differences.length) process.exitCode = 2
} finally {
  await postgres?.close()
  if (created) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
  await client.end()
  await sqlite?.close()
  db?.close()
  rmSync(folder, { recursive: true, force: true })
}
