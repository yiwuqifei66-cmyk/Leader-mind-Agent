import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const tracked = new Set(git('ls-files').split('\n'))
const required = [
  'package.json', 'package-lock.json', 'Dockerfile', '.dockerignore', 'compose.production-pg.yml',
  'scripts/production-pg-copy.mjs', 'backend/src/server.ts', 'backend/src/postgres/profile.ts',
  'backend/src/postgres/migration.ts', 'docs/RUNBOOK.md', 'docs/RELEASE_RECORD.md',
]
const missing = required.filter(path => !tracked.has(path) || !existsSync(join(root, path)))
const clean = !git('status', '--porcelain', '--untracked-files=normal')
const dist = join(root, 'frontend', 'dist')
const files = existsSync(dist) ? readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter(item => item.isFile()).map(item => join(item.parentPath, item.name)).sort() : []
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const assets = files.map(path => ({ path: path.slice(dist.length + 1).replaceAll('\\', '/'), sha256: digest(path) }))
const inputsReady = clean && !missing.length && assets.some(file => file.path === 'index.html')
console.log(JSON.stringify({
  commit: git('rev-parse', 'HEAD'), clean, missing, inputsReady, node: process.version,
  lockSha256: digest(join(root, 'package-lock.json')), assets,
  build: ['npm ci', 'npm run release:check'],
  pending: ['镜像摘要', '运行配置及结构版本', '备份索引', '业务签字', '回退演练'],
}, null, 2))
if (!inputsReady) process.exitCode = 1
