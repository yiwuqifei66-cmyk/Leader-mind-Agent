import { isNumberedPolicy, policyMarkerIssue } from './policy-markers.js';
import { ensureWikiTraceSchema, isWikiTraceVerified, pinWikiTrace } from './wiki-trace.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { RequestError } from './contracts.js';
import { writeTransaction } from './database.js';
import { tokenize } from './knowledge.js';
import { isStructuredScenarioId, validateStructuredScenarioPage } from './wiki-scenario.js';

export type WikiSource = { documentId: string; version: string; passageId: string };
export type WikiPage = {
  id: string;
  title: string;
  kind: 'source' | 'scenario' | 'policy' | 'strategy' | 'workflow';
  body: string;
  aliases: string[];
  links: string[];
  sources: WikiSource[];
};
export type WikiDraft = {
  id: string;
  page: WikiPage;
  baseVersion: number;
  revision: number;
};

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
const VALID_KINDS = new Set<WikiPage['kind']>([
  'source',
  'scenario',
  'policy',
  'strategy',
  'workflow',
]);
const SOURCE_REQUIRED_KINDS = new Set<WikiPage['kind']>(['policy', 'source']);

const MAX_ACTOR_LENGTH = 100;
const MAX_TITLE_LENGTH = 200;
const MAX_BODY_LENGTH = 65_536;
const MAX_ALIAS_COUNT = 32;
const MAX_ALIAS_LENGTH = 100;
const MAX_LINK_COUNT = 128;
const MAX_SOURCE_COUNT = 128;
const MAX_SOURCE_FIELD_LENGTH = 200;
const MAX_QUERY_LENGTH = 1_000;
const MAX_SEARCH_RESULTS = 6;

interface WikiPageRow {
  page_id: string;
  current_version: number | null;
  latest_version: number;
  updated_at: string;
}

interface WikiVersionRow {
  page_id: string;
  version: number;
  title: string;
  kind: WikiPage['kind'];
  body: string;
  aliases_json: string;
}

interface WikiSourceRow {
  document_id: string;
  source_version: string;
  passage_id: string;
}

interface WikiLinkRow {
  target_page_id: string;
}

interface WikiChangeRequestRow {
  id: string;
  page_id: string;
  status: string;
  base_version: number;
  revision: number;
  payload_json: string;
  canonical_json: string;
}

interface WikiLogRow {
  action: string;
  actor: string;
  page_id: string;
  at: string;
}

interface SearchIdRow {
  page_id: string;
}

interface ExistsRow {
  ok: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateSafeId(value: unknown, code: string, label: string): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value)) {
    throw new RequestError(
      400,
      code,
      `${label}格式无效，仅允许字母、数字及 ._-，且长度需在 1 到 100 之间。`,
    );
  }
  return value;
}

function validateActor(actor: unknown): string {
  if (typeof actor !== 'string') {
    throw new RequestError(400, 'INVALID_ACTOR', '操作人必须是字符串。');
  }
  const trimmed = actor.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ACTOR_LENGTH) {
    throw new RequestError(
      400,
      'INVALID_ACTOR',
      `操作人不能为空且长度不能超过 ${MAX_ACTOR_LENGTH} 个字符。`,
    );
  }
  return trimmed;
}

function validateDraftId(draftId: unknown): string {
  if (typeof draftId !== 'string') {
    throw new RequestError(400, 'INVALID_DRAFT_ID', '草稿 ID 必须是字符串。');
  }
  const trimmed = draftId.trim();
  if (trimmed.length === 0 || trimmed.length > 100) {
    throw new RequestError(400, 'INVALID_DRAFT_ID', '草稿 ID 无效。');
  }
  return trimmed;
}

function validatePositiveInt(value: unknown, code: string, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RequestError(400, code, `${label}必须是正整数。`);
  }
  return value;
}

function validateSourceField(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new RequestError(400, 'INVALID_SOURCE', `来源${label}必须是字符串。`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SOURCE_FIELD_LENGTH) {
    throw new RequestError(
      400,
      'INVALID_SOURCE',
      `来源${label}不能为空且长度不能超过 ${MAX_SOURCE_FIELD_LENGTH} 个字符。`,
    );
  }
  return trimmed;
}

