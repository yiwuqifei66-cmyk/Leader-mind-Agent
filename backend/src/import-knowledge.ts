import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./database.js";
import { KnowledgeStore } from "./knowledge.js";

function resolveInputs(args: string[]): string[] {
  if (args.length === 1 && args[0] === "--seed") {
    return ["consultation-review.v1", "notes.v1", "training.v1"].map((name) =>
      fileURLToPath(new URL(`../fixtures/knowledge/${name}.md`, import.meta.url)),
    );
  }
  if (args.length === 0 || args.includes("--seed")) {
    throw new Error("用法：npm run knowledge:import -- <Markdown 路径> [其他路径]");
  }
  const workingDirectory = process.env.INIT_CWD || process.cwd();
  return args.map((path) => resolve(workingDirectory, path));
}

function main(args: string[]): void {
  const paths = resolveInputs(args);
  const seed = args[0] === "--seed";
  const db = openDatabase();
  try {
    const store = new KnowledgeStore(db);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const path of paths) {
      try {
        const markdown = decoder.decode(readFileSync(path));
        const { documentId, version, imported, passageCount } = store.importMarkdown(markdown, { seed });
        if (imported) console.log(`已导入 ${documentId} @ ${version}（${passageCount} 段）`);
        else console.log(`已存在${seed ? "资料" : "版本"}，跳过 ${documentId}${seed ? "" : ` @ ${version}`}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${path}：${message}`);
      }
    }
  } finally {
    db.close();
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
