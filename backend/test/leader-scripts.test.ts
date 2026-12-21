import { fixtureModel } from './structured-fixture.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'

const scripts = '/api/knowledge/scripts'
const drafts = `${scripts}/drafts`
const documents = '/api/knowledge/documents'
const search = (query: string) => `/api/knowledge/search?${new URLSearchParams({ q: query })}`
const sample = '请先确认秋季交接窗口与下一次沟通时间，再把确认结果发给同事。'
type App = ReturnType<typeof createApp>

async function signup(app: App, username: string) {
  const response = await app.inject({ method: 'POST', url: '/api/auth/register',
    payload: { username, password: 'Desk-Leader-Script-Password' } })
  assert.equal(response.statusCode, 201)
  const cookie = [response.headers['set-cookie']].flat().find((line) => line?.startsWith(`${accountCookie}=`))?.split(';')[0]
  assert.ok(cookie)
  return { headers: { cookie }, user: response.json().user }
}

test('drafts stay private and unindexed until confirmation, and team writes require the leader role', async (t) => {
  const db = openDatabase(':memory:')
  const app = createApp({ db, model: fixtureModel(), accountLogin: true, chunkDelay: 0 })
  t.after(async () => { await app.close(); db.close() })
  const member = await signup(app, 'script.member')
  const leader = await signup(app, 'script.leader')
  assert.ok(new AccountAuth(db, '').setRole('script.leader', 'leader'))
  assert.equal((await app.inject({ url: drafts })).statusCode, 401)

  const conversationId = randomUUID()
  assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers: leader.headers,
    payload: { id: conversationId } })).statusCode, 200)
  const sourceMessage = await app.inject({ method: 'POST', url: `/api/conversations/${conversationId}/messages`,
    headers: leader.headers, payload: { requestId: randomUUID(), question: '如何组织交接？' } })
  assert.equal(sourceMessage.statusCode, 202)
  const { messageId } = sourceMessage.json()
  assert.equal((await app.inject({ method: 'POST', url: `${scripts}/extract`, headers: member.headers,
    payload: { rawText: sample, messageId } })).statusCode, 404)

  const extracted = await app.inject({ method: 'POST', url: `${scripts}/extract`, headers: member.headers,
    payload: { rawText: '山茶沟通模板可先说明跟进时间，再确认对方收到通知。', scenarioHint: '个人跟进' } })
  assert.equal(extracted.statusCode, 201)
  const personal = extracted.json()
  assert.equal(personal.status, 'draft')
  assert.equal(personal.scenario, '个人跟进')
  assert.equal(db.prepare('SELECT count(*) AS count FROM knowledge_search').get()?.count, 0)
  assert.deepEqual((await app.inject({ url: search('山茶'), headers: member.headers })).json().matches, [])
  assert.deepEqual((await app.inject({ url: drafts, headers: leader.headers })).json().drafts, [])
  assert.deepEqual((await app.inject({ url: drafts, headers: member.headers })).json().drafts.map(({ id }: { id: string }) => id), [personal.id])
  assert.equal((await app.inject({ method: 'PATCH', url: `${drafts}/${personal.id}`, headers: leader.headers,
    payload: { title: '他人修改' } })).statusCode, 404)
  assert.equal((await app.inject({ method: 'DELETE', url: `${drafts}/${personal.id}`, headers: leader.headers })).statusCode, 404)
  const edit = await app.inject({ method: 'PATCH', url: `${drafts}/${personal.id}`, headers: member.headers,
    payload: { title: '山茶沟通模板', boundaries: '适用于已有确定的沟通时间。' } })
  assert.equal(edit.statusCode, 200)
  assert.equal(edit.json().title, '山茶沟通模板')
  const personalPublish = `${drafts}/${personal.id}/publish`
  const denied = await app.inject({ method: 'POST', url: personalPublish, headers: member.headers,
    payload: { visibility: 'team', role: 'leader' } })
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.json().error.code, 'LEADER_ROLE_REQUIRED')
  const publishedPersonal = await app.inject({ method: 'POST', url: personalPublish, headers: member.headers,
    payload: { visibility: 'personal' } })
  assert.equal(publishedPersonal.statusCode, 200)
  const personalDocument = publishedPersonal.json().publishedDocumentId
  assert.equal(publishedPersonal.json().status, 'published')
  assert.equal((await app.inject({ url: `${documents}/${personalDocument}`, headers: member.headers })).json().category, 'leader_script')
  assert.equal((await app.inject({ url: `${documents}/${personalDocument}`, headers: leader.headers })).statusCode, 404)
  assert.ok((await app.inject({ url: search('山茶'), headers: member.headers })).json().matches.length)
  assert.deepEqual((await app.inject({ url: search('山茶'), headers: leader.headers })).json().matches, [])

  const teamDraft = await app.inject({ method: 'POST', url: `${scripts}/extract`, headers: leader.headers,
    payload: { rawText: sample, scenarioHint: '秋季交接沟通', messageId } })
  assert.equal(teamDraft.statusCode, 201)
  assert.equal(teamDraft.json().sourceConversationId, conversationId)
  assert.equal(teamDraft.json().sourceMessageId, messageId)
  const teamDraftId = teamDraft.json().id
  const publishTeam = () => app.inject({ method: 'POST', url: `${drafts}/${teamDraftId}/publish`, headers: leader.headers,
    payload: { visibility: 'team' } })
  db.exec(`CREATE TRIGGER publication_failure BEFORE UPDATE OF status ON leader_script_drafts
    WHEN NEW.status = 'published' BEGIN SELECT RAISE(ABORT, 'test publication failure'); END;`)
  assert.equal((await publishTeam()).statusCode, 500)
  assert.equal(db.prepare("SELECT status FROM leader_script_drafts WHERE id = ?").get(teamDraftId)?.status, 'draft')
  assert.equal(db.prepare('SELECT 1 FROM knowledge_documents WHERE document_id = ?').get(`leader-script-${teamDraftId}`), undefined)
  assert.deepEqual((await app.inject({ url: search('秋季交接'), headers: member.headers })).json().matches, [])
  db.exec('DROP TRIGGER publication_failure')
  const teamPublication = await publishTeam()
  assert.equal(teamPublication.statusCode, 200)
  const { publishedDocumentId } = teamPublication.json()
  assert.equal((await publishTeam()).json().publishedDocumentId, publishedDocumentId)
  assert.deepEqual((await app.inject({ url: drafts, headers: leader.headers })).json().drafts, [])
  const row = db.prepare(`SELECT category, created_by, source_conversation_id, source_message_id
    FROM knowledge_documents WHERE document_id = ?`).get(publishedDocumentId)
  assert.equal(row?.category, 'leader_script')
  assert.equal(row?.created_by, leader.user.id)
  assert.equal(row?.source_conversation_id, conversationId)
  assert.equal(row?.source_message_id, messageId)
  const detail = await app.inject({ url: `${documents}/${publishedDocumentId}`, headers: member.headers })
  assert.equal(detail.statusCode, 200)
  assert.equal(detail.json().visibility, 'team')
  assert.equal(detail.json().category, 'leader_script')
  assert.match(detail.json().markdown, /^# 秋季交接沟通\n\n## 适用场景与范围[\s\S]+## 核心话术[\s\S]+## 使用边界与例外[\s\S]+## 来源说明/u)
  assert.ok(detail.json().passages.some(({ text, category }: { text: string; category: string }) => text === sample && category === 'leader_script'))
  assert.ok((await app.inject({ url: documents, headers: member.headers })).json().documents
    .some(({ id, category }: { id: string; category: string }) => id === publishedDocumentId && category === 'leader_script'))

  const memberConversationId = randomUUID()
  assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers: member.headers,
    payload: { id: memberConversationId } })).statusCode, 200)
  const message = await app.inject({ method: 'POST', url: `/api/conversations/${memberConversationId}/messages`,
    headers: member.headers, payload: { requestId: randomUUID(), question: '秋季交接时怎么和同事沟通？' } })
  assert.equal(message.statusCode, 202)
  const runUrl = `/api/runs/${message.json().runId}`
  let completed: { status: string; answer?: { citations: { documentId: string; version: string; passageId: string; category: string }[] } }
  await t.waitFor(async () => {
    completed = (await app.inject({ url: runUrl, headers: member.headers })).json()
    assert.notEqual(completed.status, 'running')
  })
  assert.equal(completed!.status, 'completed')
  const citation = completed!.answer?.citations.find(({ documentId }) => documentId === publishedDocumentId)
  assert.equal(citation?.category, 'leader_script')
  const previewUrl = `/api/knowledge/${publishedDocumentId}/preview?version=${citation.version}&passageId=${citation.passageId}`
  assert.equal((await app.inject({ url: previewUrl, headers: member.headers })).json().category, 'leader_script')

  new KnowledgeStore(db).importMarkdown(`---\nid: seasonal-policy\ntitle: 秋季交接制度\nversion: 1\nsource: 测试\nstatus: reviewed\n---\n## 秋季交接\n\n交接前应先核对当期工作安排。\n`)
  const matches = (await app.inject({ url: search('秋季交接'), headers: member.headers })).json().matches
  assert.equal(matches[0].category, 'policy')
  assert.ok(matches.some(({ documentId, category }: { documentId: string; category: string }) =>
    documentId === publishedDocumentId && category === 'leader_script'))
  const withdraw = `${scripts}/team/${publishedDocumentId}`
  const forbidden = await app.inject({ method: 'DELETE', url: withdraw, headers: member.headers })
  assert.equal(forbidden.statusCode, 403)
  assert.equal(forbidden.json().error.code, 'LEADER_ROLE_REQUIRED')
  assert.equal((await app.inject({ method: 'DELETE', url: `${scripts}/team/seasonal-policy`, headers: leader.headers })).statusCode, 404)
  assert.equal((await app.inject({ method: 'DELETE', url: withdraw, headers: leader.headers })).statusCode, 200)
  const remaining = (await app.inject({ url: search('秋季交接'), headers: member.headers })).json().matches
  assert.ok(remaining.length)
  assert.ok(remaining.every(({ category }: { category: string }) => category === 'policy'))
  assert.equal((await app.inject({ url: `${documents}/${publishedDocumentId}`, headers: member.headers })).statusCode, 404)
  assert.equal((await app.inject({ url: previewUrl, headers: member.headers })).statusCode, 404)
  assert.deepEqual((await app.inject({ url: runUrl, headers: member.headers })).json().answer.citations, [])
})

