import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { plan, pass, reject } from './structured-fixture.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { WorkbenchStore } from '../src/workbench-store.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { openPostgresRehearsal } from '../src/postgres/connection.js'
import { executeLocalRun } from '../src/postgres/local-run.js'
import { ModelCatalog } from '../src/model-catalog.js'
import type { TeamKnowledge } from '../src/team-knowledge.js'
import type { KnowledgePassage } from '../src/knowledge.js'
import type { Answer } from '../src/contracts.js'

const url = process.env.WORKBENCH_PG_TEST_URL
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=', 'base64')

test('PG model selection is persisted, synthetic vision works and linked citations are revalidated', { skip: !url }, async () => {
  const connectionString = validatePgTestUrl(url)
  assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
  const schema = 'leader_test_ai_' + randomUUID().replaceAll('-', '')
  const db = openDatabase(':memory:')
  const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
  const client = new pg.Client({ connectionString })
  let owned = false
  let store: Awaited<ReturnType<typeof openPostgresRehearsal>> | undefined
  let current = true
  let closed = false
  const policy: KnowledgePassage = {
    documentId: 'linked-team.example', version: '1', passageId: 'p1',
    title: '合成教务规则', section: '流程', source: '合成资料', text: '请提前准备报名资料。',
    status: 'reviewed', category: 'policy', visibility: 'team',
    scope: { campus: { kind: 'all' }, format: 'any' },
  }
  // Exercise the read-only team adapter contract with a synthetic snapshot.
  const team = {
    search() { return current ? [policy] : [] },
    rank<T>(items: readonly T[]) { return [...items] },
    preview(documentId: string, version: string, passageId: string) {
      return documentId === policy.documentId && version === '1' && passageId === 'p1' ? policy : null
    },
    isCurrentPassage() { return current },
    close() { closed = true },
  } as unknown as TeamKnowledge
  let imageCalls = 0
  const models = new ModelCatalog([{ id: 'fixture-vision', label: '合成图片测试', client: {
    supportsImage: true,
    async generate(request) {
      const fields = request.schema.properties as Record<string, unknown>
      if ('tasks' in fields) return { tasks: [plan('读取附件', 'attachment')] }
      if ('pass' in fields) {
        const { candidate } = JSON.parse(request.input)
        return candidate.kind === 'attachment_read' && candidate.attachmentEvidence?.sourceText === '合成截图内容'
          ? pass : reject
      }
      assert.ok('reviewStatus' in fields)
      assert.deepEqual(request.image?.bytes, png)
      imageCalls++
      return { text: '合成截图内容', description: '合成图片', campus: null, format: null, reviewStatus: null }
    },
  } }])
  try {
    const owner = randomUUID()
    new WorkbenchStore(db).createSession(owner)
    await client.connect()
    await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
    owned = true
    store = await openPostgresRehearsal(schema, undefined, team)
    const conversation = await store.workbench.createConversation(owner, '图片')
    const requestId = randomUUID()
    const attachment = { name: 'fixture.png', mediaType: 'image/png', bytes: png, expiresAt: null }
    const submitted = await store.workbench.submit(owner, conversation.id, requestId, '读取附件', attachment, 'fixture-vision')
    assert.equal((await store.workbench.ownedRun(owner, submitted.runId)).modelId, 'fixture-vision')
    await assert.rejects(store.workbench.submit(owner, conversation.id, requestId, '读取附件', attachment, 'local-rules'))
    await executeLocalRun(store, owner, submitted, models)
    const run = await store.workbench.ownedRun(owner, submitted.runId)
    assert.equal(run.status, 'completed', JSON.stringify(run.error))
    assert.equal(run.answer?.kind, 'attachment_read')
    assert.equal(run.answer?.attachmentEvidence?.sourceText, '合成截图内容')
    assert.equal(imageCalls, 1)

    const newId = randomUUID()
    await store.workbench.ensureConversation(owner, newId)
    const upload = await store.workbench.saveAttachment(owner, newId, 'test.png', 'image/png', png)
    const submitId = randomUUID()
    await assert.rejects(store.workbench.submit(owner, newId, submitId, '识别图片', upload.attachmentId,
      'local-rules', false, false), { code: 'MODEL_IMAGE_UNSUPPORTED' })
    assert.notEqual((await store.workbench.download(owner, upload.attachmentId)).expiresAt, null)
    const web = await store.workbench.submit(owner, newId, submitId, '识别图片', upload.attachmentId,
      'fixture-vision', true, true)
    await assert.rejects(store.workbench.submit(owner, newId, submitId, '识别图片', upload.attachmentId,
      'fixture-vision', false, true), { code: 'CONFLICT' })
    const saved = await store.workbench.history(owner, newId)
    assert.equal(saved.items[0]?.webSearch, true)
    assert.equal(saved.conversation.title, '识别图片')
    await store.workbench.failPendingRun(owner, web.runId, 0)
    await store.retry(owner, web.runId)
    const retried = await store.workbench.history(owner, newId)
    assert.equal(retried.items[0]?.webSearch, true)
    assert.equal(retried.items[0]?.latestRun?.modelId, 'fixture-vision')

    const nextConversation = await store.workbench.createConversation(owner, '制度')
    const next = await store.workbench.submit(owner, nextConversation.id, randomUUID(), '报名资料如何准备？')
    const result = await store.search(owner, '报名资料')
    assert.ok(result.passages.some(hit => hit.documentId === policy.documentId))
    const match = await store.evidence.register(owner, next.runId, policy)
    const answer: Answer = { id: randomUUID(), kind: 'answered', title: '准备报名资料', steps: ['提前准备报名资料。'], citations: [] }
    await store.evidence.publish(owner, next.runId, next.sequence, answer, [match.referenceId], '请提前准备报名资料。')
    assert.equal((await store.evidence.preview(owner, next.runId, policy)).visibility, 'team')
    current = false
    await assert.rejects(store.evidence.preview(owner, next.runId, policy))
    await store.close()
    store = undefined
    assert.ok(closed)
  } finally {
    await store?.close()
    if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    await client.end()
    await fixture.close()
    db.close()
  }
})
