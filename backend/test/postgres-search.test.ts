import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { Client } from 'pg';
import {
  rebuildSearchIndexes,
  searchKnowledge,
  searchWiki,
  searchWithWiki,
} from '../src/postgres/search.js';

const rawTestUrl = process.env.WORKBENCH_PG_TEST_URL;
const skipReason = !rawTestUrl ? 'WORKBENCH_PG_TEST_URL is not set' : false;

function assertSafePgTestUrl(urlText: string): string {
  if (urlText.includes('?') || urlText.includes('#')) {
    throw new Error('WORKBENCH_PG_TEST_URL must not contain query parameters or hashes.');
  }
  let parsed: URL;
  try {
    parsed = new URL(urlText);
  } catch {
    throw new Error('WORKBENCH_PG_TEST_URL is not a valid URL.');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`WORKBENCH_PG_TEST_URL must use postgres protocol, got: ${parsed.protocol}`);
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== '[::1]') {
    throw new Error(`WORKBENCH_PG_TEST_URL host must be 127.0.0.1 or [::1], got: ${parsed.hostname}`);
  }
  if (parsed.pathname !== '/leader_pg_test') {
    throw new Error(`WORKBENCH_PG_TEST_URL pathname must be /leader_pg_test, got: ${parsed.pathname}`);
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('WORKBENCH_PG_TEST_URL must not contain query parameters or hashes.');
  }
  return urlText;
}

function isLoopbackAddr(addr: string | null): boolean {
  if (!addr) return false;
  if (addr === '::1') return true;
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(addr);
}

