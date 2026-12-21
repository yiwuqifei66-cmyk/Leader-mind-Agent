import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { isFileRequest } from '../src/agent/file-request.js'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { createApp, type AppOptions } from '../src/app.js'
import { validateResult, type AgentResult, type Run, type Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { knowledgeFileLimit, KnowledgeFileStore } from '../src/knowledge-files.js'
import { KnowledgeStore, type KnowledgePassage } from '../src/knowledge.js'
import { TeamKnowledge } from '../src/team-knowledge.js'

type App = ReturnType<typeof createApp>
const documents = '/api/knowledge/documents'
const download = (id: string) => `/api/knowledge/${id}/download`
const pdf = Buffer.from('%PDF-1.7\n%\xCA\xFE\x00\n%%EOF\n', 'latin1')
const zip = Buffer.of(0x50, 0x4b, 0x03, 0x04, 0x00)

function markdown(id: string, title: string, version = 1, status = 'sample') {
  return `---\nid: ${id}\ntitle: ${title}\nversion: ${version}\nsource: 合成测试资料\nstatus: ${status}\n---\n\n# 正文\n\n协议条款包含适用范围与需要双方确认的办理步骤，版本为 ${version}。`
}

function setup(t: TestContext, options: AppOptions = {}) {
  const db = openDatabase(':memory:')
  const knowledge = new KnowledgeStore(db)
  const app = createApp({ ...options, db, accountLogin: true, chunkDelay: 0 })
  t.after(async () => { await app.close(); db.close() })
  return { app, db, knowledge, files: new KnowledgeFileStore(db) }
}

async function register(app: App, username: string) {
  const result = await app.inject({ method: 'POST', url: '/api/auth/register',
    payload: { username, password: 'Knowledge-Files-Synthetic-Password' } })
  assert.equal(result.statusCode, 201, result.body)
  const cookie = [result.headers['set-cookie']].flat()
    .find((entry) => entry?.startsWith(`${accountCookie}=`))?.split(';')[0]
  assert.ok(cookie)
  return { cookie, 'x-workbench-account': result.json().user.id as string }
}

async function conversation(app: App, headers: Awaited<ReturnType<typeof register>>) {
  const id = randomUUID()
  assert.equal((await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id } })).statusCode, 200)
  return async (question: string) => {
    const sent = await app.inject({ method: 'POST', url: `/api/conversations/${id}/messages`, headers,
      payload: { requestId: randomUUID(), question } })
    assert.equal(sent.statusCode, 202, sent.body)
    const { runId } = sent.json<Submission>()
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const run = (await app.inject({ url: `/api/runs/${runId}`, headers })).json<Run>()
      if (run.status !== 'running') {
        assert.equal(run.status, 'completed', JSON.stringify(run.error))
        assert.ok(run.answer)
        return run.answer
      }
      await delay(10)
    }
    assert.fail('File request did not reach a terminal state')
  }
}

test('named file requests return byte-identical originals with verified citations and sample notices', async (t) => {
  let modelCalls = 0
  const { app, knowledge, files } = setup(t, { model: { async generate() { modelCalls++; throw new Error('Unexpected model call') } } })
  knowledge.importMarkdown(markdown('example-agreement', '星桥试听协议'))
  const meta = files.put('example-agreement', null, '星桥试听协议原件.pdf', pdf)
  const headers = await register(app, 'file.reader')
  const ask = await conversation(app, headers)
  const answer = await ask('把《星桥试听协议》文件发我')
  assert.equal(answer.kind, 'answered')
  assert.deepEqual(answer.files, [{
    documentId: 'example-agreement', fileName: meta.fileName, mediaType: 'application/pdf', size: pdf.length,
    source: 'attachment', title: '星桥试听协议', status: 'sample', visibility: 'team', downloadUrl: download('example-agreement'),
  }])
  assert.match(answer.notices?.join('') ?? '', /待核\/演示/u)
  assert.doesNotMatch(answer.deliverable?.text ?? '', /待核|演示/u)
  assert.equal(answer.citations[0]?.documentId, 'example-agreement')
  assert.equal(answer.citations[0]?.downloadable, true)
  assert.equal(answer.citations[0]?.fileName, meta.fileName)
  assert.deepEqual((await ask('导出给我')).files, answer.files)
  assert.deepEqual((await ask('发我《星桥试听协议原件.pdf》')).files, answer.files)
  assert.equal(modelCalls, 0)
  const response = await app.inject({ url: answer.files![0].downloadUrl, headers })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.rawPayload, pdf)
  assert.equal(response.headers['content-type'], 'application/pdf')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  assert.match(String(response.headers['content-disposition']), /attachment; filename="[^"]+"; filename\*=UTF-8''/u)
  assert.ok(String(response.headers['content-disposition']).endsWith(encodeURIComponent(meta.fileName)))

  const detail = await app.inject({ url: `${documents}/example-agreement`, headers })
  assert.deepEqual(detail.json().attachedFile, meta)
  const list = (await app.inject({ url: documents, headers })).json().documents
  assert.equal(list[0].downloadable, true)
  assert.deepEqual(list[0].attachedFile, meta)
})

