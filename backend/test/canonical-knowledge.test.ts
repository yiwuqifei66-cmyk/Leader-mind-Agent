import { fixtureModel, plan } from './structured-fixture.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { CanonicalKnowledgeStore } from '../src/canonical-knowledge.js'
import type { Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeFileStore } from '../src/knowledge-files.js'
import { KnowledgeStore } from '../src/knowledge.js'

type App = ReturnType<typeof createApp>
const pdf = Buffer.from('%PDF-1.7\n%\xCA\xFE\x00\n%%EOF\n', 'latin1')

function md(id: string, title: string, body: string, status: 'sample' | 'reviewed' = 'sample', version = '1') {
  return `---\nid: ${id}\nversion: ${version}\ntitle: ${title}\nsource: 合成测试资料\nstatus: ${status}\n---\n\n${body}\n`
}

function setup(t: TestContext) {
  const db = openDatabase(':memory:')
  const knowledge = new KnowledgeStore(db)
  const canonical = new CanonicalKnowledgeStore(db)
  const files = new KnowledgeFileStore(db)
  const app = createApp({ db, model: { async generate(request, signal) {
    const input = JSON.parse(request.input)
    if (input.question === '把《正式电子协议.pdf》文件发我' && !input.tasks) return { tasks: [plan('正式电子协议.pdf', 'file')] }
    return fixtureModel().generate(request, signal)
  } }, accountLogin: true, chunkDelay: 0 })
  t.after(async () => { await app.close(); db.close() })
  return { app, db, knowledge, canonical, files }
}

async function register(app: App, username: string) {
  const result = await app.inject({
    method: 'POST', url: '/api/auth/register',
    payload: { username, password: 'Canonical-Synthetic-Password' },
  })
  assert.equal(result.statusCode, 201, result.body)
  const cookie = [result.headers['set-cookie']].flat()
    .find((entry) => entry?.startsWith(`${accountCookie}=`))?.split(';')[0]
  assert.ok(cookie)
  return { cookie, 'x-workbench-account': result.json().user.id as string }
}

async function askQuestion(app: App, headers: Awaited<ReturnType<typeof register>>, question: string) {
  const conversationId = randomUUID()
  assert.equal((await app.inject({
    method: 'POST', url: '/api/conversations', headers, payload: { id: conversationId },
  })).statusCode, 200)
  const sent = await app.inject({
    method: 'POST', url: `/api/conversations/${conversationId}/messages`, headers,
    payload: { requestId: randomUUID(), question },
  })
  assert.equal(sent.statusCode, 202, sent.body)
  const { runId } = sent.json<Submission>()
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const run = (await app.inject({ url: `/api/runs/${runId}`, headers })).json<Run>()
    if (run.status !== 'running') {
      assert.equal(run.status, 'completed', JSON.stringify(run.error))
      assert.ok(run.answer)
      return { runId, answer: run.answer }
    }
    await delay(10)
  }
  assert.fail('Run did not complete in time')
}

test('builds canonical handbooks from fragmented corpus and maps chat citations to human-readable previews and downloads', async (t) => {
  const { app, knowledge, canonical, files } = setup(t)
  knowledge.importMarkdown(md(
    'team-edu-v1-objection-cards',
    '家长异议应答库',
    '## 家长说再看看\n先了解家长最在意的是孩子兴趣、时间安排还是学习效果，不要直接催单。',
    'sample',
  ))
  knowledge.importMarkdown(md(
    'team-edu-workbook-k01',
    '咨询和家长沟通 · K01',
    '## 咨询和家长沟通\n典型提问：家长说再看看，我下一句怎么回？\n建议答复：先识别信任、费用或时间顾虑，再给具体观察反馈。\n原始证据定位：E20-E22 · S02',
    'sample',
  ))
  knowledge.importMarkdown(md(
    'team-edu-v1-funding-refund-transfer',
    '学习机、退款与转课办理',
    '## 退款材料清单\n申请退费前需核对收据截图、协议编号与剩余课时记录。',
    'sample',
  ))
  knowledge.importMarkdown(md(
    'custom-extra-guide',
    '校区安全应急说明',
    '## 应急流程\n遇到停电或极端天气先联系家长确认接送方式。',
    'reviewed',
  ))

  const built = canonical.buildFromCorpus()
  assert.equal(built.canonicalCount, 3)
  assert.equal(built.linkedCount, 4)

  const comm = canonical.detail('handbook-parent-communication')
  assert.ok(comm)
  assert.equal(comm.topic, 'communication')
  assert.equal(comm.status, 'sample')
  assert.equal(comm.linkedCorpusCount, 2)
  // Synthetic QA card body (K01) stays hidden from human-readable handbook body while remaining linked.
  assert.doesNotMatch(comm.markdown, /原始证据定位：E20-E22/u)
  assert.match(comm.markdown, /不要直接催单/u)

  files.put('handbook-finance-refund', null, '退费与转课规范原件.pdf', pdf)

  const member = await register(app, 'canon.member')
  const { answer } = await askQuestion(app, member, '申请退费前要核对哪些退款材料清单？')
  assert.equal(answer.kind, 'answered')
  const citation = answer.citations[0]
  assert.ok(citation)
  assert.equal(citation.canonicalDocumentId, 'handbook-finance-refund')
  assert.equal(citation.canonicalTitle, '收款开票、学习机申请与退费转课规范')
  assert.equal(citation.canonicalTopic, 'finance')
  assert.equal(citation.canonicalDownloadable, true)
  assert.equal(citation.canonicalFileName, '退费与转课规范原件.pdf')

  const previewRes = await app.inject({
    url: `/api/knowledge/${encodeURIComponent(citation.documentId)}/preview?${new URLSearchParams({
      version: String(citation.version), passageId: citation.passageId,
    })}`,
    headers: member,
  })
  assert.equal(previewRes.statusCode, 200, previewRes.body)
  const preview = previewRes.json()
  assert.equal(preview.canonical.id, 'handbook-finance-refund')
  assert.equal(preview.canonical.title, '收款开票、学习机申请与退费转课规范')
  assert.equal(preview.canonical.attachedFile.fileName, '退费与转课规范原件.pdf')
  assert.ok(preview.canonical.sections.length >= 1)

  // Member can download the canonical original and markdown once logged in.
  const dlOriginal = await app.inject({ url: '/api/knowledge/handbook-finance-refund/download', headers: member })
  assert.equal(dlOriginal.statusCode, 200)
  assert.deepEqual(dlOriginal.rawPayload, pdf)
  const dlMarkdown = await app.inject({ url: '/api/knowledge/handbook-finance-refund/download?format=markdown', headers: member })
  assert.equal(dlMarkdown.statusCode, 200)
  assert.match(dlMarkdown.body, /收款开票、学习机申请与退费转课规范/u)
})

