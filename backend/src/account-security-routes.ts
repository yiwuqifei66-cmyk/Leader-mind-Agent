import type { FastifyInstance, FastifyRequest } from 'fastify'
import { accountCookie, type AccountAuth } from './account-auth.js'
import type { AccountUser } from './contracts.js'
import type { PostgresAccountAuth } from './postgres/auth.js'

export function registerSecurityRoutes(app: FastifyInstance, accounts: AccountAuth | PostgresAccountAuth,
  requireAccount: (request: FastifyRequest) => { user: AccountUser } | Promise<{ user: AccountUser }>,
  closeRevoked?: () => void) {
  for (const action of ['password', 'logout-all']) {
    app.post<{ Body: { currentPassword?: unknown; newPassword?: unknown } }>('/api/auth/' + action, async (request, reply) => {
      const { user } = await requireAccount(request)
      const token = request.cookies[accountCookie]!
      if (action === 'password') {
        accounts.limit('change:' + user.id, 6)
        await accounts.changePassword(user, token, request.body?.currentPassword, request.body?.newPassword)
      } else {
        await accounts.revokeAll(user, token)
      }
      closeRevoked?.()
      reply.clearCookie(accountCookie, { path: '/api', httpOnly: true, sameSite: 'strict', secure: request.protocol === 'https' })
      return { ok: true }
    })
  }
}
