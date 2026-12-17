import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { openDatabase } from '../src/database.js';
import { KnowledgeStore } from '../src/knowledge.js';
import { migrateSqliteToPostgres } from '../src/postgres/migration.js';
import { replaceRehearsalPolicy } from '../src/postgres/policy.js';
import { rebuildSearchIndexes, searchKnowledge, searchWiki } from '../src/postgres/search.js';
import { WikiStore } from '../src/wiki-store.js';

interface FixtureOpts {
  id?: string;
  version: string;
  status?: string;
  desensitized?: boolean;
  body: string;
}

function makeMd(opts: FixtureOpts): string {
  return [
    '---',
    `id: ${opts.id ?? 'demo'}`,
    `version: ${opts.version}`,
    'title: 试听课演练制度',
    `status: ${opts.status ?? 'reviewed'}`,
    'source: test',
    ...(opts.desensitized === false ? [] : ['desensitized: true']),
    'scope: {"campus":{"kind":"all"},"format":"online"}',
    '---',
    '',
    opts.body,
  ].join('\n');
}

function sha256(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function parsePgTestUrl(rawUrl: string) {
  const url = new URL(rawUrl);
  assert.ok(url.protocol === 'postgres:' || url.protocol === 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '56547');
  assert.equal(url.pathname, '/leader_pg_test');
  assert.ok(!rawUrl.includes('?') && !rawUrl.includes('#'));
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
  return {
    host: url.hostname,
    port: Number(url.port),
    database: url.pathname.slice(1),
    ...(url.username ? { user: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
  };
}

test('replaceRehearsalPolicy supersedes v1, rejects invalid inputs, and rolls back on failure', async (t) => {
  const rawUrl = process.env.WORKBENCH_PG_TEST_URL;
  if (!rawUrl) {
    t.skip('WORKBENCH_PG_TEST_URL is not set');
    return;
  }

  const client = new Client(parsePgTestUrl(rawUrl));
  const source = openDatabase(':memory:');
  const schema = `leader_test_policy_${randomBytes(8).toString('hex')}`;
  let connected = false;
  let ownedSchema = false;

  try {
    await client.connect();
    connected = true;

    const envRes = await client.query<{ db: string; addr: string; port: number }>(
      'SELECT current_database() AS db, host(inet_server_addr()) AS addr, inet_server_port() AS port',
    );
    const env = envRes.rows[0];
    assert.equal(env?.db, 'leader_pg_test');
    assert.equal(env?.addr, '127.0.0.1');
    assert.equal(Number(env?.port), 56547);

    const knowledge = new KnowledgeStore(source);
    new WikiStore(source);

    const v1Md = makeMd({ version: 'v1', body: '## 规则说明\n线上课程试听前需提前二十四小时完成班级确认与排课核对，演练口令蓝鲸规则。' });
    knowledge.importMarkdown(v1Md);
    source.exec(`
      INSERT INTO wiki_pages (page_id, current_version, latest_version, updated_at)
      VALUES ('wiki-demo', 1, 1, '2026-01-01T00:00:00.000Z');
      INSERT INTO wiki_page_versions (page_id, version, title, kind, body, aliases_json, created_at, created_by)
      VALUES ('wiki-demo', 1, '试听课演练制度', 'policy', '线上课程试听前需提前二十四小时完成班级确认，演练口令蓝鲸规则。', '[]', '2026-01-01T00:00:00.000Z', 'rehearsal');
      INSERT INTO wiki_sources (page_id, version, position, document_id, source_version, passage_id)
      VALUES ('wiki-demo', 1, 0, 'demo', 'v1', 'p1');
    `);

    await migrateSqliteToPostgres(source, client, schema, { apply: true });
    ownedSchema = true;
    await client.query(`SET search_path TO "${schema}"`);

    await rebuildSearchIndexes(client);
    assert.ok((await searchKnowledge(client, '蓝鲸规则')).some((r) => r.version === 'v1'));
    assert.ok((await searchWiki(client, '蓝鲸规则')).some((r) => r.version === 1));

    const v2Md = makeMd({ version: 'v2', body: '## 规则说明\n线上课程试听前需提前十二小时完成班级确认与排课核对，演练口令银杏规则。' });
    await replaceRehearsalPolicy(client, schema, { documentId: 'demo', expectedVersion: 'v1', markdown: v2Md, approvedSha256: sha256(v2Md) });

    assert.equal((await searchKnowledge(client, '蓝鲸')).length, 0);
    assert.ok(!(await searchKnowledge(client, '蓝鲸规则')).some((r) => r.version === 'v1'));
    assert.ok((await searchKnowledge(client, '银杏规则')).some((r) => r.version === 'v2'));
    assert.equal((await searchWiki(client, '蓝鲸')).length, 0);

    const docRows = await client.query<{ version: string; active: number }>(
      'SELECT version, active FROM knowledge_documents WHERE document_id = $1 ORDER BY version',
      ['demo'],
    );
    assert.deepEqual(docRows.rows.map((r) => [r.version, Number(r.active)]), [['v1', 0], ['v2', 1]]);
    const wikiVers = await client.query<{ version: number }>("SELECT version FROM wiki_page_versions WHERE page_id = 'wiki-demo'");
    assert.deepEqual(wikiVers.rows.map((r) => Number(r.version)), [1]);

    const v3Md = makeMd({ version: 'v3', body: '## 规则说明\n线上课程试听前需提前六小时完成班级确认与排课核对，演练口令枫叶规则。' });
    const sampleMd = makeMd({ version: 'v3', status: 'sample', body: '## 规则说明\n线上试听课样例说明正文足够长且可用。' });
    const sensitiveMd = makeMd({ version: 'v3', body: '## 规则说明\n线上试听课联系手机号 13812345678 完成核对。' });
    const undesensitizedMd = makeMd({ version: 'v3', desensitized: false, body: '## 规则说明\ndesensitized: true 写在正文里不应放行。' });

    await assert.rejects(() => replaceRehearsalPolicy(client, schema, { documentId: 'demo', expectedVersion: 'v2', markdown: v1Md, approvedSha256: sha256(v1Md) }));
    await assert.rejects(() => replaceRehearsalPolicy(client, schema, { documentId: 'demo', expectedVersion: 'v2', markdown: v3Md, approvedSha256: '0'.repeat(64) }));
    await assert.rejects(() => replaceRehearsalPolicy(client, schema, { documentId: 'demo', expectedVersion: 'v2', markdown: sampleMd, approvedSha256: sha256(sampleMd) }));
    await assert.rejects(() => replaceRehearsalPolicy(client, schema, { documentId: 'demo', expectedVersion: 'v2', markdown: sensitiveMd, approvedSha256: sha256(sensitiveMd) }));
    await assert.rejects(() => replaceRehearsalPolicy(client, schema, { documentId: 'demo', expectedVersion: 'v2', markdown: undesensitizedMd, approvedSha256: sha256(undesensitizedMd) }));
    await assert.rejects(() => replaceRehearsalPolicy(client, schema, { documentId: 'demo', expectedVersion: 'v1', markdown: v3Md, approvedSha256: sha256(v3Md) }));
    await assert.rejects(() => replaceRehearsalPolicy(client, 'public', { documentId: 'demo', expectedVersion: 'v2', markdown: v3Md, approvedSha256: sha256(v3Md) }));

    await client.query(
      `INSERT INTO knowledge_documents (document_id, version, title, source, status, markdown, scope_json, owner_session, active, withdrawn, category)
       VALUES ('owned-doc', 'v1', '私有演练制度', 'test', 'reviewed', $1, '{"campus":{"kind":"all"},"format":"online"}', 'sess-1', 1, 0, 'policy')`,
      [v1Md],
    );
    const ownedV2 = makeMd({ id: 'owned-doc', version: 'v2', body: '## 规则说明\n线上试听课私有文档演练正文内容核对。' });
    await assert.rejects(() => replaceRehearsalPolicy(client, schema, { documentId: 'owned-doc', expectedVersion: 'v1', markdown: ownedV2, approvedSha256: sha256(ownedV2) }));

    await client.query("ALTER TABLE knowledge_change_events ADD CONSTRAINT block_v3 CHECK (version <> 'v3')");
    await assert.rejects(() => replaceRehearsalPolicy(client, schema, { documentId: 'demo', expectedVersion: 'v2', markdown: v3Md, approvedSha256: sha256(v3Md) }));

    const afterDoc = await client.query<{ version: string; active: number }>(
      'SELECT version, active FROM knowledge_documents WHERE document_id = $1 ORDER BY version',
      ['demo'],
    );
    assert.deepEqual(afterDoc.rows.map((r) => [r.version, Number(r.active)]), [['v1', 0], ['v2', 1]]);
    assert.equal((await client.query("SELECT 1 FROM knowledge_passages WHERE document_id = 'demo' AND version = 'v3'")).rows.length, 0);
    assert.equal((await client.query("SELECT 1 FROM knowledge_change_events WHERE document_id = 'demo' AND version = 'v3'")).rows.length, 0);
  } finally {
    if (connected) {
      await client.query('RESET search_path').catch(() => undefined);
      if (ownedSchema) await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await client.end().catch(() => undefined);
    }
    source.close();
  }
});
