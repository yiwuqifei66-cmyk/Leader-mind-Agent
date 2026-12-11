import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import type { FastifyReply, FastifyRequest } from 'fastify'

const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

function insideRoot(root: string, target: string): boolean {
  const diff = relative(root, target)
  return diff === '' || (!diff.startsWith('..') && !isAbsolute(diff))
}

function safeFilePath(root: string, rawPath: string): { path: string; isAsset: boolean } | 'not_found' {
  let pathname: string
  try {
    pathname = decodeURIComponent(rawPath)
  } catch {
    return 'not_found'
  }
  if (!pathname.startsWith('/') || pathname.includes('\0') || pathname.includes('\\')) return 'not_found'
  const segments = pathname.split('/').filter(Boolean)
  if (segments.some((segment) => segment === '.' || segment === '..')) return 'not_found'
  const candidate = resolve(root, ...segments)
  if (!insideRoot(root, candidate)) return 'not_found'
  return { path: candidate, isAsset: segments[0] === 'assets' }
}

export function createStaticHosting(staticDir: string | undefined) {
  if (!staticDir) return undefined
  const root = resolve(staticDir)
  const indexPath = resolve(root, 'index.html')
  if (!existsSync(indexPath) || !statSync(indexPath).isFile()) return undefined

  function sendFile(reply: FastifyReply, filePath: string, headOnly: boolean, immutable: boolean) {
    const contentType = mimeTypes[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
    reply.header('Content-Type', contentType)
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-store')
    const content = readFileSync(filePath)
    reply.header('Content-Length', String(content.length))
    return reply.code(200).send(headOnly ? '' : content)
  }

  return {
    serve(request: FastifyRequest, reply: FastifyReply): boolean {
      if (request.method !== 'GET' && request.method !== 'HEAD') return false
      const rawPath = (request.url.split('?')[0] ?? '/')
      if (rawPath === '/api' || rawPath.startsWith('/api/') || rawPath === '/internal' || rawPath.startsWith('/internal/')) {
        return false
      }
      const resolved = safeFilePath(root, rawPath)
      if (resolved === 'not_found') return false
      const headOnly = request.method === 'HEAD'
      if (existsSync(resolved.path) && statSync(resolved.path).isFile()) {
        void sendFile(reply, resolved.path, headOnly, resolved.isAsset)
        return true
      }
      if (!extname(rawPath)) {
        void sendFile(reply, indexPath, headOnly, false)
        return true
      }
      return false
    },
  }
}