function normalizeAndValidatePage(input: unknown): WikiPage {
  if (!isPlainObject(input)) {
    throw new RequestError(400, 'INVALID_PAGE', '页面内容必须是对象。');
  }

  const id = validateSafeId(input.id, 'INVALID_PAGE_ID', '页面 ID');

  if (typeof input.title !== 'string') {
    throw new RequestError(400, 'INVALID_TITLE', '页面标题必须是字符串。');
  }
  const title = input.title.trim();
  if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
    throw new RequestError(
      400,
      'INVALID_TITLE',
      `页面标题不能为空且长度不能超过 ${MAX_TITLE_LENGTH} 个字符。`,
    );
  }

  if (typeof input.kind !== 'string' || !VALID_KINDS.has(input.kind as WikiPage['kind'])) {
    throw new RequestError(400, 'INVALID_KIND', '页面类型无效。');
  }
  const kind = input.kind as WikiPage['kind'];

  if (typeof input.body !== 'string') {
    throw new RequestError(400, 'INVALID_BODY', '页面正文必须是字符串。');
  }
  const body = input.body.trim();
  if (body.length === 0 || body.length > MAX_BODY_LENGTH) {
    throw new RequestError(
      400,
      'INVALID_BODY',
      `页面正文不能为空且长度不能超过 ${MAX_BODY_LENGTH} 个字符。`,
    );
  }

  if (!Array.isArray(input.aliases)) {
    throw new RequestError(400, 'INVALID_ALIASES', '页面别名必须是数组。');
  }
  if (input.aliases.length > MAX_ALIAS_COUNT) {
    throw new RequestError(
      400,
      'TOO_MANY_ALIASES',
      `页面别名数量不能超过 ${MAX_ALIAS_COUNT} 个。`,
    );
  }
  const aliases: string[] = [];
  const seenAliases = new Set<string>();
  for (const rawAlias of input.aliases) {
    if (typeof rawAlias !== 'string') {
      throw new RequestError(400, 'INVALID_ALIASES', '页面别名每一项都必须是字符串。');
    }
    const alias = rawAlias.trim();
    if (alias.length === 0 || alias.length > MAX_ALIAS_LENGTH) {
      throw new RequestError(
        400,
        'INVALID_ALIASES',
        `页面别名不能为空且长度不能超过 ${MAX_ALIAS_LENGTH} 个字符。`,
      );
    }
    if (!seenAliases.has(alias)) {
      seenAliases.add(alias);
      aliases.push(alias);
    }
  }

  if (!Array.isArray(input.links)) {
    throw new RequestError(400, 'INVALID_LINKS', '页面关联链接必须是数组。');
  }
  if (input.links.length > MAX_LINK_COUNT) {
    throw new RequestError(
      400,
      'TOO_MANY_LINKS',
      `页面关联链接数量不能超过 ${MAX_LINK_COUNT} 个。`,
    );
  }
  const links: string[] = [];
  const seenLinks = new Set<string>();
  for (const rawLink of input.links) {
    const link = validateSafeId(rawLink, 'INVALID_LINK', '关联页面 ID');
    if (link === id) {
      throw new RequestError(400, 'SELF_LINK_NOT_ALLOWED', '页面不能将自身作为关联链接。');
    }
    if (!seenLinks.has(link)) {
      seenLinks.add(link);
      links.push(link);
    }
  }

  if (!Array.isArray(input.sources)) {
    throw new RequestError(400, 'INVALID_SOURCES', '引用来源必须是数组。');
  }
  if (input.sources.length > MAX_SOURCE_COUNT) {
    throw new RequestError(
      400,
      'TOO_MANY_SOURCES',
      `引用来源数量不能超过 ${MAX_SOURCE_COUNT} 条。`,
    );
  }
  const sources: WikiSource[] = [];
  const seenSources = new Set<string>();
  for (const rawSource of input.sources) {
    if (!isPlainObject(rawSource)) {
      throw new RequestError(400, 'INVALID_SOURCE', '引用来源项必须是对象。');
    }
    const documentId = validateSourceField(rawSource.documentId, '文档 ID');
    const version = validateSourceField(rawSource.version, '版本号');
    const passageId = validateSourceField(rawSource.passageId, '片段 ID');
    const key = `${documentId}\0${version}\0${passageId}`;
    if (!seenSources.has(key)) {
      seenSources.add(key);
      sources.push({ documentId, version, passageId });
    }
  }

  return { id, title, kind, body, aliases, links, sources };
}

function checkPolicy(page: WikiPage, previous?: WikiPage) {
  const required = previous && isNumberedPolicy(previous);
  if (required && (page.kind !== previous.kind || JSON.stringify(page.sources) !== JSON.stringify(previous.sources))) {
    throw new RequestError(409, 'WIKI_CHANGED', '制度来源或顺序已变化，请重新建立条款与原文的对应关系。');
  }
  const issue = policyMarkerIssue(page, required);
  if (issue) throw new RequestError(400, 'INVALID_POLICY_MARKER', issue);
}

function canonicalizePage(page: WikiPage): string {
  return JSON.stringify({
    id: page.id,
    title: page.title,
    kind: page.kind,
    body: page.body,
    aliases: page.aliases,
    links: page.links,
    sources: page.sources.map((s) => ({
      documentId: s.documentId,
      version: s.version,
      passageId: s.passageId,
    })),
  });
}

function buildFtsQuery(rawQuery: string): string | null {
  const matches = tokenize(rawQuery);
  if (!matches || matches.length === 0) {
    return null;
  }
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const token of matches) {
    const normalized = token.trim();
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    tokens.push(`"${normalized.replace(/"/g, '""')}"`);
    if (tokens.length >= 16) {
      break;
    }
  }
  return tokens.length > 0 ? tokens.join(' OR ') : null;
}

