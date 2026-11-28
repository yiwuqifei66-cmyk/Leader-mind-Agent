import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { KnowledgeStore } from "../src/knowledge.js";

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
