import { phrases } from './agent/terms.js';
import { isExcerpt, liveExcerpt } from './wiki-trace.js';
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { KnowledgeCategory, KnowledgeScope, SearchConditions } from './contracts.js';
import { writeTransaction } from './database.js';

export type KnowledgePassage = {
  documentId: string;
  version: string;
  passageId: string;
  title: string;
  section: string;
  source: string;
  status: "sample" | "reviewed";
  text: string;
  category?: KnowledgeCategory;
  scope?: KnowledgeScope;
  visibility?: 'personal' | 'team';
};

export type KnowledgeCatalogEntry = Pick<KnowledgePassage, 'documentId' | 'version' | 'title' | 'status' | 'scope' | 'category'> & {
  sections: string[];
  visibility: NonNullable<KnowledgePassage['visibility']>;
};

export type KnowledgeFileDocument = Pick<KnowledgePassage, 'documentId' | 'title' | 'status'> & {
  ownerSession: string | null;
  markdownSize: number;
};

type DocumentMetadata = Pick<KnowledgePassage, "documentId" | "version" | "title" | "source" | "status" | "scope" | "category"> & {
  createdBy?: string;
  sourceConversationId?: string | null;
  sourceMessageId?: string | null;
};
type Passage = Pick<KnowledgePassage, "passageId" | "section" | "text">;

const catalogEntryLimit = 64;
const catalogTextLimit = 24_000;
const catalogSectionsLimit = 8;
const catalogLabelLimit = 100;
export const documentPassageLimit = 6;

export function capKnowledgeCatalog(entries: readonly KnowledgeCatalogEntry[]): KnowledgeCatalogEntry[] {
  const catalog: KnowledgeCatalogEntry[] = [];
  let length = 2;
  for (const entry of entries) {
    const compact = {
      ...entry,
      title: entry.title.slice(0, catalogLabelLimit),
      sections: [...new Set(entry.sections.map((section) => section.slice(0, catalogLabelLimit)))].slice(0, catalogSectionsLimit),
    };
    const size = JSON.stringify(compact).length + Number(catalog.length > 0);
    if (length + size > catalogTextLimit) continue;
    catalog.push(compact);
    length += size;
    if (catalog.length === catalogEntryLimit) break;
  }
  return catalog;
}

const boilerplate = new Set([
  ...phrases(['', '内容', '详情', '具体内容'], ['见', '详见', '参见'], ['如下', '下文', '下节', '下表', '下一节', '附件', '原文']),
  '如下', '如下所示', '待补充', '待完善', '待填写',
]);

