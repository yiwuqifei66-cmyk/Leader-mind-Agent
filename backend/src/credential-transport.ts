import { isIP } from 'node:net'
import type { FastifyRequest } from 'fastify'
import { RequestError } from './contracts.js'

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i

export function credentialTransport(trust: boolean, env: NodeJS.ProcessEnv = process.env) {
  const production = env.NODE_ENV === 'production' || env.WORKBENCH_STORAGE === 'postgres-production'
  const allowed = new Set(loopback)
  if (trust) {
    for (const value of env.WORKBENCH_TRUSTED_PROXY_IPS?.split(',') ?? []) {
      const ip = value.trim()
      if (!isIP(ip)) throw new Error('Invalid WORKBENCH_TRUSTED_PROXY_IPS')
      allowed.add(ip)
      if (isIP(ip) === 4) allowed.add('::ffff:' + ip)
    }
  }
  const trusted = (address: string, hop: number) => hop === 0 && trust && allowed.has(address)
  return {
    trustProxy: trust ? trusted : false,
    requireSecure(request: FastifyRequest) {
      if (!request.routeOptions.url?.startsWith('/api/auth/')) return
      const socket = request.raw.socket
      const peer = socket.remoteAddress ?? ''
      const via = request.headers['x-forwarded-proto']
      const direct = 'encrypted' in socket && socket.encrypted === true
      if (request.protocol === 'https' && (direct || (trusted(peer, 0) && via === 'https'))) return
      if (!production && loopback.has(peer) && localHost.test(request.headers.host ?? '') &&
          request.protocol === 'http' && (via === undefined || via === 'http')) return
      throw new RequestError(403, 'HTTPS_REQUIRED', '请通过工作台的 HTTPS 地址操作账号。')
    },
  }
}
