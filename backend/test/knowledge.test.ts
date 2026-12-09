import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { KnowledgeStore, type KnowledgePassage } from "../src/knowledge.js";
import { TeamKnowledge } from "../src/team-knowledge.js";

test("team snapshot computes directory metadata once and preserves preview and visibility", (t) => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE knowledge_documents (document_id, version, title, status, withdrawn, sample_active, active, published);
    CREATE TABLE knowledge_passages (row_id INTEGER PRIMARY KEY, document_id, version, passage_id);
    CREATE TABLE knowledge_passage_rules (passage_row_id, visibility);
    INSERT INTO knowledge_documents VALUES
      ('handbook', '1', 'Handbook', 'sample', 0, 1, 0, 0),
      ('handbook', '2', 'Handbook', 'reviewed', 0, 0, 1, 1),
      ('withdrawn', '1', 'Withdrawn', 'sample', 1, 1, 0, 0);
    INSERT INTO knowledge_passages VALUES
      (1, 'handbook', '1', 'p1'), (2, 'handbook', '1', 'p2'), (3, 'withdrawn', '1', 'p1'),
      (4, 'handbook', '2', 'p1'), (5, 'handbook', '2', 'p2');
    INSERT INTO knowledge_passage_rules VALUES (2, 'private'), (5, 'private');
  `);
  let previews = 0;
  const reviewed = { citationId: "document:handbook:2:p1", title: "Handbook", locator: "Current guidance",
    text: "Current guidance about reviewing consultation forms.", visibility: "public" as const };
  function sample(documentId: string, version: string, passageId: string): KnowledgePassage {
    return { documentId, version, passageId, title: "Handbook", section: "Sample guidance",
      status: version === "2" ? "reviewed" : "sample", source: "Test",
      text: "Sample guidance about reviewing consultation forms." };
  }
  const team = new TeamKnowledge(db, {
    KnowledgeService: class {
      retrieve() { return { documents: [reviewed] }; }
      preview(_viewer: unknown, citationId: string) {
        return citationId === reviewed.citationId ? { status: "ok" as const, detail: reviewed }
          : { status: "forbidden" as const };
      }
    },
    KnowledgeStore: class {
      searchSamples() { return [sample("handbook", "1", "p1"), sample("handbook", "1", "p2")]; }
      preview(documentId: string, version: string, passageId: string) {
        previews += 1;
        return sample(documentId, version, passageId);
      }
      isCurrent(documentId: string, version: string) { return documentId === "handbook" && version === "2"; }
    },
  }, (items) => [...items], () => {});
  t.after(() => team.close());

  const catalog = team.catalog();
  const list = team.list();
  assert.equal(previews, 2);
  assert.equal(db.prepare("PRAGMA query_only").get()?.query_only, 1);
  assert.throws(() => db.exec("DELETE FROM knowledge_documents"), /readonly/u);
  assert.deepEqual(catalog.map(({ documentId, version, sections }) => ({ documentId, version, sections })),
    [{ documentId: "linked-team.handbook", version: "2", sections: ["Current guidance"] }]);
  assert.equal(list[0]?.passageCount, 1);
  catalog[0]?.sections.push("caller edit");
  assert.deepEqual(team.catalog()[0]?.sections, ["Current guidance"]);
  assert.deepEqual(team.list(), list);
  assert.equal(previews, 2);
  assert.equal(team.detail("linked-team.handbook")?.passages[0]?.text, reviewed.text);
  assert.equal(team.detail("linked-team.handbook", "1")?.passageCount, 1);
  assert.equal(team.detail("linked-team.withdrawn"), undefined);
  assert.equal(team.isCurrentPassage("linked-team.withdrawn", "1", "p1"), false);
  assert.equal(team.isCurrentPassage("linked-team.handbook", "2", "p2"), false);
  assert.deepEqual(team.search("consultation").map(({ version, passageId }) => [version, passageId]),
    [["2", "p1"], ["1", "p1"]]);
});

const question = "学员来咨询，预约试听前要核对什么？";

function fixture(filename: string): string {
  return readFileSync(new URL(`../fixtures/knowledge/${filename}.md`, import.meta.url), "utf8");
}

function sampleStore() {
  const db = new DatabaseSync(":memory:");
  const store = new KnowledgeStore(db);
  for (const name of ["consultation-review.v1", "notes.v1", "training.v1"]) {
    store.importMarkdown(fixture(name));
  }
  return { db, store };
}

test("Chinese retrieval returns original passages and excludes unrelated requests", () => {
  const { db, store } = sampleStore();
  try {
    const top = store.search(question)[0];
    assert.equal(top?.documentId, "consultation-review");
    assert.equal(top?.version, "1");
    assert.equal(top?.passageId, "p1");
    assert.deepEqual(store.preview("consultation-review", "1", "p1"), top);
    assert.equal(store.search("新人通过什么演练后可以独立开展咨询审核？")[0]?.documentId, "training");
    assert.deepEqual(store.search("火山岩浆冲击钻"), []);
    assert.deepEqual(store.search("@#$ \" OR NOT"), []);
    assert.deepEqual(store.search("     "), []);
  } finally {
    db.close();
  }
});

test("version changes preserve prior citations and repeated imports stay idempotent", () => {
  const { db, store } = sampleStore();
  try {
    const previous = store.preview("consultation-review", "1", "p1");
    assert.ok(previous);
    const updated = fixture("consultation-review.v2");
    assert.equal(store.importMarkdown(updated).imported, true);
    const matches = store.search(question);
    assert.equal(matches[0]?.version, "2");
    assert.match(matches[0]?.text ?? "", /试听待核实清单/);
    assert.ok(!matches.some((hit) => hit.documentId === previous.documentId && hit.version === "1"));
    assert.deepEqual(store.preview("consultation-review", "1", "p1"), previous);

    const earlierWithWindowsLineEndings = fixture("consultation-review.v1").replace(/\r?\n/g, "\r\n");
    assert.equal(store.importMarkdown(earlierWithWindowsLineEndings).imported, false);
    assert.equal(store.search(question)[0]?.version, "2");
    assert.throws(() => store.importMarkdown(updated.replace("预约待确认", "已确定")), /内容不同/);
    assert.equal(store.withdraw("consultation-review", "1"), true);
    assert.equal(store.preview("consultation-review", "1", "p1"), null);
    assert.equal(store.withdraw("consultation-review", "2"), true);
    assert.ok(!store.search(question).some((hit) => hit.documentId === previous.documentId));
    assert.equal(store.importMarkdown(updated).imported, false);
    assert.equal(store.preview("consultation-review", "2", "p1"), null);
  } finally {
    db.close();
  }
});

test("a failed import keeps the prior version active and never exposes a partial passage", () => {
  const { db, store } = sampleStore();
  try {
    db.exec(`
      CREATE TRIGGER reject_passage BEFORE INSERT ON knowledge_passages
      WHEN NEW.version = '2'
      BEGIN SELECT RAISE(ABORT, 'forced rollback'); END;
    `);
    assert.throws(() => store.importMarkdown(fixture("consultation-review.v2")), /forced rollback/);
    assert.equal(store.preview("consultation-review", "2", "p1"), null);
    assert.equal(store.search(question)[0]?.version, "1");
    assert.throws(() => store.importMarkdown("## 文档\n无资料头。"), /资料头/);
  } finally {
    db.close();
  }
});

test("seed leaves a document version already installed by the project team active", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new KnowledgeStore(db);
    store.importMarkdown(fixture("consultation-review.v2"));
    assert.equal(store.importMarkdown(fixture("consultation-review.v1"), { seed: true }).imported, false);
    assert.equal(store.search(question)[0]?.version, "2");
    assert.equal(store.preview("consultation-review", "1", "p1"), null);
  } finally {
    db.close();
  }
});