test('downloads current Markdown even while an original is associated, and never returns a nearby file for a missing title', async (t) => {
  const { app, knowledge, files } = setup(t)
  knowledge.importMarkdown(markdown('refund-sample', '退费参考协议'))
  const current = markdown('refund-sample', '退费参考协议', 2)
  knowledge.importMarkdown(current)
  knowledge.importMarkdown(markdown('refund-explainer', '退费正式协议说明', 1, 'reviewed'))
  const headers = await register(app, 'file.markdown')
  const ask = await conversation(app, headers)
  const answer = await ask('请给我一份退费参考协议')
  assert.equal(answer.files?.[0]?.source, 'markdown')
  assert.equal(answer.files?.[0]?.size, Buffer.byteLength(current))
  const response = await app.inject({ url: download('refund-sample'), headers })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['content-type'], 'text/markdown; charset=utf-8')
  assert.equal(response.body, current)
  files.put('refund-sample', null, '退费参考协议.pdf', pdf)
  assert.equal((await app.inject({ url: `${download('refund-sample')}?format=markdown`, headers })).body, current)

  for (const question of ['把《退费正式协议》文件发我', '给我一份退费正式协议']) {
    const missing = await ask(question)
    assert.equal(missing.kind, 'insufficient')
    assert.match(missing.title, /没有找到/u)
    assert.match(missing.steps.join(' '), /知识库页搜索.*不会编造/u)
    assert.equal(missing.files, undefined)
    assert.deepEqual(missing.citations, [])
  }
})

test('file access follows account isolation and Leader permissions, with replacement and removal', async (t) => {
  const { app, db, knowledge, files } = setup(t)
  const shared = markdown('shared', '共享参考资料', 1, 'reviewed')
  knowledge.importMarkdown(shared)
  const [owner, visitor, leader] = await Promise.all([
    register(app, 'file.owner'), register(app, 'file.visitor'), register(app, 'file.leader'),
  ])
  assert.ok(new AccountAuth(db, '').setRole('file.leader', 'leader'))
  const personal = await app.inject({ method: 'POST', url: `${documents}?fileName=private.md`,
    headers: { ...owner, 'content-type': 'application/octet-stream' }, payload: Buffer.from('个人专用资料的合成正文。') })
  assert.equal(personal.statusCode, 201, personal.body)
  const id: string = personal.json().id
  const upload = (target: string, headers: typeof owner, name = '表格.pdf', payload = pdf) => app.inject({
    method: 'POST', url: `${documents}/${target}/file?${new URLSearchParams({ fileName: name })}`,
    headers: { ...headers, 'content-type': 'application/octet-stream' }, payload,
  })
  const remove = (target: string, headers: typeof owner) => app.inject({ method: 'DELETE', url: `${documents}/${target}/file`, headers })
  assert.equal((await upload(id, owner, '私有表格.pdf')).statusCode, 200)
  assert.equal((await app.inject({ url: download(id) })).statusCode, 401)
  const mismatched = { ...owner, 'x-workbench-account': visitor['x-workbench-account'] }
  assert.equal((await app.inject({ url: download(id), headers: mismatched })).statusCode, 401)
  assert.equal((await app.inject({ url: download(id), headers: visitor })).statusCode, 404)
  assert.equal((await upload(id, visitor)).statusCode, 404)
  assert.equal((await remove(id, leader)).statusCode, 404)
  assert.equal((await app.inject({ url: download('missing'), headers: owner })).statusCode, 404)
  assert.equal((await (await conversation(app, visitor))('把《私有表格.pdf》文件发我')).kind, 'insufficient')
  assert.equal((await (await conversation(app, owner))('把《私有表格.pdf》文件发我')).files?.[0]?.visibility, 'personal')
  const denied = await upload('shared', owner)
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.json().error.code, 'FORBIDDEN')
  assert.equal((await remove('shared', owner)).statusCode, 403)
  assert.equal((await upload('shared', leader)).statusCode, 200)
  const replacement = await upload('shared', leader, '表格.xlsx', zip)
  assert.equal(replacement.statusCode, 200, replacement.body)
  assert.equal(replacement.json().attachedFile.fileName, '表格.xlsx')
  assert.deepEqual((await app.inject({ url: download('shared'), headers: visitor })).rawPayload, zip)
  assert.deepEqual((await remove('shared', leader)).json(), { removed: true, documentId: 'shared' })
  assert.equal((await app.inject({ url: download('shared'), headers: visitor })).body, shared)

  assert.equal((await app.inject({ method: 'DELETE', url: `${documents}/${id}`, headers: owner })).statusCode, 200)
  assert.equal((await app.inject({ url: download(id), headers: owner })).statusCode, 404)
  assert.equal(db.prepare('SELECT 1 FROM knowledge_files WHERE document_id = ?').get(id), undefined)
  assert.equal(files.meta(id), undefined)
})

