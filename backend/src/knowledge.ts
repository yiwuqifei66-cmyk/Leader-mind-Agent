import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

export type KnowledgePassage = {
  documentId: string;
  version: string;
  passageId: string;
  title: string;
  section: string;
  source: string;
  status: "sample" | "reviewed";
  text: string;
};

type DocumentMetadata = Pick<KnowledgePassage, "documentId" | "version" | "title" | "source" | "status">;
type Passage = Pick<KnowledgePassage, "passageId" | "section" | "text">;

const selectedPassage = `
  d.document_id AS documentId,
  d.version,
  p.passage_id AS passageId,
  d.title,
  p.section,
  d.source,
  d.status,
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
`;

const metadataKeys = new Set(["id", "version", "title", "source", "status"]);
const safeIdentifier = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const wordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });
const uninformativeTerms = new Set([
  "一下", "什么", "可以", "是否", "怎么", "如何", "哪些", "为何", "有没有", "应该", "需要",
  "麻烦", "请问", "帮我", "能否", "一下子", "能不能", "可不可以",
]);

function tokenize(text: string): string[] {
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

  return { documentId, version, title, source, status };
}

function splitPassages(body: string[], title: string): Passage[] {
  const passages: Passage[] = [];
  let section = title;
  let lines: string[] = [];
  let fence: string | undefined;

  function appendPassage() {
    const text = lines.join("\n").trim();
    if (text) passages.push({ passageId: `p${passages.length + 1}`, section, text });
    lines = [];
  }

  for (const line of body) {
    // Keep nearby paragraphs together, and cut long sections on paragraph boundaries.
    if (!fence && !line.trim() && lines.join("\n").length >= 800) {
      appendPassage();
      continue;
    }
    const fenceMarker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const marker = fenceMarker?.[1];
    const heading = !fence && /^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(line)?.[1];
    if (heading && !marker) {
      appendPassage();
      section = heading.trim();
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
  }
  appendPassage();

  if (passages.length === 0) throw new Error("资料须包含可供检索的 Markdown 正文。");
  return passages;
}

function parseMarkdown(raw: string) {
  const markdown = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
  const lines = markdown.split("\n");
  const separator = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (lines[0]?.trim() !== "---" || separator === -1) {
    throw new Error("Markdown 顶部须包含以 --- 开始和结束的资料头。");
  }

  const metadata = parseMetadata(lines.slice(1, separator));
  return { metadata, markdown, passages: splitPassages(lines.slice(separator + 1), metadata.title) };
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
    text: row.text as string,
  };
}

export class KnowledgeStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(schema);
  }

  importMarkdown(raw: string, options: { seed?: boolean } = {}) {
    const { metadata, markdown, passages } = parseMarkdown(raw);
    const { documentId, version, title, source, status } = metadata;
    this.db.exec("BEGIN IMMEDIATE");

    try {
      if (options.seed && this.db.prepare("SELECT 1 FROM knowledge_documents WHERE document_id = ?").get(documentId)) {
        this.db.exec("COMMIT");
        return { documentId, version, imported: false, passageCount: passages.length };
      }
      const existing = this.db.prepare(`
        SELECT markdown FROM knowledge_documents WHERE document_id = ? AND version = ?
      `).get(documentId, version);

      if (existing) {
        if (existing.markdown !== markdown) {
          throw new Error(`资料 ${documentId} 的版本 ${version} 已存在且内容不同。请使用新版本号。`);
        }

        this.db.exec("COMMIT");
        return { documentId, version, imported: false, passageCount: passages.length };
      }

      this.db.prepare("UPDATE knowledge_documents SET active = 0 WHERE document_id = ? AND active = 1").run(documentId);
      this.db.prepare(`
        INSERT INTO knowledge_documents (document_id, version, title, source, status, markdown, active)
        VALUES (?, ?, ?, ?, ?, ?, 1)
      `).run(documentId, version, title, source, status, markdown);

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

      this.db.exec("COMMIT");
      return { documentId, version, imported: true, passageCount: passages.length };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  search(query: string): KnowledgePassage[] {
    const terms = tokenize(query.slice(0, 500)).slice(0, 32);
    if (terms.length === 0) return [];

    const match = terms.map((term) => `"${term}"`).join(" OR ");
    return this.db.prepare(`
      SELECT ${selectedPassage}
      FROM knowledge_search
      JOIN knowledge_passages p ON p.row_id = knowledge_search.rowid
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE knowledge_search MATCH ? AND d.active = 1 AND d.withdrawn = 0
      ORDER BY bm25(knowledge_search, 3.0, 2.0, 1.0), p.row_id
      LIMIT 6
    `).all(match).map(toPassage);
  }

  preview(documentId: string, version: string, passageId: string): KnowledgePassage | null {
    const row = this.db.prepare(`
      SELECT ${selectedPassage}
      FROM knowledge_passages p
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE p.document_id = ? AND p.version = ? AND p.passage_id = ? AND d.withdrawn = 0
    `).get(documentId, version, passageId);

    return row ? toPassage(row) : null;
  }

  withdraw(documentId: string, version: string): boolean {
    const result = this.db.prepare(`
      UPDATE knowledge_documents SET active = 0, withdrawn = 1
      WHERE document_id = ? AND version = ? AND withdrawn = 0
    `).run(documentId, version);

    return Number(result.changes) > 0;
  }
}