export class WikiStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.initSchema();
    ensureWikiTraceSchema(db);
  }

  private initSchema(): void {
    writeTransaction(this.db, () => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wiki_pages (
          page_id TEXT PRIMARY KEY,
          current_version INTEGER,
          latest_version INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS wiki_page_versions (
          page_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          title TEXT NOT NULL,
          kind TEXT NOT NULL,
          body TEXT NOT NULL,
          aliases_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          created_by TEXT NOT NULL,
          PRIMARY KEY (page_id, version)
        );

        CREATE TABLE IF NOT EXISTS wiki_sources (
          page_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          position INTEGER NOT NULL,
          document_id TEXT NOT NULL,
          source_version TEXT NOT NULL,
          passage_id TEXT NOT NULL,
          PRIMARY KEY (page_id, version, position),
          FOREIGN KEY (page_id, version) REFERENCES wiki_page_versions(page_id, version)
        );

        CREATE INDEX IF NOT EXISTS idx_wiki_sources_ref
          ON wiki_sources(document_id, source_version, passage_id);

        CREATE TABLE IF NOT EXISTS wiki_links (
          page_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          position INTEGER NOT NULL,
          target_page_id TEXT NOT NULL,
          PRIMARY KEY (page_id, version, position),
          FOREIGN KEY (page_id, version) REFERENCES wiki_page_versions(page_id, version)
        );

        CREATE INDEX IF NOT EXISTS idx_wiki_links_target
          ON wiki_links(target_page_id);

        CREATE TABLE IF NOT EXISTS wiki_change_requests (
          id TEXT PRIMARY KEY,
          page_id TEXT NOT NULL,
          status TEXT NOT NULL,
          base_version INTEGER NOT NULL,
          revision INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          canonical_json TEXT NOT NULL,
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_wiki_change_requests_one_pending
          ON wiki_change_requests(page_id)
          WHERE status = 'pending';

        CREATE TABLE IF NOT EXISTS wiki_issues (
          id INTEGER PRIMARY KEY,
          page_id TEXT NOT NULL,
          message TEXT NOT NULL,
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          resolved_by TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS wiki_open_issue ON wiki_issues(page_id, message)
          WHERE resolved_at IS NULL;

        CREATE TABLE IF NOT EXISTS wiki_source_assessments (
          document_id TEXT NOT NULL,
          version TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          disposition TEXT NOT NULL CHECK (disposition IN ('reference','question')),
          note TEXT NOT NULL,
          assessed_at TEXT NOT NULL,
          PRIMARY KEY(document_id, version, content_sha256)
        );

        CREATE TABLE IF NOT EXISTS wiki_auto_reviews (
          page_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('blocked','published','checking')),
          question TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS wiki_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          action TEXT NOT NULL,
          actor TEXT NOT NULL,
          page_id TEXT NOT NULL,
          at TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS wiki_search USING fts5(
          page_id UNINDEXED,
          title,
          aliases,
          body,
          tokenize = 'unicode61'
        );
      `);
    });
  }

  private isSourceActiveSharedPolicy(source: WikiSource): boolean {
    const row = this.db
      .prepare(
        `
        SELECT 1 AS ok
        FROM knowledge_passages p
        JOIN knowledge_documents d
          ON d.document_id = p.document_id
         AND d.version = p.version
        WHERE p.document_id = ?
          AND p.version = ?
          AND p.passage_id = ?
          AND d.active = 1
          AND COALESCE(d.withdrawn, 0) = 0
          AND d.owner_session IS NULL
          AND d.category = 'policy'
        LIMIT 1
        `,
      )
      .get(source.documentId, source.version, source.passageId) as unknown as
      | ExistsRow
      | undefined;

    return row !== undefined;
  }

  private assertValidSources(sources: WikiSource[]): void {
    for (const [position, source] of sources.entries()) {
      if (!this.isSourceActiveSharedPolicy(source)) {
        throw new RequestError(
          400,
          'INVALID_SOURCE_PASSAGE',
          `[S${position + 1}] 引用来源不存在或不是现行有效的共享制度片段 ${source.documentId}@${source.version}#${source.passageId}。`,
        );
      }
    }
  }

  private recordLog(action: string, actor: string, pageId: string, at: string): void {
    this.db
      .prepare(
        `INSERT INTO wiki_logs (action, actor, page_id, at) VALUES (?, ?, ?, ?)`,
      )
      .run(action, actor, pageId, at);
  }

  private hydrateVersion(row: WikiVersionRow): WikiPage {
    const sourceRows = this.db
      .prepare(
        `
        SELECT document_id, source_version, passage_id
        FROM wiki_sources
        WHERE page_id = ? AND version = ?
        ORDER BY position ASC
        `,
      )
      .all(row.page_id, row.version) as unknown as WikiSourceRow[];

    const linkRows = this.db
      .prepare(
        `
        SELECT target_page_id
        FROM wiki_links
        WHERE page_id = ? AND version = ?
        ORDER BY position ASC
        `,
      )
      .all(row.page_id, row.version) as unknown as WikiLinkRow[];

    const aliases = JSON.parse(row.aliases_json) as string[];

    return {
      id: row.page_id,
      title: row.title,
      kind: row.kind,
      body: row.body,
      aliases,
      links: linkRows.map((l) => l.target_page_id),
      sources: sourceRows.map((s) => ({
        documentId: s.document_id,
        version: s.source_version,
        passageId: s.passage_id,
      })),
    };
  }

  recordIssues(issues: { pageId: string; message: string }[], actor: string, pageId?: string) {
    writeTransaction(this.db, () => {
      const now = new Date().toISOString()
      const insert = this.db.prepare('INSERT OR IGNORE INTO wiki_issues(page_id, message, created_at) VALUES (?, ?, ?)')
      for (const issue of issues) insert.run(issue.pageId, issue.message, now)
      this.recordLog(pageId ? 'suggest' : 'scan', actor, pageId ?? 'inventory', now)
    })
  }

  openIssues() {
    return this.db.prepare('SELECT id, page_id AS pageId, message FROM wiki_issues WHERE resolved_at IS NULL ORDER BY id DESC')
      .all() as unknown as { id: number; pageId: string; message: string }[]
  }

  resolveIssue(id: number, actor: string) {
    writeTransaction(this.db, () => {
      const now = new Date().toISOString()
      const row = this.db.prepare('UPDATE wiki_issues SET resolved_at = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL RETURNING page_id')
        .get(now, actor, id)
      if (!row) throw new RequestError(409, 'WIKI_CHANGED', '问题已处理，请刷新。')
      this.recordLog('resolve', actor, String(row.page_id), now)
    })
  }

  private autoBlocked(pageId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM wiki_auto_reviews WHERE page_id=? AND state!='published'").get(pageId);
  }

  current(pageId: string): (WikiPage & {version: number}) | null {
    const row = this.db
      .prepare(
        `
        SELECT v.page_id, v.version, v.title, v.kind, v.body, v.aliases_json
        FROM wiki_pages p
        JOIN wiki_page_versions v
          ON v.page_id = p.page_id
         AND v.version = p.current_version
        WHERE p.page_id = ?
          AND p.current_version IS NOT NULL
        `,
      )
      .get(pageId) as unknown as WikiVersionRow | undefined;

    if (!row) {
      return null;
    }
    const page = this.hydrateVersion(row);
    return !this.autoBlocked(pageId) && isWikiTraceVerified(this.db, page) && page.sources.every(source => this.isSourceActiveSharedPolicy(source))
      ? { ...page, version: row.version } : null;
  }

  findDraftOrHistoryState(pageId: string): { kind: 'none' } | { kind: 'pending'; draft: WikiDraft } | { kind: 'processed' } {
    const validPageId = validateSafeId(pageId, 'INVALID_PAGE_ID', '页面 ID');
    const pending = this.db
      .prepare(
        `
        SELECT id, page_id, status, base_version, revision, payload_json, canonical_json
        FROM wiki_change_requests
        WHERE page_id = ? AND status = 'pending'
        LIMIT 1
        `,
      )
      .get(validPageId) as unknown as WikiChangeRequestRow | undefined;

    if (pending) {
      return {
        kind: 'pending',
        draft: {
          id: pending.id,
          page: JSON.parse(pending.payload_json) as WikiPage,
          baseVersion: pending.base_version,
          revision: pending.revision,
        },
      };
    }

    const processed = this.db
      .prepare(
        `
        SELECT 1 AS ok
        FROM wiki_change_requests
        WHERE page_id = ? AND status <> 'pending'
        LIMIT 1
        `,
      )
      .get(validPageId) as unknown as ExistsRow | undefined;

    if (processed) {
      return { kind: 'processed' };
    }

    const pageRow = this.db
      .prepare(`SELECT 1 AS ok FROM wiki_pages WHERE page_id = ? AND latest_version > 0 LIMIT 1`)
      .get(validPageId) as unknown as ExistsRow | undefined;

    return pageRow ? { kind: 'processed' } : { kind: 'none' };
  }

  proposeScenario(page: WikiPage, actor: string, beforeWrite?: () => void): WikiDraft {
    const validActor = validateActor(actor);
    const validPage = normalizeAndValidatePage(page);
    const canonical = canonicalizePage(validPage);

    return writeTransaction(this.db, () => {
      const state = this.findDraftOrHistoryState(validPage.id);
      if (state.kind === 'pending') {
        return state.draft;
      }
      if (state.kind === 'processed') {
        throw new RequestError(
          409,
          'WIKI_SCENARIO_EXISTS',
          '该主题与所选原文组合已处理过（已发布、已驳回或已撤回），请从已发布页面创建修订稿或调整主题与原文范围。',
        );
      }

      beforeWrite?.();
      checkPolicy(validPage);
      this.assertValidSources(validPage.sources);
      if (isStructuredScenarioId(validPage.id)) {
        validateStructuredScenarioPage(this.db, validPage);
      }

      const draftId = randomUUID();
      const revision = 1;
      const now = new Date().toISOString();

      this.db
        .prepare(
          `
          INSERT INTO wiki_change_requests (
            id, page_id, status, base_version, revision,
            payload_json, canonical_json,
            created_by, updated_by, created_at, updated_at
          ) VALUES (?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          draftId,
          validPage.id,
          revision,
          canonical,
          canonical,
          validActor,
          validActor,
          now,
          now,
        );

      this.recordLog('propose', validActor, validPage.id, now);

      return {
        id: draftId,
        page: validPage,
        baseVersion: 0,
        revision,
      };
    });
  }

  propose(page: WikiPage, actor: string): WikiDraft {
    const validActor = validateActor(actor);
    const validPage = normalizeAndValidatePage(page);

    return writeTransaction(this.db, () => this.proposeValidatedInTransaction(validPage, validActor));
  }

  proposeInTransaction(page: WikiPage, actor: string): WikiDraft {
    if (!this.db.isTransaction) {
      throw new Error('WikiStore.proposeInTransaction requires an active SQLite transaction');
    }
    const validActor = validateActor(actor);
    const validPage = normalizeAndValidatePage(page);
    return this.proposeValidatedInTransaction(validPage, validActor);
  }

  private proposeValidatedInTransaction(validPage: WikiPage, validActor: string): WikiDraft {
    checkPolicy(validPage);
    const canonical = canonicalizePage(validPage);

    this.assertValidSources(validPage.sources);
    if (isStructuredScenarioId(validPage.id)) {
      validateStructuredScenarioPage(this.db, validPage);
    }

    const pending = this.db
      .prepare(
        `
        SELECT id, page_id, status, base_version, revision, payload_json, canonical_json
        FROM wiki_change_requests
        WHERE page_id = ? AND status = 'pending'
        LIMIT 1
        `,
      )
      .get(validPage.id) as unknown as WikiChangeRequestRow | undefined;

    if (pending) {
      if (pending.canonical_json === canonical) {
        return {
          id: pending.id,
          page: JSON.parse(pending.payload_json) as WikiPage,
          baseVersion: pending.base_version,
          revision: pending.revision,
        };
      }
      throw new RequestError(
        409,
        'PENDING_DRAFT_EXISTS',
        '该页面已存在不同的待审核草稿，请先编辑或处理现有草稿。',
      );
    }

    const pageRow = this.db
      .prepare(
        `SELECT page_id, current_version, latest_version, updated_at FROM wiki_pages WHERE page_id = ?`,
      )
      .get(validPage.id) as unknown as WikiPageRow | undefined;

    const baseVersion = pageRow?.current_version ?? 0;
    const draftId = randomUUID();
    const revision = 1;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `
        INSERT INTO wiki_change_requests (
          id, page_id, status, base_version, revision,
          payload_json, canonical_json,
          created_by, updated_by, created_at, updated_at
        ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        draftId,
        validPage.id,
        baseVersion,
        revision,
        canonical,
        canonical,
        validActor,
        validActor,
        now,
        now,
      );

    this.recordLog('propose', validActor, validPage.id, now);

    return {
      id: draftId,
      page: validPage,
      baseVersion,
      revision,
    };
  }

  // The automatic reviewer commits source rebinding, approval and its audit result together.
  private draftWrite<T>(write: () => T): T {
    return this.db.isTransaction ? write() : writeTransaction(this.db, write);
  }

  edit(draftId: string, revision: number, page: WikiPage, actor: string): WikiDraft {
    const validDraftId = validateDraftId(draftId);
    const validRevision = validatePositiveInt(revision, 'INVALID_REVISION', '草稿修订号');
    const validActor = validateActor(actor);
    const validPage = normalizeAndValidatePage(page);
    const canonical = canonicalizePage(validPage);

    return this.draftWrite(() => {
      const existing = this.db
        .prepare(
          `
          SELECT id, page_id, status, base_version, revision, payload_json, canonical_json
          FROM wiki_change_requests
          WHERE id = ?
          `,
        )
        .get(validDraftId) as unknown as WikiChangeRequestRow | undefined;

      if (!existing) {
        throw new RequestError(404, 'DRAFT_NOT_FOUND', '未找到指定的变更草稿。');
      }
      if (existing.status !== 'pending') {
        throw new RequestError(409, 'DRAFT_NOT_PENDING', '该草稿已处理，无法继续编辑。');
      }
      if (existing.page_id !== validPage.id) {
        throw new RequestError(400, 'PAGE_ID_MISMATCH', '编辑草稿时不允许修改页面 ID。');
      }
      if (existing.revision !== validRevision) {
        throw new RequestError(409, 'REVISION_CONFLICT', '草稿已被其他人更新，请刷新后重试。');
      }

      checkPolicy(validPage, normalizeAndValidatePage(JSON.parse(existing.payload_json)));
      this.assertValidSources(validPage.sources);
      if (isStructuredScenarioId(validPage.id)) {
        validateStructuredScenarioPage(this.db, validPage);
      }

      const nextRevision = existing.revision + 1;
      const now = new Date().toISOString();

      const updateResult = this.db
        .prepare(
          `
          UPDATE wiki_change_requests
          SET revision = ?, payload_json = ?, canonical_json = ?, updated_by = ?, updated_at = ?
          WHERE id = ? AND status = 'pending' AND revision = ?
          `,
        )
        .run(nextRevision, canonical, canonical, validActor, now, validDraftId, validRevision);

      if (Number(updateResult.changes) !== 1) {
        throw new RequestError(409, 'REVISION_CONFLICT', '草稿状态已变化，请刷新后重试。');
      }

      this.recordLog('edit', validActor, existing.page_id, now);

      return {
        id: existing.id,
        page: validPage,
        baseVersion: existing.base_version,
        revision: nextRevision,
      };
    });
  }

  approve(draftId: string, revision: number, actor: string): void {
    const validDraftId = validateDraftId(draftId);
    const validRevision = validatePositiveInt(revision, 'INVALID_REVISION', '草稿修订号');
    const validActor = validateActor(actor);

    this.draftWrite(() => {
      const existing = this.db
        .prepare(
          `
          SELECT id, page_id, status, base_version, revision, payload_json, canonical_json
          FROM wiki_change_requests
          WHERE id = ?
          `,
        )
        .get(validDraftId) as unknown as WikiChangeRequestRow | undefined;

      if (!existing) {
        throw new RequestError(404, 'DRAFT_NOT_FOUND', '未找到指定的变更草稿。');
      }
      if (existing.status !== 'pending') {
        throw new RequestError(409, 'DRAFT_NOT_PENDING', '该草稿已处理，无法重复审批。');
      }
      if (existing.revision !== validRevision) {
        throw new RequestError(409, 'REVISION_CONFLICT', '草稿修订号不匹配，请刷新后重新审批。');
      }

      const page = normalizeAndValidatePage(JSON.parse(existing.payload_json));

      checkPolicy(page);
      if (isNumberedPolicy(page) && existing.canonical_json !== canonicalizePage(page)) {
        throw new RequestError(409, 'WIKI_CHANGED', '草稿与保存时的来源或正文不一致，请重新核实。');
      }
      if (SOURCE_REQUIRED_KINDS.has(page.kind) && page.sources.length === 0) {
        throw new RequestError(
          400,
          'SOURCES_REQUIRED',
          '制度类与来源类页面发布时至少需要一条有效来源。',
        );
      }

      this.assertValidSources(page.sources);
      if (page.kind === 'policy' && page.sources.some(source => !this.db.prepare(
        "SELECT 1 FROM knowledge_documents WHERE document_id=? AND version=? AND status='reviewed'"
      ).get(source.documentId, source.version))) {
        throw new RequestError(409, 'WIKI_UNREVIEWED', '正式制度必须有已审核的原文。');
      }
      if (isStructuredScenarioId(page.id)) {
        validateStructuredScenarioPage(this.db, page);
      }

      pinWikiTrace(this.db, page);
      const pageRow = this.db
        .prepare(
          `SELECT page_id, current_version, latest_version, updated_at FROM wiki_pages WHERE page_id = ?`,
        )
        .get(page.id) as unknown as WikiPageRow | undefined;

      const currentVersion = pageRow?.current_version ?? 0;
      if (currentVersion !== existing.base_version) {
        throw new RequestError(
          409,
          'BASE_VERSION_CONFLICT',
          '页面当前发布版本已变更，无法审批过期草稿。',
        );
      }

      const nextVersion = (pageRow?.latest_version ?? 0) + 1;
      const now = new Date().toISOString();

      this.db
        .prepare(
          `
          INSERT INTO wiki_pages (page_id, current_version, latest_version, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(page_id) DO UPDATE SET
            current_version = excluded.current_version,
            latest_version = excluded.latest_version,
            updated_at = excluded.updated_at
          `,
        )
        .run(page.id, nextVersion, nextVersion, now);

      this.db
        .prepare(
          `
          INSERT INTO wiki_page_versions (
            page_id, version, title, kind, body, aliases_json, created_at, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          page.id,
          nextVersion,
          page.title,
          page.kind,
          page.body,
          JSON.stringify(page.aliases),
          now,
          validActor,
        );

      const insertSource = this.db.prepare(
        `
        INSERT INTO wiki_sources (
          page_id, version, position, document_id, source_version, passage_id
        ) VALUES (?, ?, ?, ?, ?, ?)
        `,
      );
      for (let i = 0; i < page.sources.length; i += 1) {
        const source = page.sources[i];
        if (!source) continue;
        insertSource.run(
          page.id,
          nextVersion,
          i,
          source.documentId,
          source.version,
          source.passageId,
        );
      }

      const insertLink = this.db.prepare(
        `
        INSERT INTO wiki_links (page_id, version, position, target_page_id)
        VALUES (?, ?, ?, ?)
        `,
      );
      for (let i = 0; i < page.links.length; i += 1) {
        const targetPageId = page.links[i];
        if (!targetPageId) continue;
        insertLink.run(page.id, nextVersion, i, targetPageId);
      }

      this.db.prepare(`DELETE FROM wiki_search WHERE page_id = ?`).run(page.id);
      this.db
        .prepare(
          `INSERT INTO wiki_search (page_id, title, aliases, body) VALUES (?, ?, ?, ?)`,
        )
        .run(page.id, tokenize(page.title).join(' '), tokenize(page.aliases.join(' ')).join(' '), tokenize(page.body).join(' '));

      const updateDraft = this.db
        .prepare(
          `
          UPDATE wiki_change_requests
          SET status = 'approved', updated_by = ?, updated_at = ?
          WHERE id = ? AND status = 'pending' AND revision = ?
          `,
        )
        .run(validActor, now, validDraftId, validRevision);

      if (Number(updateDraft.changes) !== 1) {
        throw new RequestError(409, 'REVISION_CONFLICT', '草稿状态已变化，审批失败。');
      }

      this.db.prepare('DELETE FROM wiki_auto_reviews WHERE page_id=?').run(page.id);
      this.recordLog('approve', validActor, page.id, now);
    });
  }

  reject(draftId: string, revision: number, actor: string): void {
    const validDraftId = validateDraftId(draftId);
    const validRevision = validatePositiveInt(revision, 'INVALID_REVISION', '草稿修订号');
    const validActor = validateActor(actor);

    writeTransaction(this.db, () => {
      const existing = this.db
        .prepare(
          `
          SELECT id, page_id, status, base_version, revision, payload_json, canonical_json
          FROM wiki_change_requests
          WHERE id = ?
          `,
        )
        .get(validDraftId) as unknown as WikiChangeRequestRow | undefined;

      if (!existing) {
        throw new RequestError(404, 'DRAFT_NOT_FOUND', '未找到指定的变更草稿。');
      }
      if (existing.status !== 'pending') {
        throw new RequestError(409, 'DRAFT_NOT_PENDING', '该草稿已处理，无法驳回。');
      }
      if (existing.revision !== validRevision) {
        throw new RequestError(409, 'REVISION_CONFLICT', '草稿修订号不匹配，请刷新后重试。');
      }

      const now = new Date().toISOString();
      const updateResult = this.db
        .prepare(
          `
          UPDATE wiki_change_requests
          SET status = 'rejected', updated_by = ?, updated_at = ?
          WHERE id = ? AND status = 'pending' AND revision = ?
          `,
        )
        .run(validActor, now, validDraftId, validRevision);

      if (Number(updateResult.changes) !== 1) {
        throw new RequestError(409, 'REVISION_CONFLICT', '草稿状态已变化，驳回失败。');
      }

      this.db.prepare('DELETE FROM wiki_auto_reviews WHERE page_id=?').run(existing.page_id);
      this.recordLog('reject', validActor, existing.page_id, now);
    });
  }

  withdraw(pageId: string, version: number, actor: string): void {
    const validPageId = validateSafeId(pageId, 'INVALID_PAGE_ID', '页面 ID');
    const validVersion = validatePositiveInt(version, 'INVALID_VERSION', '页面版本号');
    const validActor = validateActor(actor);

    writeTransaction(this.db, () => {
      const pageRow = this.db
        .prepare(
          `SELECT page_id, current_version, latest_version, updated_at FROM wiki_pages WHERE page_id = ?`,
        )
        .get(validPageId) as unknown as WikiPageRow | undefined;

      if (!pageRow || pageRow.current_version === null) {
        throw new RequestError(404, 'PAGE_NOT_FOUND', '未找到当前已发布的页面。');
      }
      if (pageRow.current_version !== validVersion) {
        throw new RequestError(
          409,
          'VERSION_CONFLICT',
          '页面当前发布版本号不匹配，无法撤回。',
        );
      }

      const now = new Date().toISOString();
      const updateResult = this.db
        .prepare(
          `
          UPDATE wiki_pages
          SET current_version = NULL, updated_at = ?
          WHERE page_id = ? AND current_version = ?
          `,
        )
        .run(now, validPageId, validVersion);

      if (Number(updateResult.changes) !== 1) {
        throw new RequestError(409, 'VERSION_CONFLICT', '页面状态已变化，撤回失败。');
      }

      this.db.prepare(`DELETE FROM wiki_search WHERE page_id = ?`).run(validPageId);
      this.db.prepare('DELETE FROM wiki_auto_reviews WHERE page_id=?').run(validPageId);
      this.recordLog('withdraw', validActor, validPageId, now);
    });
  }

  drafts(): WikiDraft[] {
    const rows = this.db
      .prepare(
        `
        SELECT id, page_id, status, base_version, revision, payload_json, canonical_json
        FROM wiki_change_requests
        WHERE status = 'pending'
        ORDER BY created_at ASC, id ASC
        `,
      )
      .all() as unknown as WikiChangeRequestRow[];

    return rows.map((row) => ({
      id: row.id,
      page: JSON.parse(row.payload_json) as WikiPage,
      baseVersion: row.base_version,
      revision: row.revision,
    }));
  }

  pages(): Array<WikiPage & { version: number; stale: boolean }> {
    const rows = this.db
      .prepare(
        `
        SELECT v.page_id, v.version, v.title, v.kind, v.body, v.aliases_json
        FROM wiki_pages p
        JOIN wiki_page_versions v
          ON v.page_id = p.page_id
         AND v.version = p.current_version
        WHERE p.current_version IS NOT NULL
        ORDER BY v.page_id ASC
        `,
      )
      .all() as unknown as WikiVersionRow[];

    return rows.map((row) => {
      const page = this.hydrateVersion(row);
      const stale = this.autoBlocked(page.id) || !isWikiTraceVerified(this.db, page) || page.sources.some((source) => !this.isSourceActiveSharedPolicy(source));
      return {
        ...page,
        version: row.version,
        stale,
      };
    });
  }

  search(query: string): Array<WikiPage & { version: number }> {
    if (typeof query !== 'string') {
      throw new RequestError(400, 'INVALID_QUERY', '检索关键词必须是字符串。');
    }
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      return [];
    }
    if (trimmed.length > MAX_QUERY_LENGTH) {
      throw new RequestError(
        400,
        'QUERY_TOO_LONG',
        `检索关键词长度不能超过 ${MAX_QUERY_LENGTH} 个字符。`,
      );
    }

    const normalizedQuery = trimmed.toLowerCase();
    const publishedRows = this.db
      .prepare(
        `
        SELECT v.page_id, v.version, v.title, v.kind, v.body, v.aliases_json
        FROM wiki_pages p
        JOIN wiki_page_versions v
          ON v.page_id = p.page_id
         AND v.version = p.current_version
        WHERE p.current_version IS NOT NULL
        ORDER BY v.page_id ASC
        `,
      )
      .all() as unknown as WikiVersionRow[];

    const substringMatches: Array<{ row: WikiVersionRow; score: number }> = [];
    for (const row of publishedRows) {
      const titleLower = row.title.toLowerCase();
      const aliases = JSON.parse(row.aliases_json) as string[];
      let bestScore = 0;

      if (titleLower === normalizedQuery) {
        bestScore = Math.max(bestScore, 4);
      } else if (
        normalizedQuery.includes(titleLower) ||
        titleLower.includes(normalizedQuery)
      ) {
        bestScore = Math.max(bestScore, 3);
      }

      for (const alias of aliases) {
        const aliasLower = alias.toLowerCase();
        if (aliasLower === normalizedQuery) {
          bestScore = Math.max(bestScore, 4);
        } else if (
          normalizedQuery.includes(aliasLower) ||
          aliasLower.includes(normalizedQuery)
        ) {
          bestScore = Math.max(bestScore, 2);
        }
      }

      if (bestScore > 0) {
        substringMatches.push({ row, score: bestScore });
      }
    }

    substringMatches.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.row.page_id.localeCompare(b.row.page_id);
    });

    const results: Array<WikiPage & { version: number }> = [];
    const seenIds = new Set<string>();

    for (const match of substringMatches) {
      if (results.length >= MAX_SEARCH_RESULTS) {
        return results;
      }
      seenIds.add(match.row.page_id);
      const page = this.current(match.row.page_id);
      if (page) results.push(page);
    }

    const ftsQuery = buildFtsQuery(trimmed);
    if (ftsQuery !== null && results.length < MAX_SEARCH_RESULTS) {
      const ftsRows = this.db
        .prepare(
          `
          SELECT s.page_id
          FROM wiki_search s
          JOIN wiki_pages p
            ON p.page_id = s.page_id
          WHERE p.current_version IS NOT NULL
            AND wiki_search MATCH ?
          ORDER BY bm25(wiki_search) ASC, s.page_id ASC
          LIMIT ?
          `,
        )
        .all(ftsQuery, MAX_SEARCH_RESULTS * 2) as unknown as SearchIdRow[];

      for (const ftsRow of ftsRows) {
        if (results.length >= MAX_SEARCH_RESULTS) {
          break;
        }
        if (seenIds.has(ftsRow.page_id)) {
          continue;
        }
        const page = this.current(ftsRow.page_id);
        if (page) {
          seenIds.add(ftsRow.page_id);
          results.push(page);
        }
      }
    }

    return results;
  }

  history(pageId: string): Array<WikiPage & { version: number }> {
    const validPageId = validateSafeId(pageId, 'INVALID_PAGE_ID', '页面 ID');

    const rows = this.db
      .prepare(
        `
        SELECT page_id, version, title, kind, body, aliases_json
        FROM wiki_page_versions
        WHERE page_id = ?
        ORDER BY version DESC
        `,
      )
      .all(validPageId) as unknown as WikiVersionRow[];

    return rows.map((row) => ({
      ...this.hydrateVersion(row),
      version: row.version,
    }));
  }

  logs(): Array<{ action: string; actor: string; pageId: string; at: string }> {
    const rows = this.db
      .prepare(
        `
        SELECT action, actor, page_id, at
        FROM wiki_logs
        ORDER BY id DESC
        `,
      )
      .all() as unknown as WikiLogRow[];

    return rows.map((row) => ({
      action: row.action,
      actor: row.actor,
      pageId: row.page_id,
      at: row.at,
    }));
  }
}
