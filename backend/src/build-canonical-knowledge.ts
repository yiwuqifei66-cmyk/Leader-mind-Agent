import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CanonicalKnowledgeStore, canonicalTopicLabels, isKnowledgeTopic } from './canonical-knowledge.js'
import type { KnowledgeTopic } from './contracts.js'
import { openDatabase } from './database.js'
import { KnowledgeStore } from './knowledge.js'

function parseOption(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  if (index === -1) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`参数 ${flag} 缺少值。`)
  return value
}

function positionalPaths(args: string[]): string[] {
  const paths: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!
    if (token === '--import') continue
    if (token === '--topic' || token === '--summary' || token === '--version') {
      index += 1
      continue
    }
    if (token.startsWith('--')) throw new Error(`未知参数：${token}`)
    paths.push(token)
  }
  return paths
}

function main(args: string[]): void {
  const db = openDatabase()
  try {
    const knowledge = new KnowledgeStore(db)
    const canonical = new CanonicalKnowledgeStore(db)
    if (args.includes('--import')) {
      const rawTopic = parseOption(args, '--topic')
      let topic: KnowledgeTopic | undefined
      if (rawTopic !== undefined) {
        if (!isKnowledgeTopic(rawTopic)) {
          throw new Error(`无效的 --topic：${rawTopic}。可选值：${Object.keys(canonicalTopicLabels).join(', ')}`)
        }
        topic = rawTopic
      }
      const summary = parseOption(args, '--summary')
      const files = positionalPaths(args)
      if (!files.length) {
        throw new Error('用法：npm run knowledge:import-canonical -- <Markdown路径> [--topic <板块>] [--summary <摘要>]')
      }
      const workingDirectory = process.env.INIT_CWD || process.cwd()
      const decoder = new TextDecoder('utf-8', { fatal: true })
      for (const file of files) {
        const fullPath = resolve(workingDirectory, file)
        const raw = decoder.decode(readFileSync(fullPath))
        const result = canonical.importCanonical(knowledge, raw, { topic, summary })
        console.log(`已同步权威文档 ${result.canonical.id}（${canonicalTopicLabels[result.canonical.topic]}）· 后台索引 ${result.passageCount} 段`)
      }
      return
    }

    const version = parseOption(args, '--version')
    const result = canonical.buildFromCorpus({ version })
    console.log(`已整理权威人读文档 ${result.canonicalCount} 份，绑定后台 AI 切片 ${result.linkedCount}/${result.totalCorpusCount} 份。`)
    for (const item of canonical.list()) {
      console.log(`- [${canonicalTopicLabels[item.topic]}] ${item.title} (${item.id}) · ${item.sectionCount} 节 · 关联 ${item.linkedCorpusCount} 份切片`)
    }
  } finally {
    db.close()
  }
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