test('rejects unsafe names or contents and keeps the previous original on a rejected upload', async (t) => {
  const { app, db, knowledge, files } = setup(t)
  knowledge.importMarkdown(markdown('validate', '校验协议'))
  const headers = await register(app, 'file.validator')
  assert.ok(new AccountAuth(db, '').setRole('file.validator', 'leader'))
  files.put('validate', null, 'valid.pdf', pdf)
  const upload = (name: string, payload: Buffer) => app.inject({
    method: 'POST', url: `${documents}/validate/file?${new URLSearchParams({ fileName: name })}`,
    headers: { ...headers, 'content-type': 'application/octet-stream' }, payload,
  })
  for (const [name, bytes] of [
    ['bad.exe', pdf], ['bad.html', pdf], ['broken.pdf', zip], ['broken.docx', pdf], ['broken.xlsx', pdf],
    ['../safe.pdf', pdf], ['..\\safe.pdf', pdf], ['safe/ok.pdf', pdf], ['safe\r\n.pdf', pdf],
    ['empty.txt', Buffer.alloc(0)], ['invalid.md', Buffer.of(0xc3, 0x28)],
  ] as const) {
    const response = await upload(name, bytes)
    assert.equal(response.statusCode, 400, name)
    assert.equal(response.json().error.code, 'INVALID_FILE')
  }
  const oversize = await upload('oversize.pdf', Buffer.alloc(knowledgeFileLimit + 1))
  assert.equal(oversize.statusCode, 413, oversize.body)
  assert.equal(oversize.json().error.code, 'FILE_TOO_LARGE')
  assert.deepEqual((await app.inject({ url: download('validate'), headers })).rawPayload, pdf)
})

test('file intent preserves checklist, parent reply, trial rule, real-time verification, and writing routes', async (t) => {
  const { app, knowledge } = setup(t)
  for (const name of ['consultation-review.v1', 'notes.v1', 'training.v1']) {
    knowledge.importMarkdown(readFileSync(new URL(`../fixtures/knowledge/${name}.md`, import.meta.url), 'utf8'))
  }
  knowledge.importMarkdown(markdown('trial-checklist', '预约试听前核对表'))
  const headers = await register(app, 'file.guardrails')
  const checklist = await conversation(app, headers)
  for (const question of ['预约试听前要核对什么？', '给我一份空白核对表，每项单独一行。']) {
    const answer = await checklist(question)
    assert.equal(answer.deliverable?.kind, 'checklist', question)
    assert.equal(answer.files, undefined)
  }

  knowledge.importMarkdown(`---\nid: parent-outcome\nversion: 1\ntitle: 不确定课堂效果 · 报名沟通案例\nsource: 合成测试资料\nstatus: sample\n---\n\n- 顾问示例：您最希望先看到孩子出现什么变化？\n\n- 顾问示例：如果您愿意，我先核实试听安排，请老师在试听时重点观察，结束后反馈。`)
  const parent = await (await conversation(app, headers))('家长说不知道学了以后效果怎么样，我下一句怎么回？给我一句能直接发到微信的。')
  assert.equal(parent.deliverable?.kind, 'parent_message')
  assert.equal(parent.files, undefined)

  for (const [question, expected] of [
    ['线上试听能直接安排吗？孩子只有周日上午有空。', 'needs_more_info'],
    ['这笔试听退款到哪一步了？今天能到账吗？', 'needs_verification'],
    ['帮我写一条朋友圈文案，介绍我们校区的试听活动。', 'conversation'],
  ] as const) {
    const answer = await (await conversation(app, headers))(question)
    assert.equal(answer.kind, expected, question)
    assert.equal(answer.files, undefined)
  }
})

