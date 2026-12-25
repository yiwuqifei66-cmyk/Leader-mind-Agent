import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { ModelCatalog } from '../src/model-catalog.js'
import { fixtureModel, pass, reject } from './structured-fixture.js'
import { createApp } from '../src/app.js'
import { AccountAuth, accountCookie } from '../src/account-auth.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { CanonicalKnowledgeStore } from '../src/canonical-knowledge.js'
import { KnowledgeFileStore } from '../src/knowledge-files.js'
import { validatePgTestUrl } from '../src/postgres/migration-cli.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { PostgresPersonalStore } from '../src/postgres/personal.js'
import { createPostgresPilot } from '../src/postgres/pilot-app.js'

const url = process.env.WORKBENCH_PG_TEST_URL

test('PG documents enforce account visibility, current versions, download ownership and personal ranking',
  { skip: !url }, async () => {
    const connectionString = validatePgTestUrl(url)
    assert.equal(new URL(connectionString).host, '127.0.0.1:56547')
    const schema = 'leader_test_d_' + randomUUID().replaceAll('-', '')
    const db = openDatabase(':memory:')
    const fixture = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
    const client = new pg.Client({ connectionString })
    const pool = new pg.Pool({ connectionString })
    let owned = false
    let app: Awaited<ReturnType<typeof createPostgresPilot>> | undefined
    try {
      const auth = new AccountAuth(db, '', 'member')
      const teacher = await auth.register('pg_documents', 'Training DemoPass123!', false, undefined, undefined)
      const leader = await auth.register('pg_manager', 'Training DemoPass456!', false, undefined, undefined)
      auth.setRole(leader.user.username, 'leader')
      const owner = auth.current(teacher.token)!.ownerId
      const knowledge = new KnowledgeStore(db)
      new CanonicalKnowledgeStore(db).upsertDocument({ id: 'pg-handbook', title: '合成 quartz 手册', topic: 'consultation', version: '1', status: 'reviewed', markdown: '# 合成手册\n## quartz\n仅用于测试规范库。' })
      const files = new KnowledgeFileStore(db)
      for (let i = 0; i < 7; i++) {
        knowledge.importMarkdown([
          '---', 'id: shared-' + i, 'version: 1', 'title: quartz', 'source: 合成测试资料',
          'status: reviewed', '---', '## quartz', 'quartz 仅用于测试团队文档是否覆盖个人结果。',
        ].join('\n'))
      }
      knowledge.importMarkdown([
        '---', 'id: handbook-source', 'version: 1', 'title: 合成手册来源',
        'source: 合成测试资料', 'status: sample', '---', '## quartz', '这是合成手册对应的检索原文，只供预览核对。',
      ].join('\n'))
      new CanonicalKnowledgeStore(db).linkRetrieval('handbook-source', 'pg-handbook', 'quartz')
      files.put('shared-0', null, 'public.txt', Buffer.from('public original'))
      assert.throws(() => files.put('shared-1', owner, 'private.txt', Buffer.from('private original')),
        { code: 'FILE_VERSION_CHANGED' })
      // Simulate a pre-migration file with incorrect ownership. Current readers must ignore it.
      db.prepare(`INSERT INTO knowledge_files (document_id,owner_session,file_name,media_type,size,bytes,updated_at)
        VALUES ('shared-1',?,'private.txt','text/plain',16,?,'')`).run(owner, Buffer.from('private original'))
      await client.connect()
      await migrateSqliteToPostgres(db, client, schema, { apply: true, withSearch: true })
      owned = true
      await client.query(`SET search_path TO "${schema}"`)
      const personal = new PostgresPersonalStore(pool, schema)
      const text = '私人记录 quartz 只供本人阅读，用于核对个人检索和下载权限。'
      const file = await personal.upload(owner, 'notes.md', Buffer.from(text))
      const failed = await personal.upload(owner, 'invalid.txt', Buffer.from([255]))
      const queries = ['notes.md', 'test.pdf']
      const models = new ModelCatalog([{ id: 'fixture-file', label: '文件测试', client: {
        async generate(request, signal) {
          const input = JSON.parse(request.input)
          if (input.candidate) {
            const [claim] = input.candidate.claims
            const resolve = (ref: number | string) => typeof ref === 'number'
              ? input.facts[ref] : input.facts.find((item: { id: string }) => item.id === ref)
            const fact = resolve(claim?.referenceIds[0])
            const claimText = claim?.text ?? input.facts[claim?.textFromFact]?.text
            return fact && fact.text === claimText && resolve(input.candidate.referenceIds[0]) === fact ? pass : reject
          }
          const query = input.tasks ? input.tasks[0].query : queries.shift()
          assert.ok(query)
          return fixtureModel('file', query).generate(request, signal)
        },
      } }])
      app = await createPostgresPilot(schema, { models })
      const get = (path: string, token = teacher.token) => app!.inject({
        method: 'GET', url: '/api/knowledge/' + path, cookies: { [accountCookie]: token },
      })
      assert.equal((await get('canonical')).statusCode, 403)
      assert.equal((await get('canonical?topic=consultation', leader.token)).json().documents[0].id, 'pg-handbook')
      assert.equal((await get('canonical/pg-handbook', leader.token)).json().sections.length > 0, true)
      assert.equal((await get('search?q=quartz&scope=canonical')).statusCode, 403)
      assert.equal((await get('search?q=quartz&scope=canonical', leader.token)).json().matches[0].documentId, 'pg-handbook')
      const edited = await app.inject({method:'PATCH',url:'/api/knowledge/canonical/pg-handbook',cookies:{[accountCookie]:leader.token},payload:{title:'新版手册'}})
      assert.equal(edited.statusCode,200)
      assert.equal((await get('canonical/pg-handbook',leader.token)).json().title,'新版手册')
      assert.equal((await get('documents', 'bad')).statusCode, 401)
      assert.equal((await get('documents?view=invalid')).statusCode, 400)
      const personalList = (await get('documents?view=personal')).json().documents
      assert.equal(personalList.length, 2)
      assert.ok(personalList.every((item: { visibility: string }) => item.visibility === 'personal'))
      assert.equal((await get('documents?view=personal', leader.token)).json().documents.length, 0)
      const detail = (await get('documents/' + file.id)).json()
      assert.equal(detail.passages[0].text, text)
      assert.equal(detail.downloadable, true)
      assert.equal((await get('documents/' + file.id + '?version=99')).statusCode, 404)
      assert.equal((await get(file.id + '/download')).body, text)
      assert.equal((await get(failed.id + '/download')).statusCode, 404)
      assert.equal((await get('documents/' + failed.id)).json().downloadable, undefined)
      for (const path of ['documents/' + file.id, file.id + '/download', file.id + '/download?format=markdown']) {
        assert.equal((await get(path, leader.token)).statusCode, 404)
      }
      assert.equal((await get('search?q=quartz&scope=personal')).json().matches[0].documentId, file.id)
      assert.deepEqual((await get('search?q=quartz&scope=personal', leader.token)).json().matches, [])
      assert.doesNotMatch((await get('search?q=quartz&scope=all', leader.token)).body, /私人记录/)
      assert.equal((await get('search?q=quartz&scope=invalid')).statusCode, 400)
      const shared = (await get('documents/shared-0')).json()
      assert.equal(shared.attachedFile.fileName, 'public.txt')
      const download = await get('shared-0/download')
      assert.equal(download.body, 'public original')
      assert.equal(download.headers['x-content-type-options'], 'nosniff')
      assert.match((await get('shared-0/download?format=markdown')).body, /团队文档/)
      assert.doesNotMatch((await get('shared-1/download', leader.token)).body, /private original/)
      assert.equal((await get('documents/shared-1', leader.token)).json().attachedFile, undefined)
      await client.query("UPDATE knowledge_documents SET withdrawn=1, active=0 WHERE document_id='shared-0'")
      assert.equal((await get('documents/shared-0')).statusCode, 404)
      assert.equal((await get('shared-0/download')).statusCode, 404)
      assert.doesNotMatch((await get('documents')).body, /shared-0/)
      const write = (method: 'POST' | 'PATCH' | 'DELETE', path: string, token: string, payload?: Buffer | object) =>
        app!.inject({ method, url: '/api/knowledge/' + path, cookies: { [accountCookie]: token }, payload,
          headers: Buffer.isBuffer(payload) ? { 'content-type': 'application/octet-stream' } : {} })
      const attach = (id: string, token: string) =>
        write('POST', 'documents/' + id + '/file?fileName=test.pdf', token, Buffer.from('%PDF-original'))
      assert.equal((await attach(file.id, leader.token)).statusCode, 404)
      assert.equal((await attach('pg-handbook', teacher.token)).statusCode, 403)
      assert.equal((await attach('pg-handbook', leader.token)).statusCode, 200)
      assert.equal((await get('canonical/pg-handbook', leader.token)).json().attachedFile.fileName, 'test.pdf')
      assert.equal((await get('pg-handbook/download')).body, '%PDF-original')
      async function requestFile(question: string) {
        const id = randomUUID()
        const cookies = { [accountCookie]: teacher.token }
        const created = await app!.inject({ method: 'POST', url: '/api/conversations', cookies, payload: { id } })
        assert.equal(created.statusCode, 200)
        const sent = await app!.inject({
          method: 'POST', url: '/api/conversations/' + id + '/messages',
          cookies, payload: { question, requestId: randomUUID() },
        })
        assert.equal(sent.statusCode, 202)
        const url = '/api/runs/' + sent.json().runId
        await app!.inject({ method: 'GET', url: url + '/events', cookies })
        const read = () => app!.inject({ method: 'GET', url, cookies })
        const answer = (await read()).json().answer
        assert.equal(answer?.kind, 'answered')
        const { documentId, version, passageId } = answer.citations[0]
        const path = documentId + '/preview?' + new URLSearchParams({ version, passageId })
        assert.equal((await get(path, leader.token)).statusCode, 404)
        return { read, answer, preview: (await get(path)).json(), path, id }
      }
      const personalCard = await requestFile('请下载《notes.md》文件')
      assert.equal(personalCard.answer.files[0].documentId, file.id)
      assert.equal(personalCard.answer.files[0].visibility, 'personal')
      assert.equal(personalCard.preview.canonical, undefined)
      assert.equal(personalCard.preview.scope.format, 'unknown')
      const handbook = await requestFile('发我《新版手册》文件')
      assert.equal(handbook.answer.files[0].fileName, 'test.pdf')
      assert.equal(handbook.answer.citations[0].canonicalTitle, '新版手册')
      assert.equal(handbook.preview.canonical.attachedFile.fileName, 'test.pdf')
      assert.equal(handbook.preview.canonical.id, 'pg-handbook')
      assert.ok(handbook.preview.canonical.sections.length > 0)
      assert.equal((await write('DELETE', 'documents/pg-handbook/file', teacher.token)).statusCode, 403)
      assert.equal((await write('DELETE', 'documents/pg-handbook/file', leader.token)).statusCode, 200)
      assert.match((await get('pg-handbook/download')).body, /合成手册/)
      assert.equal((await handbook.read()).json().answer.files[0].source, 'markdown')
      assert.equal((await attach(file.id, teacher.token)).statusCode, 200)
      assert.equal((await get(file.id + '/download')).body, '%PDF-original')
      assert.equal((await get(file.id + '/download?format=markdown')).body, text)
      assert.equal((await get(file.id + '/download', leader.token)).statusCode, 404)
      const retryPath = 'documents/' + failed.id + '/retry'
      assert.equal((await write('POST', retryPath, leader.token)).statusCode, 404)
      assert.equal((await write('POST', retryPath, teacher.token)).json().status, 'failed')
      await client.query('UPDATE personal_knowledge_uploads SET bytes=$1 WHERE id=$2',
        [Buffer.from('重新处理的数据含有足够清晰的文本内容。'), failed.id])
      assert.equal((await write('POST', retryPath, teacher.token)).json().status, 'ready')
      assert.equal((await write('POST', retryPath, teacher.token)).json().id, failed.id)
      const rawText = '合成星桥邀约话术，先确认家长的方便时间，随后再核实老师安排。'
      const extract = (token: string) => write('POST', 'scripts/extract', token, { rawText })
      const drafted = await extract(teacher.token)
      assert.equal(drafted.statusCode, 201)
      const path = 'scripts/drafts/' + drafted.json().id
      assert.equal((await get('scripts/drafts', leader.token)).json().drafts.length, 0)
      assert.equal((await write('PATCH', path, leader.token, { title: '无权' })).statusCode, 404)
      assert.equal((await write('PATCH', path, teacher.token, { title: '星桥邀约' })).json().title, '星桥邀约')
      assert.equal((await write('POST', path + '/publish', teacher.token, { visibility: 'team' })).statusCode, 403)
      const publish = () => write('POST', path + '/publish', teacher.token, { visibility: 'personal' })
      const [published, repeated] = await Promise.all([publish(), publish()])
      assert.equal(published.statusCode, 200)
      const privateId = published.json().publishedDocumentId
      assert.equal(privateId, repeated.json().publishedDocumentId)
      assert.equal((await get('documents/' + privateId, leader.token)).statusCode, 404)
      assert.equal((await write('DELETE', 'documents/' + privateId, teacher.token)).statusCode, 200)
      assert.equal((await get('documents/' + privateId)).statusCode, 404)
      const leaderDraft = (await extract(leader.token)).json()
      const sharedScript = await write('POST', 'scripts/drafts/' + leaderDraft.id + '/publish', leader.token,
        { visibility: 'team' })
      const sharedId = sharedScript.json().publishedDocumentId
      assert.equal((await get('documents/' + sharedId)).statusCode, 200)
      const search = 'search?q=' + encodeURIComponent('星桥邀约') + '&scope=canonical'
      assert.match((await get(search, leader.token)).body, new RegExp(sharedId))
      assert.equal((await write('DELETE', 'scripts/team/' + sharedId, teacher.token)).statusCode, 403)
      assert.equal((await write('DELETE', 'scripts/team/' + sharedId, leader.token)).statusCode, 200)
      assert.doesNotMatch((await get(search, leader.token)).body, new RegExp(sharedId))
      const toDiscard = (await extract(teacher.token)).json()
      assert.equal((await write('DELETE', 'scripts/drafts/' + toDiscard.id, teacher.token)).statusCode, 200)
      assert.deepEqual((await get('scripts/drafts')).json().drafts, [])
      await client.query("UPDATE knowledge_documents SET active=0 WHERE document_id='handbook-source'")
      assert.equal((await handbook.read()).statusCode, 409)
      const old = (await get(handbook.path)).json()
      assert.equal(old.isCurrent, false)
      assert.equal(old.canonical, undefined)
      assert.equal((await get(handbook.path, leader.token)).statusCode, 404)
      const history = await app.inject({ method: 'GET', url: '/api/conversations/' + handbook.id,
        cookies: { [accountCookie]: teacher.token } })
      const archived = history.json().exchanges[0].run.answer
      assert.match(archived.notices[0], /已换版/)
      assert.equal(archived.files, undefined)
      assert.equal(archived.citations[0].downloadable, undefined)
      await client.query("UPDATE knowledge_documents SET withdrawn=1 WHERE document_id='handbook-source'")
      assert.equal((await get(handbook.path)).statusCode, 409)
      await personal.removeUpload(owner, file.id)
      assert.ok([404, 409].includes((await personalCard.read()).statusCode))
      assert.equal((await get(file.id + '/download')).statusCode, 404)
      assert.deepEqual((await get('search?q=quartz&scope=personal')).json().matches, [])
    } finally {
      try {
        await app?.close()
        if (owned) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
      } finally {
        await fixture.close()
        db.close()
        await Promise.all([pool.end(), client.end()])
      }
    }
  })
