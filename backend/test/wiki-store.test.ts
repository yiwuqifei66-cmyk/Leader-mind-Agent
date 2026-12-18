import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { RequestError } from '../src/contracts.js';
import { WikiStore, type WikiPage } from '../src/wiki-store.js';

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE knowledge_documents (
      document_id TEXT NOT NULL,
      version TEXT NOT NULL,
      active INTEGER NOT NULL,
      withdrawn INTEGER NOT NULL DEFAULT 0,
      owner_session TEXT,
      category TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '制度',
      source TEXT NOT NULL DEFAULT '合成测试',
      source_conversation_id TEXT,
      source_message_id TEXT,
      markdown TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'reviewed',
      PRIMARY KEY (document_id, version)
    );

    CREATE TABLE knowledge_passages (
      document_id TEXT NOT NULL,
      version TEXT NOT NULL,
      passage_id TEXT NOT NULL,
      section TEXT NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (document_id, version, passage_id)
    );
  `);
  return db;
}

function seedPassage(
  db: DatabaseSync,
  opts: {
    documentId: string;
    version: string;
    passageId: string;
    active?: number;
    withdrawn?: number;
    ownerSession?: string | null;
    category?: string;
    section?: string;
    text?: string;
  },
): void {
  db.prepare(
    `
    INSERT OR REPLACE INTO knowledge_documents (
      document_id, version, active, withdrawn, owner_session, category
    ) VALUES (?, ?, ?, ?, ?, ?)
    `,
  ).run(
    opts.documentId,
    opts.version,
    opts.active ?? 1,
    opts.withdrawn ?? 0,
    opts.ownerSession ?? null,
    opts.category ?? 'policy',
  );

  db.prepare(
    `
    INSERT OR REPLACE INTO knowledge_passages (
      document_id, version, passage_id, section, text
    ) VALUES (?, ?, ?, ?, ?)
    `,
  ).run(
    opts.documentId,
    opts.version,
    opts.passageId,
    opts.section ?? '第1节',
    opts.text ?? '正式制度正文内容',
  );
  const body = db.prepare('SELECT section,text FROM knowledge_passages WHERE document_id=? AND version=? ORDER BY passage_id')
    .all(opts.documentId, opts.version).map(row => '## ' + row.section + '\n' + row.text).join('\n\n');
  const markdown = ['---', 'id: ' + opts.documentId, 'version: ' + opts.version, 'title: 制度',
    'source: 合成测试', 'status: reviewed', '---', '', body].join('\n');
  db.prepare('UPDATE knowledge_documents SET markdown=? WHERE document_id=? AND version=?')
    .run(markdown, opts.documentId, opts.version);
}

function makePolicyPage(overrides: Partial<WikiPage> = {}): WikiPage {
  return {
    id: 'trial-class-policy',
    title: '试听课安排规则',
    kind: 'policy',
    body: '新生试听课需提前预约，并由教务审核排班。',
    aliases: ['试听课', '体验课规则'],
    links: ['onboarding-guide'],
    sources: [{ documentId: 'doc-policy-1', version: 'v1', passageId: 'p1' }],
    ...overrides,
  };
}

describe('WikiStore', () => {
  it('initializes additive tables idempotently and does not publish automatically', () => {
    const db = createTestDb();
    seedPassage(db, { documentId: 'doc-policy-1', version: 'v1', passageId: 'p1' });

    const store1 = new WikiStore(db);
    const store2 = new WikiStore(db);
    assert.ok(store1);

    const draft = store2.propose(makePolicyPage(), 'alice');
    assert.equal(draft.baseVersion, 0);
    assert.equal(draft.revision, 1);
    assert.equal(store2.drafts().length, 1);
    assert.equal(store2.pages().length, 0);
    assert.equal(store2.search('试听课').length, 0);
    assert.equal(store2.history('trial-class-policy').length, 0);
  });

  it('enforces idempotency for identical proposals and rejects differing pending proposals with 409', () => {
    const db = createTestDb();
    seedPassage(db, { documentId: 'doc-policy-1', version: 'v1', passageId: 'p1' });
    const store = new WikiStore(db);

    const page = makePolicyPage();
    const first = store.propose(page, 'alice');
    const second = store.propose({ ...page, title: '  试听课安排规则  ' }, 'bob');

    assert.equal(second.id, first.id);
    assert.equal(second.revision, first.revision);
    assert.equal(store.drafts().length, 1);
    assert.equal(store.logs().length, 1);

    assert.throws(
      () => store.propose(makePolicyPage({ body: '修改后的不同内容' }), 'bob'),
      (err: unknown) => {
        assert.ok(err instanceof RequestError);
        assert.equal(err.statusCode, 409);
        return true;
      },
    );
  });

  it('supports edit, approve, reject, and prevents lost updates via revision and baseVersion', () => {
    const db = createTestDb();
    seedPassage(db, { documentId: 'doc-policy-1', version: 'v1', passageId: 'p1' });
    const store = new WikiStore(db);

    const d1 = store.propose(makePolicyPage(), 'alice');
    const d1Edited = store.edit(
      d1.id,
      d1.revision,
      makePolicyPage({ body: '更新后的试听课规则正文，包含 English approval keyword。' }),
      'alice',
    );
    assert.equal(d1Edited.revision, 2);

    assert.throws(
      () => store.edit(d1.id, 1, makePolicyPage({ body: '过期修订' }), 'bob'),
      (err: unknown) => err instanceof RequestError && err.statusCode === 409,
    );

    assert.throws(
      () => store.approve(d1.id, 1, 'reviewer'),
      (err: unknown) => err instanceof RequestError && err.statusCode === 409,
    );

    store.approve(d1.id, d1Edited.revision, 'reviewer');
    assert.equal(store.drafts().length, 0);

    const published = store.pages();
    assert.equal(published.length, 1);
    assert.equal(published[0]?.version, 1);
    assert.equal(published[0]?.stale, false);

    const d2 = store.propose(makePolicyPage({ body: '准备被驳回的草稿' }), 'alice');
    assert.equal(d2.baseVersion, 1);
    store.reject(d2.id, d2.revision, 'reviewer');
    assert.equal(store.drafts().length, 0);

    const d3 = store.propose(makePolicyPage({ body: '撤回前的待审草稿' }), 'alice');
    assert.equal(d3.baseVersion, 1);

    store.withdraw('trial-class-policy', 1, 'admin');
    assert.throws(
      () => store.approve(d3.id, d3.revision, 'reviewer'),
      (err: unknown) => err instanceof RequestError && err.statusCode === 409,
    );
  });

  it('never reuses version numbers after withdraw and preserves immutable history', () => {
    const db = createTestDb();
    seedPassage(db, { documentId: 'doc-policy-1', version: 'v1', passageId: 'p1' });
    const store = new WikiStore(db);

    const d1 = store.propose(makePolicyPage({ body: '第一版正文' }), 'alice');
    store.approve(d1.id, d1.revision, 'reviewer');

    assert.throws(
      () => store.withdraw('trial-class-policy', 99, 'admin'),
      (err: unknown) => err instanceof RequestError && err.statusCode === 409,
    );

    store.withdraw('trial-class-policy', 1, 'admin');
    assert.equal(store.pages().length, 0);
    assert.equal(store.search('试听课').length, 0);
    assert.equal(store.history('trial-class-policy').length, 1);
    assert.equal(store.history('trial-class-policy')[0]?.version, 1);

    const d2 = store.propose(makePolicyPage({ body: '重新发布的新版正文' }), 'alice');
    assert.equal(d2.baseVersion, 0);
    store.approve(d2.id, d2.revision, 'reviewer');

    const pages = store.pages();
    assert.equal(pages.length, 1);
    assert.equal(pages[0]?.version, 2);

    const hist = store.history('trial-class-policy');
    assert.equal(hist.length, 2);
    assert.equal(hist[0]?.version, 2);
    assert.equal(hist[0]?.body, '重新发布的新版正文');
    assert.equal(hist[1]?.version, 1);
    assert.equal(hist[1]?.body, '第一版正文');
  });

  it('validates sources against active non-withdrawn shared policy passages and marks stale pages', () => {
    const db = createTestDb();
    seedPassage(db, { documentId: 'doc-ok', version: 'v1', passageId: 'p1', category: 'policy' });
    seedPassage(db, {
      documentId: 'doc-inactive',
      version: 'v1',
      passageId: 'p1',
      active: 0,
      category: 'policy',
    });
    seedPassage(db, {
      documentId: 'doc-withdrawn',
      version: 'v1',
      passageId: 'p1',
      withdrawn: 1,
      category: 'policy',
    });
    seedPassage(db, {
      documentId: 'doc-personal',
      version: 'v1',
      passageId: 'p1',
      ownerSession: 'session-u1',
      category: 'policy',
    });
    seedPassage(db, {
      documentId: 'doc-script',
      version: 'v1',
      passageId: 'p1',
      category: 'script',
    });

    const store = new WikiStore(db);

    for (const badDocId of ['doc-missing', 'doc-inactive', 'doc-withdrawn', 'doc-personal', 'doc-script']) {
      assert.throws(
        () =>
          store.propose(
            makePolicyPage({
              id: `bad-${badDocId}`,
              sources: [{ documentId: badDocId, version: 'v1', passageId: 'p1' }],
            }),
            'alice',
          ),
        (err: unknown) => err instanceof RequestError && err.statusCode === 400,
      );
    }

    const emptyPolicyDraft = store.propose(
      makePolicyPage({ id: 'empty-policy', kind: 'policy', sources: [] }),
      'alice',
    );
    assert.throws(
      () => store.approve(emptyPolicyDraft.id, emptyPolicyDraft.revision, 'reviewer'),
      (err: unknown) => err instanceof RequestError && err.statusCode === 400,
    );

    const emptySourceDraft = store.propose(
      makePolicyPage({ id: 'empty-source', kind: 'source', sources: [] }),
      'alice',
    );
    assert.throws(
      () => store.approve(emptySourceDraft.id, emptySourceDraft.revision, 'reviewer'),
      (err: unknown) => err instanceof RequestError && err.statusCode === 400,
    );

    const strategyDraft = store.propose(
      makePolicyPage({ id: 'empty-strategy', kind: 'strategy', sources: [] }),
      'alice',
    );
    assert.throws(() => store.approve(strategyDraft.id, strategyDraft.revision, 'reviewer'),
      (err: unknown) => err instanceof RequestError && err.code === 'WIKI_TRACE_INVALID');

    const scenarioDraft = store.propose(
      makePolicyPage({ id: 'empty-scenario', kind: 'scenario', sources: [] }),
      'alice',
    );
    assert.throws(() => store.approve(scenarioDraft.id, scenarioDraft.revision, 'reviewer'),
      (err: unknown) => err instanceof RequestError && err.code === 'WIKI_TRACE_INVALID');

    const policyDraft = store.propose(
      makePolicyPage({
        id: 'valid-policy',
        kind: 'policy',
        sources: [{ documentId: 'doc-ok', version: 'v1', passageId: 'p1' }],
      }),
      'alice',
    );
    store.approve(policyDraft.id, policyDraft.revision, 'reviewer');

    assert.equal(store.pages().find((p) => p.id === 'valid-policy')?.stale, false);

    db.prepare(`UPDATE knowledge_documents SET active = 0 WHERE document_id = ?`).run('doc-ok');

    assert.equal(store.pages().find((p) => p.id === 'valid-policy')?.stale, true);
    assert.ok(!store.pages().some(p => p.id === 'empty-strategy' || p.id === 'empty-scenario'));
  });

  it('validates ids, self links, dangling links, source count cap, and records logs', () => {
    const db = createTestDb();
    seedPassage(db, { documentId: 'doc-1', version: 'v1', passageId: 'p1' });
    const store = new WikiStore(db);

    assert.throws(
      () => store.propose(makePolicyPage({ id: '-bad id!' }), 'alice'),
      (err: unknown) => err instanceof RequestError && err.statusCode === 400,
    );

    assert.throws(
      () => store.propose(makePolicyPage({ id: 'self-page', links: ['self-page'] }), 'alice'),
      (err: unknown) => err instanceof RequestError && err.statusCode === 400,
    );

    const tooManySources = Array.from({ length: 129 }, (_, idx) => ({
      documentId: 'doc-1',
      version: 'v1',
      passageId: `p${idx}`,
    }));
    assert.throws(
      () => store.propose(makePolicyPage({ sources: tooManySources }), 'alice'),
      (err: unknown) => err instanceof RequestError && err.statusCode === 400,
    );

    const danglingDraft = store.propose(
      makePolicyPage({
        id: 'with-dangling',
        kind: 'scenario',
        links: ['future-page-not-created-yet'],
        sources: [{ documentId: 'doc-1', version: 'v1', passageId: 'p1' }],
      }),
      'alice',
    );
    store.approve(danglingDraft.id, danglingDraft.revision, 'reviewer');

    const saved = store.pages().find((p) => p.id === 'with-dangling');
    assert.deepEqual(saved?.links, ['future-page-not-created-yet']);

    const actions = store.logs().map((l) => l.action);
    assert.deepEqual(actions, ['approve', 'propose']);
  });

  it('searches current published pages with Chinese title/alias substring matching, FTS5 body search, and cap 6', () => {
    const db = createTestDb();
    const store = new WikiStore(db);

    seedPassage(db, makePolicyPage().sources[0]!);
    for (let i = 1; i <= 8; i += 1) {
      const draft = store.propose(
        {
          id: `guide-${i}`,
          title: `通用带教手册${i}`,
          kind: 'strategy',
          body: `包含共享关键词 onboarding_token 的第 ${i} 篇说明文档。`,
          aliases: [`带教${i}`],
          links: [],
          sources: makePolicyPage().sources,
        },
        'alice',
      );
      store.approve(draft.id, draft.revision, 'reviewer');
    }

    const cnDraft = store.propose(
      {
        id: 'refund-flow',
        title: '退费审批说明',
        kind: 'scenario',
        body: '处理学员申请退费时的沟通步骤。',
        aliases: ['退费规则', '退款流程'],
        links: [],
        sources: makePolicyPage().sources,
      },
      'alice',
    );
    store.approve(cnDraft.id, cnDraft.revision, 'reviewer');

    store.propose(
      {
        id: 'unpublished-draft',
        title: '未发布草稿',
        kind: 'scenario',
        body: '包含 onboarding_token 但不应出现在检索结果中。',
        aliases: ['退费规则'],
        links: [],
        sources: [],
      },
      'alice',
    );

    const cnHits = store.search('请问学员退款流程怎么办理？');
    assert.equal(cnHits.length, 1);
    assert.equal(cnHits[0]?.id, 'refund-flow');

    const ftsHits = store.search('onboarding_token');
    assert.equal(ftsHits.length, 6);
    assert.ok(ftsHits.every((p) => p.id !== 'unpublished-draft'));
  });
});