export function isUsableKnowledgePassage(text: string): boolean {
  const content = text.replace(/<!--[\s\S]*?-->/gu, '').split('\n')
    .map(line => line.trimStart().startsWith('【适用范围') ? line.slice(line.indexOf('】') + 1) : line)
    .filter((line) => !/^\s{0,3}(?:#{1,6}[ \t]|(?:`{3,}|~{3,}))/u.test(line))
    .map((line) => line.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter((line) => !boilerplate.has(line))
    .join('');
  return content.length >= 5;
}

const selectedPassage = `
  d.document_id AS documentId,
  d.version,
  p.passage_id AS passageId,
  d.title,
  p.section,
  d.source,
  d.status,
  d.category,
  p.text
`;

const schema = `
  CREATE TABLE IF NOT EXISTS knowledge_documents (
    document_id TEXT NOT NULL,
    version TEXT NOT NULL,
    title TEXT NOT NULL,
    source TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('sample', 'reviewed')),
    markdown TEXT NOT NULL,
    scope_json TEXT,
    owner_session TEXT,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
    PRIMARY KEY (document_id, version),
    CHECK (active = 0 OR withdrawn = 0)
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_active_version
    ON knowledge_documents (document_id) WHERE active = 1;

  CREATE TABLE IF NOT EXISTS knowledge_passages (
    row_id INTEGER PRIMARY KEY,
    document_id TEXT NOT NULL,
    version TEXT NOT NULL,
    passage_id TEXT NOT NULL,
    section TEXT NOT NULL,
    text TEXT NOT NULL,
    UNIQUE (document_id, version, passage_id),
    FOREIGN KEY (document_id, version) REFERENCES knowledge_documents (document_id, version)
  ) STRICT;

  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_search
    USING fts5(title_terms, section_terms, passage_terms, tokenize = 'unicode61');

  CREATE TABLE IF NOT EXISTS knowledge_change_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id TEXT NOT NULL,
    version TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK (event_type IN ('import', 'withdraw')),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS knowledge_change_events_doc
    ON knowledge_change_events(document_id, id);
`;

const metadataKeys = new Set(["id", "version", "title", "source", "status", "scope", "desensitized"]);
const safeIdentifier = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const wordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });
const uninformativeTerms = new Set([
  "一下", "什么", "可以", "是否", "怎么", "如何", "哪些", "为何", "有没有", "应该", "需要",
  "麻烦", "请问", "帮我", "能否", "一下子", "能不能", "可不可以",
]);

export function tokenize(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const terms = new Set<string>();

  for (const { segment, isWordLike } of wordSegmenter.segment(normalized)) {
    if (!isWordLike) continue;
    for (const word of segment.match(/[\p{L}\p{N}]+/gu) ?? []) {
      if (uninformativeTerms.has(word) || /^\p{Script=Han}$/u.test(word)) continue;
      terms.add(word);
    }
  }

  // Bigrams bridge segmenter boundaries, including "试" followed by "听".
  for (const run of normalized.match(/\p{Script=Han}{2,}/gu) ?? []) {
    const characters = Array.from(run);
    for (let index = 1; index < characters.length; index += 1) {
      const bigram = characters.slice(index - 1, index + 1).join("");
      if (!uninformativeTerms.has(bigram)) terms.add(bigram);
    }
  }

  return [...terms];
}

export function decodeScope(raw: string): KnowledgeScope {
  try {
    const value = JSON.parse(raw) as KnowledgeScope;
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => key !== 'campus' && key !== 'format')) throw new Error();
    const { campus, format } = value;
    if (campus !== undefined && (!campus || !['all', 'specific', 'unknown'].includes(campus.kind))) throw new Error();
    if (format !== undefined && !['online', 'offline', 'any', 'unknown'].includes(format)) throw new Error();
    if (campus?.kind === 'specific') {
      if (!Array.isArray(campus.names) || !campus.names.length || campus.names.some((name) => typeof name !== 'string' || !name.trim())) {
        throw new Error();
      }
      return { campus: { kind: 'specific', names: [...new Set(campus.names.map((name) => name.trim()))] }, format };
    }
    return { ...(campus ? { campus: { kind: campus.kind } } : {}), format };
  } catch {
    throw new Error('资料头 scope 须包含有效的校区或试听形式 JSON。');
  }
}