test('enforces role boundaries between member personal view and leader canonical management, plus canonical file requests', async (t) => {
  const { app, db, knowledge, canonical } = setup(t)
  knowledge.importMarkdown(md(
    'team-edu-v1-order-agreement',
    '系统录单与电子协议办理',
    '## 电子协议签署\n录单完成后须核对学员姓名、课程版本并发送电子协议链接。',
    'sample',
  ))
  canonical.buildFromCorpus()

  const [member, leader] = await Promise.all([
    register(app, 'view.member'),
    register(app, 'view.leader'),
  ])
  assert.ok(new AccountAuth(db, '').setRole('view.leader', 'leader'))

  // Upload a personal file for member.
  const uploaded = await app.inject({
    method: 'POST',
    url: '/api/knowledge/documents?fileName=my-notes.md',
    headers: { ...member, 'content-type': 'application/octet-stream' },
    payload: Buffer.from('# 个人排课备忘\n周六上午优先安排新生试听复盘。'),
  })
  assert.equal(uploaded.statusCode, 201, uploaded.body)

  // Member personal view hides all team corpus fragments.
  const memberList = await app.inject({ url: '/api/knowledge/documents?view=personal', headers: member })
  assert.equal(memberList.statusCode, 200)
  assert.equal(memberList.json().documents.length, 1)
  assert.equal(memberList.json().documents[0].visibility, 'personal')

  // Member personal search never leaks team corpus documents.
  const personalSearchTeamTerm = await app.inject({
    url: `/api/knowledge/search?${new URLSearchParams({ q: '电子协议', scope: 'personal' })}`,
    headers: member,
  })
  assert.equal(personalSearchTeamTerm.statusCode, 200)
  assert.deepEqual(personalSearchTeamTerm.json().matches, [])

  const personalSearchOwn = await app.inject({
    url: `/api/knowledge/search?${new URLSearchParams({ q: '新生试听复盘', scope: 'personal' })}`,
    headers: member,
  })
  assert.equal(personalSearchOwn.statusCode, 200)
  assert.equal(personalSearchOwn.json().matches.length, 1)

  // Unauthenticated -> 401; Member -> 403 on canonical management & team original uploads.
  assert.equal((await app.inject({ url: '/api/knowledge/canonical' })).statusCode, 401)
  assert.equal((await app.inject({ url: '/api/knowledge/canonical', headers: member })).statusCode, 403)
  assert.equal((await app.inject({ url: '/api/knowledge/canonical/handbook-order-agreements', headers: member })).statusCode, 403)
  assert.equal((await app.inject({
    method: 'PATCH', url: '/api/knowledge/canonical/handbook-order-agreements', headers: member,
    payload: { topic: 'finance' },
  })).statusCode, 403)
  assert.equal((await app.inject({
    url: `/api/knowledge/search?${new URLSearchParams({ q: '电子协议', scope: 'canonical' })}`,
    headers: member,
  })).statusCode, 403)
  assert.equal((await app.inject({
    method: 'POST',
    url: `/api/knowledge/documents/handbook-order-agreements/file?${new URLSearchParams({ fileName: '正式电子协议.pdf' })}`,
    headers: { ...member, 'content-type': 'application/octet-stream' },
    payload: pdf,
  })).statusCode, 403)

  // Leader can browse, edit topic/summary, search canonical docs and attach original PDF.
  const leaderList = await app.inject({ url: '/api/knowledge/canonical', headers: leader })
  assert.equal(leaderList.statusCode, 200, leaderList.body)
  assert.equal(leaderList.json().documents.length, 1)
  assert.equal(leaderList.json().documents[0].id, 'handbook-order-agreements')
  assert.equal(leaderList.json().documents[0].topic, 'forms')

  const invalidPatch = await app.inject({
    method: 'PATCH', url: '/api/knowledge/canonical/handbook-order-agreements', headers: leader,
    payload: { topic: 'not-a-real-topic' },
  })
  assert.equal(invalidPatch.statusCode, 400)
  assert.equal(invalidPatch.json().error.code, 'INVALID_INPUT')

  const updated = await app.inject({
    method: 'PATCH', url: '/api/knowledge/canonical/handbook-order-agreements', headers: leader,
    payload: { title: '正式录单与电子协议手册', topic: 'forms', summary: '包含最新电子协议模板。' },
  })
  assert.equal(updated.statusCode, 200, updated.body)
  assert.equal(updated.json().title, '正式录单与电子协议手册')
  assert.equal(updated.json().summary, '包含最新电子协议模板。')

  const attached = await app.inject({
    method: 'POST',
    url: `/api/knowledge/documents/handbook-order-agreements/file?${new URLSearchParams({ fileName: '正式电子协议.pdf' })}`,
    headers: { ...leader, 'content-type': 'application/octet-stream' },
    payload: pdf,
  })
  assert.equal(attached.statusCode, 200, attached.body)
  assert.equal(attached.json().attachedFile.fileName, '正式电子协议.pdf')

  const canonicalSearch = await app.inject({
    url: `/api/knowledge/search?${new URLSearchParams({ q: '电子协议', scope: 'canonical' })}`,
    headers: leader,
  })
  assert.equal(canonicalSearch.statusCode, 200)
  assert.equal(canonicalSearch.json().matches[0].documentId, 'handbook-order-agreements')

  // Chat file request resolves canonical handbook original directly.
  const { answer: fileAnswer } = await askQuestion(app, member, '把《正式电子协议.pdf》文件发我')
  assert.equal(fileAnswer.kind, 'answered')
  assert.equal(fileAnswer.files?.[0]?.documentId, 'handbook-order-agreements')
  assert.equal(fileAnswer.files?.[0]?.fileName, '正式电子协议.pdf')
  assert.equal(fileAnswer.files?.[0]?.source, 'attachment')
})