async function createMinimalTables(client: Client): Promise<void> {
  await client.query(`
    CREATE TABLE knowledge_documents (
      document_id TEXT NOT NULL,
      version TEXT NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('sample', 'reviewed')),
      markdown TEXT NOT NULL,
      scope_json TEXT,
      owner_session TEXT,
      source_conversation_id TEXT,
      source_message_id TEXT,
      active BIGINT NOT NULL CHECK (active IN (0, 1)),
      withdrawn BIGINT NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
      category TEXT NOT NULL DEFAULT 'policy' CHECK (category IN ('policy', 'leader_script')),
      PRIMARY KEY (document_id, version),
      CHECK (active = 0 OR withdrawn = 0)
    )
  `);

  await client.query(`
    CREATE TABLE knowledge_passages (
      row_id BIGINT PRIMARY KEY,
      document_id TEXT NOT NULL,
      version TEXT NOT NULL,
      passage_id TEXT NOT NULL,
      section TEXT NOT NULL,
      text TEXT NOT NULL,
      UNIQUE (document_id, version, passage_id),
      FOREIGN KEY (document_id, version) REFERENCES knowledge_documents (document_id, version)
    )
  `);

  await client.query(`
    CREATE TABLE wiki_pages (
      page_id TEXT PRIMARY KEY,
      current_version BIGINT,
      latest_version BIGINT NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `);

  await client.query(`
    CREATE TABLE wiki_page_versions (
      page_id TEXT NOT NULL,
      version BIGINT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      aliases_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      PRIMARY KEY (page_id, version)
    )
  `);

  await client.query(`
    CREATE TABLE wiki_sources (
      page_id TEXT NOT NULL,
      version BIGINT NOT NULL,
      position BIGINT NOT NULL,
      document_id TEXT NOT NULL,
      source_version TEXT NOT NULL,
      passage_id TEXT NOT NULL,
      PRIMARY KEY (page_id, version, position),
      FOREIGN KEY (page_id, version) REFERENCES wiki_page_versions (page_id, version)
    )
  `);

  await client.query(`
    CREATE TABLE wiki_links (
      page_id TEXT NOT NULL,
      version BIGINT NOT NULL,
      position BIGINT NOT NULL,
      target_page_id TEXT NOT NULL,
      PRIMARY KEY (page_id, version, position),
      FOREIGN KEY (page_id, version) REFERENCES wiki_page_versions (page_id, version)
    )
  `);

  await client.query(`
    CREATE TABLE wiki_source_assessments (
      document_id TEXT, version TEXT, content_sha256 TEXT, disposition TEXT, note TEXT, assessed_at TEXT
    );
    CREATE TABLE wiki_auto_reviews (
      page_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('blocked', 'published', 'checking')),
      question TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
}

async function withIsolatedSchema(fn: (client: Client) => Promise<void>): Promise<void> {
  if (!rawTestUrl) {
    throw new Error('WORKBENCH_PG_TEST_URL is required.');
  }
  const safeUrl = assertSafePgTestUrl(rawTestUrl);
  const client = new Client({ connectionString: safeUrl });
  await client.connect();

  let inTransaction = false;
  try {
    const serverCheck = await client.query<{ db: string; server_addr: string | null }>(
      'SELECT current_database() AS db, host(inet_server_addr()) AS server_addr',
    );
    const meta = serverCheck.rows[0];
    if (!meta || meta.db !== 'leader_pg_test') {
      throw new Error(`Refusing to write to database ${String(meta?.db)}; expected leader_pg_test.`);
    }
    if (!isLoopbackAddr(meta.server_addr)) {
      throw new Error(`Refusing to write to non-loopback PostgreSQL host: ${String(meta.server_addr)}`);
    }

    const schemaName = `leader_test_search_${randomUUID().replace(/-/g, '')}`;
    await client.query('BEGIN');
    inTransaction = true;
    await client.query(`CREATE SCHEMA "${schemaName}"`);
    await client.query(`SET LOCAL search_path TO "${schemaName}"`);
    await createMinimalTables(client);

    await fn(client);
  } finally {
    try {
      if (inTransaction) {
        await client.query('ROLLBACK');
      }
    } finally {
      await client.end();
    }
  }
}

interface DocSeed {
  documentId: string;
  version: string;
  title: string;
  source?: string;
  status?: 'sample' | 'reviewed';
  scopeJson?: string | null;
  ownerSession?: string | null;
  active?: number;
  withdrawn?: number;
  category?: 'policy' | 'leader_script';
}

async function insertDoc(client: Client, doc: DocSeed): Promise<void> {
  await client.query(
    `
    INSERT INTO knowledge_documents (
      document_id, version, title, source, status, markdown,
      scope_json, owner_session, active, withdrawn, category
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    `,
    [
      doc.documentId,
      doc.version,
      doc.title,
      doc.source ?? '教务制度',
      doc.status ?? 'reviewed',
      ['---', 'id: ' + doc.documentId, 'version: ' + doc.version, 'title: ' + doc.title,
        'source: ' + (doc.source ?? '教务制度'), 'status: ' + (doc.status ?? 'reviewed'), '---'].join('\n'),
      doc.scopeJson ?? null,
      doc.ownerSession ?? null,
      doc.active ?? 1,
      doc.withdrawn ?? 0,
      doc.category ?? 'policy',
    ],
  );
}

interface PassageSeed {
  rowId: number | string;
  documentId: string;
  version: string;
  passageId: string;
  section: string;
  text: string;
}

async function insertPassage(client: Client, passage: PassageSeed): Promise<void> {
  await client.query(
    `
    INSERT INTO knowledge_passages (row_id, document_id, version, passage_id, section, text)
    VALUES ($1, $2, $3, $4, $5, $6)
    `,
    [
      passage.rowId,
      passage.documentId,
      passage.version,
      passage.passageId,
      passage.section,
      passage.text,
    ],
  );
  await client.query('UPDATE knowledge_documents SET markdown=markdown || $1 WHERE document_id=$2 AND version=$3',
    ['\n\n## ' + passage.section + '\n' + passage.text, passage.documentId, passage.version]);
}

interface WikiSeed {
  pageId: string;
  currentVersion: number | null;
  latestVersion?: number;
  versions: Array<{
    version: number;
    title: string;
    kind: 'source' | 'scenario' | 'policy' | 'strategy' | 'workflow';
    body: string;
    aliases: string[];
    sources: Array<{ position: number; documentId: string; sourceVersion: string; passageId: string }>;
    links?: Array<{ position: number; targetPageId: string }>;
  }>;
  autoReviewState?: 'blocked' | 'published' | 'checking';
}

async function insertWiki(client: Client, wiki: WikiSeed): Promise<void> {
  const now = '2026-12-17T00:00:00.000Z';
  const latest = wiki.latestVersion ?? Math.max(...wiki.versions.map((v) => v.version), 0);
  await client.query(
    `INSERT INTO wiki_pages (page_id, current_version, latest_version, updated_at) VALUES ($1, $2, $3, $4)`,
    [wiki.pageId, wiki.currentVersion, latest, now],
  );

  for (const version of wiki.versions) {
    await client.query(
      `
      INSERT INTO wiki_page_versions (
        page_id, version, title, kind, body, aliases_json, created_at, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'tester')
      `,
      [
        wiki.pageId,
        version.version,
        version.title,
        version.kind,
        version.body,
        JSON.stringify(version.aliases),
        now,
      ],
    );
    for (const src of version.sources) {
      await client.query(
        `
        INSERT INTO wiki_sources (page_id, version, position, document_id, source_version, passage_id)
        VALUES ($1, $2, $3, $4, $5, $6)
        `,
        [wiki.pageId, version.version, src.position, src.documentId, src.sourceVersion, src.passageId],
      );
    }
    for (const link of version.links ?? []) {
      await client.query(
        `
        INSERT INTO wiki_links (page_id, version, position, target_page_id)
        VALUES ($1, $2, $3, $4)
        `,
        [wiki.pageId, version.version, link.position, link.targetPageId],
      );
    }
  }

  if (wiki.autoReviewState) {
    await client.query(
      `
      INSERT INTO wiki_auto_reviews (page_id, title, fingerprint, state, question, updated_at)
      VALUES ($1, $2, 'fp', $3, '', $4)
      `,
      [wiki.pageId, wiki.versions[0]?.title ?? wiki.pageId, wiki.autoReviewState, now],
    );
  }
}

describe('postgres search', { skip: skipReason }, () => {
  test('Chinese search ranks title/section/body 3/2/1, prioritizes policy over leader_script, preserves status/visibility, and leaks no internals', async () => {
    await withIsolatedSchema(async (client) => {
      await insertDoc(client, {
        documentId: 'doc-body',
        version: '1',
        title: '常规管理手册',
        status: 'reviewed',
        category: 'policy',
      });
      await insertPassage(client, {
        rowId: 10,
        documentId: 'doc-body',
        version: '1',
        passageId: 'p1',
        section: '日常说明',
        text: '家长申请试听课需要提前二十四小时登记学员信息。',
      });

      await insertDoc(client, {
        documentId: 'doc-section',
        version: '1',
        title: '常规管理手册二',
        status: 'sample',
        category: 'policy',
      });
      await insertPassage(client, {
        rowId: 11,
        documentId: 'doc-section',
        version: '1',
        passageId: 'p1',
        section: '试听课预约流程',
        text: '顾问在系统填写预约表并确认时间。',
      });

      await insertDoc(client, {
        documentId: 'doc-title',
        version: '1',
        title: '试听课预约规范',
        status: 'reviewed',
        category: 'policy',
      });
      await insertPassage(client, {
        rowId: 12,
        documentId: 'doc-title',
        version: '1',
        passageId: 'p1',
        section: '总则',
        text: '每位新学员可安排一次体验安排并由教务登记。',
      });

      await insertDoc(client, {
        documentId: 'script-team',
        version: '1',
        title: '试听课沟通话术',
        status: 'reviewed',
        category: 'leader_script',
      });
      await insertPassage(client, {
        rowId: 5,
        documentId: 'script-team',
        version: '1',
        passageId: 'p1',
        section: '试听课邀约',
        text: '您好，我们为您安排了试听课，请提前十分钟到场。',
      });

      await rebuildSearchIndexes(client);

      const hits = await searchKnowledge(client, '试听课');
      assert.deepEqual(
        hits.map((h) => h.documentId),
        ['doc-title', 'doc-section', 'doc-body', 'script-team'],
      );
      assert.equal(hits[0]?.status, 'reviewed');
      assert.equal(hits[0]?.visibility, undefined);
      assert.equal(hits[1]?.status, 'sample');
      assert.equal(hits[3]?.visibility, 'team');

      for (const hit of hits) {
        assert.equal('row_id' in hit, false);
        assert.equal('scope_json' in hit, false);
        assert.equal('owner_session' in hit, false);
        assert.equal('search_vector' in hit, false);
      }
    });
  });

  test('owner isolation, document versions, scope filtering, and boilerplate exclusion before limit 6', async () => {
    await withIsolatedSchema(async (client) => {
      // Versioned doc: v1 inactive, v2 active
      await insertDoc(client, {
        documentId: 'doc-ver',
        version: '1',
        title: '退费标准旧版',
        active: 0,
      });
      await insertPassage(client, {
        rowId: 1,
        documentId: 'doc-ver',
        version: '1',
        passageId: 'p1',
        section: '退费规则',
        text: '旧版退费需要扣除百分之三十手续费。',
      });
      await insertDoc(client, {
        documentId: 'doc-ver',
        version: '2',
        title: '退费标准新版',
        active: 1,
      });
      await insertPassage(client, {
        rowId: 2,
        documentId: 'doc-ver',
        version: '2',
        passageId: 'p1',
        section: '退费规则',
        text: '新版退费按剩余课时比例核算并在七个工作日内原路退回。',
      });

      // Owner-isolated personal docs
      await insertDoc(client, {
        documentId: 'personal-a',
        version: '1',
        title: '退费个人笔记A',
        status: 'sample',
        ownerSession: 'owner-a',
      });
      await insertPassage(client, {
        rowId: 3,
        documentId: 'personal-a',
        version: '1',
        passageId: 'p1',
        section: '备注',
        text: '个人退费核对清单包含合同号和收据截图。',
      });
      await insertDoc(client, {
        documentId: 'personal-b',
        version: '1',
        title: '退费个人笔记B',
        status: 'sample',
        ownerSession: 'owner-b',
      });
      await insertPassage(client, {
        rowId: 4,
        documentId: 'personal-b',
        version: '1',
        passageId: 'p1',
        section: '备注',
        text: '另一位老师的退费核对清单不可跨账号检索。',
      });

      // Scope-restricted docs
      await insertDoc(client, {
        documentId: 'doc-pudong-online',
        version: '1',
        title: '退费线上说明',
        scopeJson: JSON.stringify({ campus: { kind: 'specific', names: ['浦东'] }, format: 'online' }),
      });
      await insertPassage(client, {
        rowId: 5,
        documentId: 'doc-pudong-online',
        version: '1',
        passageId: 'p1',
        section: '线上退费',
        text: '浦东校区线上班退费请通过教务小程序提交审批。',
      });
      await insertDoc(client, {
        documentId: 'doc-xuhui-offline',
        version: '1',
        title: '退费线下说明',
        scopeJson: JSON.stringify({ campus: { kind: 'specific', names: ['徐汇'] }, format: 'offline' }),
      });
      await insertPassage(client, {
        rowId: 6,
        documentId: 'doc-xuhui-offline',
        version: '1',
        passageId: 'p1',
        section: '线下退费',
        text: '徐汇校区线下班退费需在前台签字确认。',
      });

      // Boilerplate shells (ranked high by title) + 6 real usable passages for limit check
      for (let i = 1; i <= 4; i += 1) {
        await insertDoc(client, {
          documentId: `shell-${i}`,
          version: '1',
          title: '插班测评标准细则',
        });
        await insertPassage(client, {
          rowId: 100 + i,
          documentId: `shell-${i}`,
          version: '1',
          passageId: 'p1',
          section: '插班测评',
          text: i % 2 === 0 ? '# 插班测评\n详见如下' : '待补充',
        });
      }
      for (let i = 1; i <= 7; i += 1) {
        await insertDoc(client, {
          documentId: `usable-${i}`,
          version: '1',
          title: `教学安排第${i}条`,
        });
        await insertPassage(client, {
          rowId: 200 + i,
          documentId: `usable-${i}`,
          version: '1',
          passageId: 'p1',
          section: '说明',
          text: `学员申请插班测评需提前预约并通过第${i}项基础评估。`,
        });
      }

      await rebuildSearchIndexes(client);

      // Owner isolation + active version only
      const ownerAHits = await searchKnowledge(client, '退费', {}, 'owner-a');
      const ownerAIds = ownerAHits.map((h) => `${h.documentId}@${h.version}`);
      assert.ok(ownerAIds.includes('doc-ver@2'));
      assert.equal(ownerAIds.includes('doc-ver@1'), false);
      assert.ok(ownerAIds.includes('personal-a@1'));
      assert.equal(ownerAIds.includes('personal-b@1'), false);
      assert.equal(ownerAHits.find((h) => h.documentId === 'personal-a')?.visibility, 'personal');

      const anonHits = await searchKnowledge(client, '退费');
      assert.equal(anonHits.some((h) => h.documentId.startsWith('personal-')), false);

      // Scope filtering
      const pudongOnline = await searchKnowledge(client, '退费', { campus: '浦东', format: 'online' });
      const pudongIds = pudongOnline.map((h) => h.documentId);
      assert.ok(pudongIds.includes('doc-pudong-online'));
      assert.ok(pudongIds.includes('doc-ver'));
      assert.equal(pudongIds.includes('doc-xuhui-offline'), false);

      // Boilerplate excluded BEFORE limit 6, tie-broken by row_id
      const usableHits = await searchKnowledge(client, '插班测评');
      assert.equal(usableHits.length, 6);
      assert.deepEqual(
        usableHits.map((h) => h.documentId),
        ['usable-1', 'usable-2', 'usable-3', 'usable-4', 'usable-5', 'usable-6'],
      );
    });
  });

  test('wiki exact alias/title priority, source/link hydration order, eligibility exclusions, withdrawn updates after index built, and two rebuilds', async () => {
    await withIsolatedSchema(async (client) => {
      // Valid shared reviewed policy sources
      await insertDoc(client, {
        documentId: 'pol-refund',
        version: '2',
        title: '正式退费制度',
        status: 'reviewed',
        scopeJson: JSON.stringify({ campus: { kind: 'all' }, format: 'any' }),
      });
      await insertPassage(client, {
        rowId: 1,
        documentId: 'pol-refund',
        version: '2',
        passageId: 'p1',
        section: '标准',
        text: '正式学员退费须提交书面申请并由校区负责人审核。',
      });
      await insertPassage(client, {
        rowId: 2,
        documentId: 'pol-refund',
        version: '2',
        passageId: 'p2',
        section: '时效',
        text: '财务审核通过后七个工作日内原路退回至原支付账户。',
      });

      // Scope-specific policy source
      await insertDoc(client, {
        documentId: 'pol-pudong',
        version: '1',
        title: '浦东退费补充制度',
        status: 'reviewed',
        scopeJson: JSON.stringify({ campus: { kind: 'specific', names: ['浦东'] }, format: 'offline' }),
      });
      await insertPassage(client, {
        rowId: 3,
        documentId: 'pol-pudong',
        version: '1',
        passageId: 'p1',
        section: '浦东规则',
        text: '浦东校区线下班退费须携带原收据到教务前台办理。',
      });

      // Invalid sources: stale (active=0), boilerplate, unreviewed sample, personal
      await insertDoc(client, {
        documentId: 'pol-stale',
        version: '1',
        title: '过期制度',
        status: 'reviewed',
        active: 0,
      });
      await insertPassage(client, {
        rowId: 4,
        documentId: 'pol-stale',
        version: '1',
        passageId: 'p1',
        section: '旧条款',
        text: '旧版本制度已被新版本替代不再执行。',
      });

      await insertDoc(client, {
        documentId: 'pol-shell',
        version: '1',
        title: '空壳制度',
        status: 'reviewed',
      });
      await insertPassage(client, {
        rowId: 5,
        documentId: 'pol-shell',
        version: '1',
        passageId: 'p1',
        section: '目录',
        text: '详见下节',
      });

      await insertDoc(client, {
        documentId: 'pol-personal',
        version: '1',
        title: '个人退费记录',
        status: 'reviewed',
        ownerSession: 'owner-x',
      });
      await insertPassage(client, {
        rowId: 6,
        documentId: 'pol-personal',
        version: '1',
        passageId: 'p1',
        section: '个人',
        text: '个人私有文档不可作为共享维基页面依据。',
      });

      // Wiki 1: exact alias match + multi-version (current=2) + out-of-order positions
      await insertWiki(client, {
        pageId: 'wiki-alias',
        currentVersion: 2,
        versions: [
          {
            version: 1,
            title: '旧版页面',
            kind: 'policy',
            body: '旧版退费内容不应返回。',
            aliases: ['旧别名'],
            sources: [{ position: 0, documentId: 'pol-refund', sourceVersion: '2', passageId: 'p1' }],
          },
          {
            version: 2,
            title: '学员费用结算说明',
            kind: 'policy',
            body: '办理结算与退还费用时按财务标准执行。',
            aliases: ['退费办理', '费用退还'],
            sources: [
              { position: 1, documentId: 'pol-refund', sourceVersion: '2', passageId: 'p2' },
              { position: 0, documentId: 'pol-refund', sourceVersion: '2', passageId: 'p1' },
            ],
            links: [
              { position: 1, targetPageId: 'wiki-link-b' },
              { position: 0, targetPageId: 'wiki-link-a' },
            ],
          },
        ],
        autoReviewState: 'published',
      });

      // Wiki 2: full-text heavy match (no exact title/alias match for "退费办理")
      await insertWiki(client, {
        pageId: 'wiki-fts',
        currentVersion: 1,
        versions: [
          {
            version: 1,
            title: '日常教务答疑',
            kind: 'workflow',
            body: '退费办理 退费办理 退费办理 流程说明，请核对合同与审批记录。',
            aliases: ['教务问答'],
            sources: [{ position: 0, documentId: 'pol-refund', sourceVersion: '2', passageId: 'p1' }],
          },
        ],
      });

      // Wiki 3: scope-specific wiki
      await insertWiki(client, {
        pageId: 'wiki-pudong',
        currentVersion: 1,
        versions: [
          {
            version: 1,
            title: '浦东退费办理窗口',
            kind: 'policy',
            body: '浦东线下退费办理请到前台核验。',
            aliases: [],
            sources: [{ position: 0, documentId: 'pol-pudong', sourceVersion: '1', passageId: 'p1' }],
          },
        ],
      });

      // Excluded wikis: auto-blocked, empty sources, stale source, boilerplate source, personal source
      await insertWiki(client, {
        pageId: 'wiki-blocked',
        currentVersion: 1,
        versions: [
          {
            version: 1,
            title: '退费办理',
            kind: 'policy',
            body: '自动审核拦截中的退费办理页面。',
            aliases: [],
            sources: [{ position: 0, documentId: 'pol-refund', sourceVersion: '2', passageId: 'p1' }],
          },
        ],
        autoReviewState: 'blocked',
      });
      await insertWiki(client, {
        pageId: 'wiki-nosrc',
        currentVersion: 1,
        versions: [
          {
            version: 1,
            title: '退费办理无来源',
            kind: 'workflow',
            body: '缺少原文来源的退费办理页面。',
            aliases: ['退费办理'],
            sources: [],
          },
        ],
      });
      await insertWiki(client, {
        pageId: 'wiki-stale',
        currentVersion: 1,
        versions: [
          {
            version: 1,
            title: '退费办理过期引用',
            kind: 'policy',
            body: '引用过期版本的退费办理页面。',
            aliases: [],
            sources: [{ position: 0, documentId: 'pol-stale', sourceVersion: '1', passageId: 'p1' }],
          },
        ],
      });
      await insertWiki(client, {
        pageId: 'wiki-shell',
        currentVersion: 1,
        versions: [
          {
            version: 1,
            title: '退费办理空壳引用',
            kind: 'policy',
            body: '引用空壳段落的退费办理页面。',
            aliases: [],
            sources: [{ position: 0, documentId: 'pol-shell', sourceVersion: '1', passageId: 'p1' }],
          },
        ],
      });
      await insertWiki(client, {
        pageId: 'wiki-personal',
        currentVersion: 1,
        versions: [
          {
            version: 1,
            title: '退费办理个人引用',
            kind: 'policy',
            body: '引用个人文档的退费办理页面。',
            aliases: [],
            sources: [{ position: 0, documentId: 'pol-personal', sourceVersion: '1', passageId: 'p1' }],
          },
        ],
      });

      // Two consecutive rebuilds must be idempotent
      await rebuildSearchIndexes(client);
      await rebuildSearchIndexes(client);

      const hits = await searchWiki(client, '退费办理', { campus: '徐汇', format: 'online' });
      assert.deepEqual(
        hits.map((p) => p.id),
        ['wiki-alias', 'wiki-fts'],
      );

      const first = hits[0];
      assert.ok(first);
      assert.equal(first.version, 2);
      assert.equal(typeof first.version, 'number');
      assert.deepEqual(first.sources, [
        { documentId: 'pol-refund', version: '2', passageId: 'p1' },
        { documentId: 'pol-refund', version: '2', passageId: 'p2' },
      ]);
      assert.deepEqual(first.links, ['wiki-link-a', 'wiki-link-b']);
      const exact = await searchWithWiki(client, '费用退还', { campus: '徐汇', format: 'online' });
      assert.deepEqual(exact.passages.slice(0, 2).map(p => [p.documentId, p.version, p.passageId]), [
        ['pol-refund', '2', 'p1'], ['pol-refund', '2', 'p2'],
      ]);
      assert.equal(exact.passages.filter(p => p.documentId === 'pol-refund').length, 2);
      assert.ok(exact.passages.every(p => p.documentId !== 'pol-personal'));
      assert.deepEqual(
        Object.keys(first).sort(),
        ['aliases', 'body', 'id', 'kind', 'links', 'sources', 'title', 'version'],
      );

      // Matching scope includes wiki-pudong
      const pudongHits = await searchWiki(client, '退费办理', { campus: '浦东', format: 'offline' });
      assert.ok(pudongHits.some((p) => p.id === 'wiki-pudong'));

      // Withdraw source document AFTER index built (without rebuilding indexes)
      await client.query(
        `UPDATE knowledge_documents SET active = 0, withdrawn = 1 WHERE document_id = 'pol-refund' AND version = '2'`,
      );
      const knowledgeAfterWithdraw = await searchKnowledge(client, '退费');
      const stale = await searchWithWiki(client, '费用退还', { campus: '徐汇', format: 'online' });
      assert.ok(stale.passages.every(p => p.documentId !== 'pol-refund'));
      assert.equal(knowledgeAfterWithdraw.some((p) => p.documentId === 'pol-refund'), false);

      const wikiAfterSourceWithdraw = await searchWiki(client, '退费办理', { campus: '浦东', format: 'offline' });
      assert.deepEqual(
        wikiAfterSourceWithdraw.map((p) => p.id),
        ['wiki-pudong'],
      );

      // Withdraw wiki page itself AFTER index built (without rebuilding indexes)
      await client.query(`UPDATE wiki_pages SET current_version = NULL WHERE page_id = 'wiki-pudong'`);
      const wikiAfterPageWithdraw = await searchWiki(client, '退费办理', { campus: '浦东', format: 'offline' });
      assert.deepEqual(wikiAfterPageWithdraw, []);
    });
  });

  test('handles >MAX_SAFE_INTEGER bigint row_id, >900-byte hashed tokens, and ignores stale wiki_search vectors after version switch', async () => {
    await withIsolatedSchema(async (client) => {
      const longToken = 'a'.repeat(950);

      await insertDoc(client, {
        documentId: 'doc-bigint',
        version: '1',
        title: '超大主键测试文档',
        status: 'reviewed',
      });
      await insertPassage(client, {
        rowId: '9223372036854775800',
        documentId: 'doc-bigint',
        version: '1',
        passageId: 'p1',
        section: '大整数编号',
        text: `支持超过安全整数上限的段落编号并可检索长词 ${longToken} 的正文内容。`,
      });

      await insertWiki(client, {
        pageId: 'wiki-switch',
        currentVersion: 1,
        versions: [
          {
            version: 1,
            title: '日常流程说明',
            kind: 'workflow',
            body: `第一版正文包含专属检索词 专项核验旧词 与超长词 ${longToken}。`,
            aliases: [],
            sources: [{ position: 0, documentId: 'doc-bigint', sourceVersion: '1', passageId: 'p1' }],
          },
          {
            version: 2,
            title: '日常流程说明',
            kind: 'workflow',
            body: '第二版正文已全面改写，仅保留新版归档指引。',
            aliases: [],
            sources: [{ position: 0, documentId: 'doc-bigint', sourceVersion: '1', passageId: 'p1' }],
          },
        ],
      });

      await rebuildSearchIndexes(client);

      const bigIntHits = await searchKnowledge(client, '大整数编号');
      assert.deepEqual(
        bigIntHits.map((h) => h.documentId),
        ['doc-bigint'],
      );

      const longTokenWikiHits = await searchWiki(client, longToken);
      assert.deepEqual(
        longTokenWikiHits.map((p) => p.id),
        ['wiki-switch'],
      );
      assert.equal(longTokenWikiHits[0]?.version, 1);

      // Switch current_version without rebuilding indexes: stale v1 FTS vector must not match v2
      await client.query(`UPDATE wiki_pages SET current_version = 2 WHERE page_id = 'wiki-switch'`);
      const staleFtsHits = await searchWiki(client, '专项核验旧词');
      assert.deepEqual(staleFtsHits, []);

      // Rebuilding indexes indexes v2 and makes v2 FTS searchable
      await rebuildSearchIndexes(client);
      const rebuiltV2Hits = await searchWiki(client, '新版归档指引');
      assert.deepEqual(
        rebuiltV2Hits.map((p) => ({ id: p.id, version: p.version })),
        [{ id: 'wiki-switch', version: 2 }],
      );
    });
  });
});
