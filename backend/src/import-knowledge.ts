import { connectionUrl, profile } from './postgres/profile.js'
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, storageTarget } from "./database.js";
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

async function importRehearsal(paths: string[], schema: string) {
  const { default: pg } = await import("pg");
  const { validatePgTestUrl } = await import("./postgres/migration-cli.js");
  const { importPolicies, PolicyImportError } = await import("./postgres/import.js");
  try {
    const connectionString = validatePgTestUrl(connectionUrl(process.env));
    if (new URL(connectionString).host !== "127.0.0.1:" + profile.port) {
      throw new PolicyImportError("仅允许连接本机专用 PostgreSQL 演练服务。");
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const inputs = paths.map(path => decoder.decode(readFileSync(path)));
    const client = new pg.Client({ connectionString });
    try {
      await client.connect();
      const results = await importPolicies(client, schema, inputs);
      const imported = results.filter(result => result.imported).length;
      console.log(`PostgreSQL 库已导入 ${imported} 份制度，跳过 ${results.length - imported} 份相同版本。`);
    } finally {
      await client.end();
    }
  } catch (error) {
    if (error instanceof PolicyImportError) throw error;
    throw new Error("PostgreSQL 库导入未能确认完成，请核对文件、连接和目标数据。");
  }
}

async function main(args: string[]): Promise<void> {
  const paths = resolveInputs(args);
  const seed = args[0] === "--seed";
  const target = storageTarget();
  if (target.driver !== "sqlite") {
    if (seed) throw new Error("PostgreSQL 库禁止导入待核样例。");
    return importRehearsal(paths, target.schema);
  }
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
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