test('withdrawing a canonical document falls back gracefully on historical runs and importCanonical syncs both layers', async (t) => {
  const { app, db, canonical, knowledge } = setup(t)
  const imported = canonical.importCanonical(knowledge, md(
    'formal-refund-policy',
    '退费处理时限正式规范',
    '## 时限说明\n教务收到完整退费材料后须在 3 个工作日内完成审核提交。',
    'reviewed',
    '2026.1',
  ), { topic: 'finance', summary: '公司正式退费处理时限文件。' })

  assert.equal(imported.imported, true)
  assert.equal(imported.canonical.id, 'formal-refund-policy')
  assert.equal(imported.canonical.topic, 'finance')
  assert.equal(imported.canonical.status, 'reviewed')

  const [member, leader] = await Promise.all([
    register(app, 'withdraw.member'),
    register(app, 'withdraw.leader'),
  ])
  assert.ok(new AccountAuth(db, '').setRole('withdraw.leader', 'leader'))

  const { runId, answer } = await askQuestion(app, member, '教务收到完整退费材料后多久内完成审核提交？')
  assert.equal(answer.citations[0]?.canonicalDocumentId, 'formal-refund-policy')

  // Withdraw canonical document; historical run and preview should smoothly drop canonical wrapper without crashing.
  assert.equal(canonical.withdraw('formal-refund-policy'), true)
  const leaderList = await app.inject({ url: '/api/knowledge/canonical', headers: leader })
  assert.equal(leaderList.json().documents.length, 0)

  const runAfter = (await app.inject({ url: `/api/runs/${runId}`, headers: member })).json<Run>()
  assert.equal(runAfter.answer?.citations[0]?.documentId, 'formal-refund-policy')
  assert.equal(runAfter.answer?.citations[0]?.canonicalDocumentId, undefined)

  const cite = runAfter.answer!.citations[0]!
  const previewAfter = await app.inject({
    url: `/api/knowledge/${encodeURIComponent(cite.documentId)}/preview?${new URLSearchParams({
      version: String(cite.version), passageId: cite.passageId,
    })}`,
    headers: member,
  })
  assert.equal(previewAfter.statusCode, 200)
  assert.equal(previewAfter.json().canonical, undefined)
})
