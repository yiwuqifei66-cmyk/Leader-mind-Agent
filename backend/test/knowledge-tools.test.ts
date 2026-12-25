import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import test from 'node:test'
import Fastify from 'fastify'
import { createKnowledgeTools, KnowledgeError } from '../src/integration/client.js'
import { Pool } from 'pg'
import { postgresReader, type ReaderFactory } from '../src/integration/knowledge.js'
import { parseGrants, registerKnowledgeTools } from '../src/integration/routes.js'
import { buildTsQuery } from '../src/postgres/search.js'

const base = '/api/integration/v1/knowledge/'
const token = randomBytes(32).toString('hex')
const authorization = 'Bearer ' + token
const grant = {
  clientId: 'demo', tokenSha256: createHash('sha256').update(token).digest('hex'),
  actions: ['list', 'search', 'read'], documents: [{ documentId: 'demo', version: '1' }],
}
const config = (item = grant) => parseGrants(JSON.stringify([item]))
const doc = { ...grant.documents[0], title: '演练' }
const rows = ['p1', 'p2'].map(passageId => ({ ...doc, passageId, text: '演练内容仅用于本地测试', section: '演练' }))
const fake: ReaderFactory = documents => {
  assert.deepEqual(documents, grant.documents)
  return {
    list: async () => [doc], read: async () => rows,
    search: async (query, limit) => {
      if (query === 'fail') throw new Error('sensitive')
      return rows.slice(0, limit)
    },
  }
}

test('service grants fail closed and cannot be supplied by the caller', async t => {
  for (const items of [[grant, grant], [{ ...grant, actions: ['write'] }], [{ ...grant, documents: [] }]]) {
    assert.throws(() => parseGrants(JSON.stringify(items)), /配置无效/)
  }
  const disabled = Fastify()
  t.after(() => disabled.close())
  registerKnowledgeTools(disabled, fake, parseGrants(undefined))
  assert.equal((await disabled.inject({ method: 'POST', url: base + 'list', payload: {} })).statusCode, 404)
  const app = Fastify()
  t.after(() => app.close())
  const logs: unknown[] = []
  registerKnowledgeTools(app, fake, config({ ...grant, actions: ['search'] }), e => logs.push(e))
  const post = (payload: object, key = authorization, action = 'search') =>
    app.inject({ method: 'POST', url: base + action, headers: { authorization: key }, payload })
  assert.equal((await post({}, '')).statusCode, 401)
  assert.equal((await post({}, authorization + 'a')).statusCode, 401)
  assert.equal((await post({}, authorization, 'list')).statusCode, 403)
  for (const extra of [{ role: 'admin' }, { path: '/private' }, { query: ' ' }, { topK: 11 }]) {
    assert.equal((await post({ query: 'demo', ...extra })).statusCode, 400)
  }
  const response = await post({ query: 'privateQuery', topK: 1 })
  assert.deepEqual(response.json().matches, [rows[0]])
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal((logs.at(-1) as { requestId: string }).requestId, response.json().requestId)
  const failure = await post({ query: 'fail' })
  assert.equal(failure.statusCode, 503)
  assert.doesNotMatch(failure.body, /sensitive/)
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(token + '|privateQuery|演练内容'))
  for (let i = 6; i < 60; i++) assert.equal((await post({ query: 'demo' })).statusCode, 200)
  assert.equal((await post({ query: 'demo' })).statusCode, 429)
})

test('read enforces version and binds pagination to service identity', async t => {
  const app = Fastify()
  t.after(() => app.close())
  const other = randomBytes(32).toString('hex')
  registerKnowledgeTools(app, fake, [...config(), ...config({ ...grant, clientId: 'other',
    tokenSha256: createHash('sha256').update(other).digest('hex') })], () => {})
  const read = (extra: object, key = token) => app.inject({ method: 'POST', url: base + 'read',
    headers: { authorization: 'Bearer ' + key }, payload: { ...grant.documents[0], limit: 1, ...extra } })
  const cursor = (await read({})).json().nextCursor
  assert.ok(cursor)
  assert.equal((await read({ cursor })).json().passages[0].passageId, 'p2')
  assert.equal((await read({ cursor }, other)).statusCode, 409)
  assert.equal((await read({ version: '2' })).statusCode, 409)
  assert.equal((await read({ passageId: 'p1' })).statusCode, 400)
  assert.equal((await read({ documentId: '../demo' })).statusCode, 400)
  assert.equal((await read({ limit: 21 })).statusCode, 400)
})