function parseMetadata(lines: string[]): DocumentMetadata {
  const fields = new Map<string, string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = /^([a-z]+):\s*(\S.*?)\s*$/.exec(line);
    const key = match?.[1];
    const raw = match?.[2];
    if (!key || !raw || !metadataKeys.has(key) || fields.has(key)) {
      throw new Error("资料头包含无效、未知或重复的字段。");
    }

    const quoted = raw.match(/^(["'])(.*?)\1$/);
    const value = (quoted?.[2] ?? raw).trim();
    if (!value) throw new Error(`资料头字段 ${key} 不能为空。`);
    fields.set(key, value);
  }

  const documentId = fields.get("id");
  const version = fields.get("version");
  const title = fields.get("title");
  const source = fields.get("source");
  const status = fields.get("status");
  if (!documentId || !version || !title || !source || (status !== "sample" && status !== "reviewed")) {
    throw new Error("资料头须包含 id、version、title、source，以及 sample 或 reviewed 状态。");
  }
  if (!safeIdentifier.test(documentId) || !safeIdentifier.test(version)) {
    throw new Error("资料 id 和 version 须由 1–80 位字母、数字、点、下划线或连字符组成，并以字母或数字开头。");
  }

  if (fields.has('desensitized') && !['true', 'false'].includes(fields.get('desensitized')!)) {
    throw new Error("desensitized 须为 true 或 false。");
  }
  const scope = fields.get('scope');
  return { documentId, version, title, source, status, ...(scope ? { scope: decodeScope(scope) } : {}) };
}

function splitPassages(body: string[], title: string, offsets?: number[]): Passage[] {
  const passages: Passage[] = [];
  let offset = 0;
  let section = title;
  let lines: string[] = [];
  let fence: string | undefined;

  function appendPassage() {
    const raw = lines.join("\n");
    const text = raw.trim();
    if (text) offsets?.push(offset - raw.length - 1 + raw.indexOf(text));
    if (text) passages.push({ passageId: `p${passages.length + 1}`, section, text });
    lines = [];
  }

  for (const line of body) {
    // Keep nearby paragraphs together, and cut long sections on paragraph boundaries.
    if (!fence && !line.trim() && lines.join("\n").length >= 800) {
      appendPassage();
      offset += line.length + 1;
      continue;
    }
    const fenceMarker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const marker = fenceMarker?.[1];
    const heading = !fence && /^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(line)?.[1];
    if (heading && !marker) {
      appendPassage();
      section = heading.trim();
      offset += line.length + 1;
      continue;
    }

    if (marker) {
      if (!fence) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && !fenceMarker?.[2]?.trim()) {
        fence = undefined;
      }
    }
    lines.push(line);
    offset += line.length + 1;
  }
  appendPassage();

  if (passages.length === 0) throw new Error("资料须包含可供检索的 Markdown 正文。");
  return passages;
}

export function parseMarkdown(raw: string) {
  const { metadata, markdown, passages } = parseMarkdownWithOffsets(raw);
  return { metadata, markdown, passages };
}

export function parseMarkdownWithOffsets(raw: string) {
  const markdown = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
  const lines = markdown.split("\n");
  const separator = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (lines[0]?.trim() !== "---" || separator === -1) {
    throw new Error("Markdown 顶部须包含以 --- 开始和结束的资料头。");
  }

  const metadata = parseMetadata(lines.slice(1, separator));
  const body = lines.slice(separator + 1);
  const offsets: number[] = [];
  return { metadata, markdown, passages: splitPassages(body, metadata.title, offsets), text: body.join("\n"), offsets };
}

function toPassage(row: Record<string, SQLOutputValue>): KnowledgePassage {
  return {
    documentId: row.documentId as string,
    version: row.version as string,
    passageId: row.passageId as string,
    title: row.title as string,
    section: row.section as string,
    source: row.source as string,
    status: row.status as KnowledgePassage["status"],
    category: row.category as KnowledgeCategory,
    text: row.text as string,
    ...(typeof row.scopeJson === 'string' ? { scope: decodeScope(row.scopeJson) } : {}),
    ...(typeof row.ownerSession === 'string' ? { visibility: 'personal' as const }
      : row.category === 'leader_script' ? { visibility: 'team' as const } : {}),
  };
}

export type KnowledgeChangeEvent = {
  documentId: string;
  version: string;
  eventType: 'import' | 'withdraw';
};

export type KnowledgeChangeListener = (event: KnowledgeChangeEvent) => void;

export class KnowledgeStore {
  private readonly changeListeners = new Set<KnowledgeChangeListener>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(schema);
    writeTransaction(db, () => {
      const columns = new Set(db.prepare('PRAGMA table_info(knowledge_documents)').all().map(({ name }) => name));
      const additions = {
        scope_json: 'TEXT',
        owner_session: 'TEXT',
        category: "TEXT NOT NULL DEFAULT 'policy' CHECK (category IN ('policy', 'leader_script'))",
        created_by: 'TEXT',
        source_conversation_id: 'TEXT',
        source_message_id: 'TEXT',
      };
      for (const [name, definition] of Object.entries(additions)) {
        if (!columns.has(name)) db.exec(`ALTER TABLE knowledge_documents ADD COLUMN ${name} ${definition}`);
      }
      db.exec('CREATE INDEX IF NOT EXISTS knowledge_documents_owner_active ON knowledge_documents(owner_session, active, withdrawn)');
    });
  }

  onChange(listener: KnowledgeChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private emitChange(event: KnowledgeChangeEvent): void {
    if (!this.changeListeners.size) return;
    for (const listener of this.changeListeners) {
      setImmediate(() => {
        try {
          listener(event);
        } catch {
          // Listener failures must not impact knowledge writes.
        }
      });
    }
  }

  importMarkdown(raw: string, options: { seed?: boolean } = {}) {
    const { metadata, markdown, passages } = parseMarkdown(raw);
    if (metadata.documentId.startsWith('personal-')) throw new Error('个人资料编号由工作台分配。');
    if (metadata.documentId.startsWith('leader-script-')) throw new Error('Leader 话术编号由工作台分配。');
    const result = writeTransaction(this.db, () => this.publish(metadata, markdown, passages, null, options.seed));
    if (result.imported) {
      this.emitChange({ documentId: result.documentId, version: result.version, eventType: 'import' });
    }
    return result;
  }

  importPersonal(owner: string, documentId: string, title: string, raw: string) {
    const text = raw.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
    return writeTransaction(this.db, () => this.publish({ documentId, title, version: '1', source: '个人上传', status: 'sample' },
      text, splitPassages(text.split('\n'), title), owner));
  }

  insertLeaderScript(metadata: Pick<DocumentMetadata, 'documentId' | 'title' | 'scope' | 'createdBy' | 'sourceConversationId' | 'sourceMessageId'>,
    markdown: string, sections: { section: string; text: string }[], owner: string | null) {
    if (!this.db.isTransaction) throw new Error('Leader script publication requires a write transaction.');
    const passages = sections.filter(({ text }) => isUsableKnowledgePassage(text))
      .map((section, index) => ({ ...section, passageId: `p${index + 1}` }));
    return this.publish({ ...metadata, version: '1', source: 'Leader 经验话术', status: 'reviewed', category: 'leader_script' },
      markdown, passages, owner);
  }

  private publish(metadata: DocumentMetadata, markdown: string, passages: Passage[], owner: string | null, seed = false) {
    const { documentId, version, title, source, status, scope, category = 'policy',
      createdBy, sourceConversationId, sourceMessageId } = metadata;
    if (seed && this.db.prepare("SELECT 1 FROM knowledge_documents WHERE document_id = ?").get(documentId)) {
      return { documentId, version, imported: false, passageCount: passages.length };
    }
    const existing = this.db.prepare(`
      SELECT markdown, owner_session FROM knowledge_documents WHERE document_id = ? AND version = ?
    `).get(documentId, version);

    if (existing) {
      if (existing.markdown !== markdown || existing.owner_session !== owner) {
        throw new Error(`资料 ${documentId} 的版本 ${version} 已存在且内容不同。请使用新版本号。`);
      }

      return { documentId, version, imported: false, passageCount: passages.length };
    }

    this.db.prepare("UPDATE knowledge_documents SET active = 0 WHERE document_id = ? AND active = 1").run(documentId);
    this.db.prepare(`
      INSERT INTO knowledge_documents (document_id, version, title, source, status, markdown, active, scope_json, owner_session,
        category, created_by, source_conversation_id, source_message_id)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
    `).run(documentId, version, title, source, status, markdown, scope ? JSON.stringify(scope) : null, owner,
      category, createdBy ?? null, sourceConversationId ?? null, sourceMessageId ?? null);

    const insertPassage = this.db.prepare(`
      INSERT INTO knowledge_passages (document_id, version, passage_id, section, text) VALUES (?, ?, ?, ?, ?)
    `);
    const insertIndex = this.db.prepare(`
      INSERT INTO knowledge_search (rowid, title_terms, section_terms, passage_terms) VALUES (?, ?, ?, ?)
    `);
    const titleTerms = tokenize(title).join(" ");

    for (const { passageId, section, text } of passages) {
      const { lastInsertRowid } = insertPassage.run(documentId, version, passageId, section, text);
      insertIndex.run(lastInsertRowid, titleTerms, tokenize(section).join(" "), tokenize(text).join(" "));
    }

    if (owner === null && category === 'policy') {
      this.db.prepare(`
        INSERT INTO knowledge_change_events (document_id, version, event_type, created_at)
        VALUES (?, ?, 'import', ?)
      `).run(documentId, version, new Date().toISOString());
    }

    return { documentId, version, imported: true, passageCount: passages.length };
  }

  private live(row: Record<string, SQLOutputValue>) {
    return row.ownerSession != null || row.category !== 'policy' || !isExcerpt(String(row.documentId), String(row.source))
      || liveExcerpt(this.db, String(row.documentId), String(row.version), row.passageId as string | undefined)
  }

  search(query: string, conditions: SearchConditions = {}, owner?: string): KnowledgePassage[] {
    const terms = tokenize(query.slice(0, 500)).slice(0, 32);
    if (terms.length === 0) return [];

    const match = terms.map((term) => `"${term}"`).join(" OR ");
    const rows = this.db.prepare(`
      SELECT ${selectedPassage}, d.scope_json AS scopeJson, d.owner_session AS ownerSession
      FROM knowledge_search
      JOIN knowledge_passages p ON p.row_id = knowledge_search.rowid
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE knowledge_search MATCH ? AND d.active = 1 AND d.withdrawn = 0
        AND (d.owner_session IS NULL OR d.owner_session = ?)
        AND (? IS NULL OR COALESCE(json_extract(d.scope_json, '$.campus.kind'), 'unknown') <> 'specific'
          OR EXISTS (SELECT 1 FROM json_each(d.scope_json, '$.campus.names') WHERE value = ?))
        AND (? IS NULL OR COALESCE(json_extract(d.scope_json, '$.format'), 'unknown') IN ('unknown', 'any', ?))
      ORDER BY d.category = 'leader_script', bm25(knowledge_search, 3.0, 2.0, 1.0), p.row_id
    `).iterate(match, owner ?? null, conditions.campus ?? null, conditions.campus ?? null, conditions.format ?? null, conditions.format ?? null);
    const results: KnowledgePassage[] = []
    for (const row of rows) {
      if (!this.live(row) || !isUsableKnowledgePassage(String(row.text))) continue
      results.push(toPassage(row))
      if (results.length === 6) break
    }
    return results
  }

  searchPersonal(query: string, owner: string): KnowledgePassage[] {
    const terms = tokenize(query.slice(0, 500)).slice(0, 32);
    if (terms.length === 0) return [];
    const match = terms.map((term) => `"${term}"`).join(" OR ");
    return this.db.prepare(`
      SELECT ${selectedPassage}, d.scope_json AS scopeJson, d.owner_session AS ownerSession
      FROM knowledge_search
      JOIN knowledge_passages p ON p.row_id = knowledge_search.rowid
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE knowledge_search MATCH ? AND d.active = 1 AND d.withdrawn = 0 AND d.owner_session = ?
      ORDER BY bm25(knowledge_search, 3.0, 2.0, 1.0), p.row_id
      LIMIT 12
    `).all(match, owner).map(toPassage);
  }

  searchTeamScripts(query: string): KnowledgePassage[] {
    const terms = tokenize(query.slice(0, 500)).slice(0, 32);
    if (terms.length === 0) return [];
    const match = terms.map((term) => `"${term}"`).join(" OR ");
    return this.db.prepare(`
      SELECT ${selectedPassage}, d.scope_json AS scopeJson, d.owner_session AS ownerSession
      FROM knowledge_search
      JOIN knowledge_passages p ON p.row_id = knowledge_search.rowid
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE knowledge_search MATCH ? AND d.active = 1 AND d.withdrawn = 0
        AND d.owner_session IS NULL AND d.category = 'leader_script'
      ORDER BY bm25(knowledge_search, 3.0, 2.0, 1.0), p.row_id
      LIMIT 6
    `).all(match).map(toPassage);
  }

  catalog(owner?: string): KnowledgeCatalogEntry[] {
    const rows = this.db.prepare(`
      SELECT d.document_id AS documentId, d.version, d.title, d.status, d.category, d.source,
        d.scope_json AS scopeJson, d.owner_session AS ownerSession,
        (SELECT json_group_array(section) FROM (
          SELECT substr(p.section, 1, ?) AS section
          FROM knowledge_passages p
          WHERE p.document_id = d.document_id AND p.version = d.version
          GROUP BY substr(p.section, 1, ?) ORDER BY min(p.row_id)
          LIMIT ?
        )) AS sectionsJson
      FROM knowledge_documents d
      WHERE d.active = 1 AND d.withdrawn = 0 AND (d.owner_session IS NULL OR d.owner_session = ?)
      ORDER BY d.category = 'leader_script', d.owner_session IS NULL, d.title, d.document_id
      LIMIT ?
    `).all(catalogLabelLimit, catalogLabelLimit, catalogSectionsLimit, owner ?? null, catalogEntryLimit);
    return capKnowledgeCatalog(rows.filter(row => this.live(row)).map((row) => ({
      documentId: row.documentId as string,
      version: row.version as string,
      title: row.title as string,
      sections: JSON.parse(row.sectionsJson as string) as string[],
      status: row.status as KnowledgePassage['status'],
      category: row.category as KnowledgeCategory,
      visibility: row.ownerSession === null ? 'team' : 'personal',
      ...(typeof row.scopeJson === 'string' ? { scope: decodeScope(row.scopeJson) } : {}),
    })));
  }

  readDocument(documentId: string, sectionQuery?: string, owner?: string): KnowledgePassage[] {
    const section = sectionQuery?.trim() ?? '';
    const rows = this.db.prepare(`
      SELECT ${selectedPassage}, d.scope_json AS scopeJson, d.owner_session AS ownerSession
      FROM knowledge_passages p
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE d.document_id = ? AND d.active = 1 AND d.withdrawn = 0
        AND (d.owner_session IS NULL OR d.owner_session = ?)
        AND instr(lower(p.section), lower(?)) > 0
      ORDER BY p.row_id
    `).iterate(documentId, owner ?? null, section);
    const passages: KnowledgePassage[] = [];
    for (const row of rows) {
      if (!isUsableKnowledgePassage(row.text as string) || !this.live(row)) continue;
      passages.push(toPassage(row));
      if (passages.length === documentPassageLimit) break;
    }
    return passages;
  }

  // Only the reviewer route may inspect a draft before the first publication pin.
  reviewSource(documentId: string, version: string, passageId: string): KnowledgePassage | null {
    const row = this.db.prepare(`
      SELECT ${selectedPassage}, d.scope_json AS scopeJson, d.owner_session AS ownerSession
      FROM knowledge_passages p JOIN knowledge_documents d USING(document_id, version)
      WHERE p.document_id=? AND p.version=? AND p.passage_id=? AND d.active=1 AND d.withdrawn=0
        AND d.owner_session IS NULL AND d.category='policy' AND d.source_conversation_id IS NULL AND d.source_message_id IS NULL
    `).get(documentId, version, passageId);
    return row && isUsableKnowledgePassage(String(row.text)) ? toPassage(row) : null
  }

  preview(documentId: string, version: string, passageId: string, owner?: string): KnowledgePassage | null {
    const row = this.db.prepare(`
      SELECT ${selectedPassage}, d.scope_json AS scopeJson, d.owner_session AS ownerSession
      FROM knowledge_passages p
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE p.document_id = ? AND p.version = ? AND p.passage_id = ? AND d.withdrawn = 0
        AND (d.owner_session IS NULL OR d.owner_session = ?)
    `).get(documentId, version, passageId, owner ?? null);

    return row && this.live(row) ? toPassage(row) : null;
  }

  fileDocuments(owner?: string, documentId?: string): KnowledgeFileDocument[] {
    const byId = documentId === undefined ? '' : 'AND document_id = ?';
    return this.db.prepare(`
      SELECT document_id AS documentId, title, status, version, category, source, owner_session AS ownerSession,
        length(CAST(markdown AS BLOB)) AS markdownSize
      FROM knowledge_documents
      WHERE active = 1 AND withdrawn = 0 AND (owner_session IS NULL OR owner_session = ?) ${byId}
      ORDER BY document_id
    `).all(owner ?? null, ...(documentId === undefined ? [] : [documentId])).filter(row => this.live(row)).map(({ version, category, source, ...doc }) => doc) as KnowledgeFileDocument[];
  }

  downloadMarkdown(documentId: string, owner?: string): string | undefined {
    const row = this.db.prepare(`
      SELECT document_id AS documentId, version, category, source, owner_session AS ownerSession, markdown FROM knowledge_documents
      WHERE document_id = ? AND active = 1 AND withdrawn = 0 AND (owner_session IS NULL OR owner_session = ?)
    `).get(documentId, owner ?? null);
    return row && this.live(row) ? row.markdown as string : undefined;
  }

  isCurrent(documentId: string, version: string): boolean {
    const row = this.db.prepare(`SELECT document_id AS documentId, version, category, source, owner_session AS ownerSession
      FROM knowledge_documents WHERE document_id = ? AND version = ? AND active = 1 AND withdrawn = 0`).get(documentId, version);
    return !!row && this.live(row);
  }

  withdraw(documentId: string, version: string): boolean {
    const meta = this.db.prepare(`
      SELECT owner_session AS ownerSession, category
      FROM knowledge_documents
      WHERE document_id = ? AND version = ? AND withdrawn = 0
    `).get(documentId, version) as { ownerSession: string | null; category: string } | undefined;

    const result = this.db.prepare(`
      UPDATE knowledge_documents SET active = 0, withdrawn = 1
      WHERE document_id = ? AND version = ? AND withdrawn = 0
    `).run(documentId, version);

    const changed = Number(result.changes) > 0;
    if (changed && meta && meta.ownerSession === null && meta.category === 'policy') {
      this.db.prepare(`
        INSERT INTO knowledge_change_events (document_id, version, event_type, created_at)
        VALUES (?, ?, 'withdraw', ?)
      `).run(documentId, version, new Date().toISOString());
      this.emitChange({ documentId, version, eventType: 'withdraw' });
    }
    return changed;
  }
}