test('downloads only the current public sections of read-only team knowledge', async (t) => {
  const snapshot = openDatabase(':memory:')
  snapshot.exec(`
    CREATE TABLE knowledge_documents (document_id, version, title, status, withdrawn, sample_active, active, published);
    CREATE TABLE knowledge_passages (row_id INTEGER PRIMARY KEY, document_id, version, passage_id);
    CREATE TABLE knowledge_passage_rules (passage_row_id, visibility);
    INSERT INTO knowledge_documents VALUES ('agreement', '1', '快照协议', 'sample', 0, 1, 0, 0);
    INSERT INTO knowledge_passages VALUES (1, 'agreement', '1', 'p1'), (2, 'agreement', '1', 'p2'), (3, 'agreement', '1', 'p3');
    INSERT INTO knowledge_passage_rules VALUES (2, 'private');
  `)
  const teamKnowledge = new TeamKnowledge(snapshot, {
    KnowledgeService: class {
      retrieve() { return { documents: [] } }
      preview() { return { status: 'not_found' as const } }
    },
    KnowledgeStore: class {
      searchSamples() { return [] }
      preview(documentId: string, version: string, passageId: string): KnowledgePassage {
        return { documentId, version, passageId, title: '快照协议', section: '合成资料',
          status: 'sample', source: '合成资料', text: `原文内容片段 ${passageId}。` }
      }
      isCurrent() { return true }
    },
  }, (items) => [...items], () => {})
  const { app } = setup(t, { teamKnowledge })
  const headers = await register(app, 'file.snapshot')
  const response = await app.inject({ url: download('linked-team.agreement'), headers })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.body, '## 合成资料\n\n原文内容片段 p1。\n\n原文内容片段 p3。\n')
  const answer = await (await conversation(app, headers))('把《快照协议》文件发我')
  assert.equal(answer.files?.[0]?.size, response.rawPayload.length)
  assert.equal(answer.files?.[0]?.downloadUrl, download('linked-team.agreement'))
})

test('file intent distinguishes requesting a copy from questions about agreements or downloads', () => {
  for (const prompt of ['需要哪些退款文件？', '退费协议写了什么？', '我要签署退费协议', '给我解释退费协议', '支持下载吗？']) {
    assert.equal(isFileRequest(prompt), false, prompt)
  }
  for (const prompt of ['帮我找续班统计表.xlsx', '下载新人入职手册', '有《退费协议》吗？', '请把《示例协议》发我']) {
    assert.equal(isFileRequest(prompt), true, prompt)
  }
})

test('result validation requires structured file metadata and forbids files on conversation answers', () => {
  const result: AgentResult = { kind: 'answered', title: '资料', steps: ['下载'], referenceIds: ['ref'],
    files: [{ title: '资料', documentId: 'test', fileName: '资料.pdf', mediaType: 'application/pdf', size: 5,
      source: 'attachment', status: 'reviewed', visibility: 'team', downloadUrl: download('test') }] }
  assert.doesNotThrow(() => validateResult(result))
  assert.throws(() => validateResult({ ...result, kind: 'conversation', referenceIds: [] }), /Invalid downloadable files/u)
  assert.throws(() => validateResult({ ...result, files: {} as AgentResult['files'] }), /Invalid downloadable files/u)
  assert.throws(() => validateResult({ ...result, files: [{ ...result.files![0], downloadUrl: '/untrusted' }] }), /Invalid downloadable files/u)
})

test('K03 周一换周二后目录、文件卡和默认下载均停止返回旧原件', async t => {
  const { app, db, knowledge, files } = setup(t)
  const id = 'training-example'
  const headers = await register(app, 'files.leader')
  new AccountAuth(db).setRole('files.leader', 'leader')
  const ask = await conversation(app, headers)
  const upload = (expectedVersion: string, day: string) => app.inject({
    method: 'POST', url: `${documents}/${id}/file?${new URLSearchParams({ expectedVersion, fileName: day + '.txt' })}`,
    headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(day + '办理资料交接。'),
  })
  const get = () => app.inject({ url: download(id), headers })
  const detail = async () => (await app.inject({ url: documents + '/' + id, headers })).json()
  const card = async () => (await ask('把《星桥试听协议》文件发我')).files?.[0]
  knowledge.importMarkdown(markdown(id, '星桥试听协议') + '周一办理。')
  assert.equal((await upload('1', '周一')).statusCode, 200)
  assert.equal((await card())?.fileName, '周一.txt')
  knowledge.importMarkdown(markdown(id, '星桥试听协议', 2) + '周二办理。')
  assert.equal((await upload('1', '周一')).statusCode, 409)
  assert.equal((await detail()).attachedFile, undefined)
  assert.equal((await card())?.source, 'markdown')
  assert.match((await get()).body, /周二办理/)
  assert.equal((await upload('2', '周二')).statusCode, 200)
  assert.equal((await detail()).attachedFile.fileName, '周二.txt')
  assert.equal((await card())?.fileName, '周二.txt')
  assert.equal((await get()).body, '周二办理资料交接。')
  assert.equal(db.prepare('SELECT file_name FROM knowledge_file_history').get()?.file_name, '周一.txt')
  db.exec("UPDATE knowledge_documents SET markdown=markdown||'更新' WHERE active=1")
  assert.equal(files.meta(id), undefined)
  db.exec('UPDATE knowledge_files SET body_digest=NULL,body_version=NULL')
  assert.equal(files.get(id), undefined)
})