const password = process.env.KNOWLEDGE_TOOLS_TEST_PASSWORD
const testUrl = process.env.WORKBENCH_PG_TEST_URL
test('loopback HTTP and PostgreSQL enforce the same visibility on all three tools', { skip: !password && !testUrl }, async t => {
  if (testUrl) {
    const url = new URL(testUrl)
    assert.ok(['postgres:', 'postgresql:'].includes(url.protocol))
    assert.equal(url.host, '127.0.0.1:56547')
    assert.equal(url.pathname, '/leader_pg_test')
    assert.ok(!url.search && !url.hash)
  }
  const pool = new Pool(testUrl ? { connectionString: testUrl } : { host: '127.0.0.1', port: 56681, database: 'postgres', user: 'postgres', password })
  const client = await pool.connect()
  const app = Fastify()
  t.after(async () => {
    await app.close()
    client.release()
    await pool.end()
  })
  await client.query(`
    CREATE TEMP TABLE knowledge_documents(document_id text, version text, title text, owner_session text,
      status text, withdrawn int, active int, category text);
    CREATE TEMP TABLE knowledge_passages(document_id text, version text, passage_id text, section text, text text, row_id serial);
    CREATE TEMP TABLE knowledge_search(row_id int, search_vector tsvector);
    INSERT INTO knowledge_documents VALUES
      ('demo','1','演练',null,'reviewed',0,1,'policy'),
      ('script','1','话术',null,'reviewed',0,1,'leader_script'),
      ('personal','1','个人','owner','reviewed',0,1,'policy'),
      ('draft','1','草稿',null,'sample',0,1,'policy'),
      ('newer','2','新版',null,'reviewed',0,1,'policy'),
      ('hidden','1','未授权',null,'reviewed',0,1,'policy'),
      ('linked-team.demo','1','挂载',null,'reviewed',0,1,'policy'),
      ('empty','1','空壳',null,'reviewed',0,1,'policy');
    INSERT INTO knowledge_passages(document_id,version,passage_id,section,text)
      SELECT document_id,version,'p1','演练',CASE WHEN document_id='empty' THEN '# 续班' ELSE '续班沟通先核对孩子的学习情况' END
      FROM knowledge_documents;
  `)
  await client.query("INSERT INTO knowledge_search SELECT row_id, setweight(to_tsvector('simple',$1),'C') FROM knowledge_passages",
    [buildTsQuery('续班', 500)?.split(' | ').join(' ')])
  const documents = ['demo', 'script', 'personal', 'draft', 'newer', 'linked-team.demo', 'empty']
    .map(documentId => ({ documentId, version: '1' }))
  registerKnowledgeTools(app, postgresReader(action => action(client)), config({ ...grant, documents }), () => {})
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const post = async (action: string, payload: object, status = 200) => {
    const result = await fetch(url + base + action, { method: 'POST', body: JSON.stringify(payload),
      headers: { authorization, 'content-type': 'application/json' } })
    const body = await result.json()
    assert.equal(result.status, status, JSON.stringify(body))
    return body
  }
  const first = await post('list', { limit: 1 })
  assert.deepEqual(first.documents, [doc])
  assert.ok(first.nextCursor)
  assert.deepEqual((await post('list', { cursor: first.nextCursor })).documents,
    [{ documentId: 'script', version: '1', title: '话术' }])
  const search = () => post('search', { query: '续班' })
  assert.deepEqual((await search()).matches.map((m: typeof doc) => m.documentId), ['demo', 'script'])
  assert.deepEqual((await post('search', { query: 'quartz' })).matches, [])
  const ref = { ...grant.documents[0], passageId: 'p1' }
  assert.equal((await post('read', ref)).passages[0].text, '续班沟通先核对孩子的学习情况')
  for (const documentId of ['hidden', 'empty', 'draft', 'newer', 'linked-team.demo', 'personal']) {
    await post('read', { ...ref, documentId }, 404)
  }
  await client.query("UPDATE pg_temp.knowledge_documents SET active=0, withdrawn=1 WHERE document_id='demo'")
  await post('read', ref, 404)
  await post('list', { cursor: first.nextCursor }, 409)
  assert.equal((await search()).matches.length, 1)
})

test('standalone workbench client calls all three routes on loopback', async t => {
  const app = Fastify()
  t.after(() => app.close())
  registerKnowledgeTools(app, fake, config(), () => {})
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  assert.throws(() => createKnowledgeTools('http://example.invalid', token))
  const tools = createKnowledgeTools(origin, token)
  const { matches } = await tools.searchKnowledge({ query: '演练' })
  const { documentId, version } = matches[0]
  assert.deepEqual((await tools.listKnowledge()).documents, [doc])
  assert.equal((await tools.readKnowledge({ documentId, version })).passages.length, 2)
  await assert.rejects(tools.readKnowledge({ documentId, version: 'old' }),
    error => error instanceof KnowledgeError && error.status === 409 && !!error.requestId)
})

test('demo credentials cannot mix documents or reach a database', async () => {
  const ref = { documentId: 'integration-demo', version: '1' }
  assert.throws(() => config({ ...grant, documents: [ref, ...grant.documents] }))
  assert.throws(() => config({ ...grant, documents: [{ ...ref, version: '2' }] }))
  const reader = postgresReader(async () => { throw new Error('unexpected database access') })([ref])
  assert.equal((await reader.list()).length, 1)
  assert.equal((await reader.search('续班', 1)).length, 1)
  assert.deepEqual(await reader.search('quartz', 1), [])
  assert.deepEqual(await reader.read('other'), [])
  assert.equal((await reader.read(ref.documentId, 'p1')).length, 1)
})