test('structured model extraction is validated and model failures leave usable local drafts', async (t) => {
  const db = openDatabase(':memory:')
  let calls = 0
  const app = createApp({ db, accountLogin: true, model: {
    async generate(request) {
      assert.equal(JSON.parse(request.input).rawText, sample)
      assert.equal(request.schema.type, 'object')
      calls++
      if (calls === 2) throw new Error('Test provider outage')
      if (calls === 3) return { title: '缺少核心字段' }
      return { title: '交接沟通', scenario: '杭州校区线上沟通', campusNames: ['杭州'], format: 'online',
        scriptBody: sample, boundaries: '没有排定时间时，先收集对方方便的时段。' }
    },
  } })
  t.after(async () => { await app.close(); db.close() })
  const { headers } = await signup(app, 'draft.model')
  const extract = () => app.inject({ method: 'POST', url: `${scripts}/extract`, headers, payload: { rawText: sample } })
  const model = await extract()
  assert.equal(model.statusCode, 201)
  assert.equal(model.json().title, '交接沟通')
  assert.deepEqual(model.json().scope, { campus: { kind: 'specific', names: ['杭州'] }, format: 'online' })
  const fallback = await extract()
  assert.equal(fallback.statusCode, 201)
  assert.equal(fallback.json().scriptBody, sample)
  assert.equal(fallback.json().scope.format, 'unknown')
  const invalid = await extract()
  assert.equal(invalid.statusCode, 201)
  assert.equal(invalid.json().scriptBody, sample)
  assert.equal(invalid.json().scope.format, 'unknown')
  assert.equal(calls, 3)
  assert.equal((await app.inject({ method: 'DELETE', url: `${drafts}/${fallback.json().id}`, headers })).statusCode, 200)
  assert.equal((await app.inject({ method: 'POST', url: `${drafts}/${fallback.json().id}/publish`, headers,
    payload: { visibility: 'personal' } })).statusCode, 404)
  assert.equal((await app.inject({ method: 'DELETE', url: `${drafts}/${invalid.json().id}`, headers })).statusCode, 200)
  assert.deepEqual((await app.inject({ url: drafts, headers })).json().drafts.map(({ id }: { id: string }) => id), [model.json().id])
})
