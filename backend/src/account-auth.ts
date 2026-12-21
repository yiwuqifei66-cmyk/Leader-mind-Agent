import { credentials, invalidLogin, newPassword, verifyPassword } from './password.js'
import { eventSchema, noAccount, sessionExpired, grantName, grantSchema, invalidGrant, inviteDigest, newGrant, registrationMode } from './account-access.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { RequestError, type AccountRole, type AccountUser } from './contracts.js'
import { writeTransaction } from './database.js'

export const legacyCookie = 'leader_session'
export const accountCookie = 'leader_account_session'
export const accountSessionSeconds = 7 * 24 * 60 * 60
const tokenPattern = /^[\w-]{43}$/
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,31}$/
const attemptWindow = 60_000

type Account = AccountUser & { ownerId: string; disabledAt: string | null; passwordSalt: string; passwordHash: string }
type AccountSession = { user: AccountUser; ownerId: string }

export function sessionDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function parseDefaultRole(value: string | undefined): AccountRole {
  const normalized = value?.trim().toLowerCase()
  if (!normalized || normalized === 'member') return 'member'
  if (normalized === 'leader') return 'leader'
  throw new Error('WORKBENCH_DEFAULT_ROLE must be "member" or "leader".')
}

export class AccountAuth {
  private readonly attempts = new Map<string, { expiresAt: number; count: number }>()
  private readonly usernameAttempts = new Map<string, { expiresAt: number; count: number }>()
  private readonly leaderIds = new Set<string>()
  readonly registration = registrationMode()
  private readonly defaultRole: AccountRole

  constructor(
    private readonly db: DatabaseSync,
    leaderUsernames = process.env.WORKBENCH_LEADER_USERNAMES ?? '',
    defaultRole: AccountRole = parseDefaultRole(process.env.WORKBENCH_DEFAULT_ROLE),
  ) {
    this.defaultRole = this.registration === 'open' ? defaultRole : 'member'
    db.exec(grantSchema(false))
    db.exec(eventSchema(false))
    db.exec(`
      CREATE TABLE IF NOT EXISTS workbench_accounts (
        id TEXT PRIMARY KEY NOT NULL,
        username TEXT UNIQUE NOT NULL,
        owner_id TEXT UNIQUE NOT NULL REFERENCES sessions(id),
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workbench_account_sessions (
        digest TEXT PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL REFERENCES workbench_accounts(id),
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS account_sessions_expiry ON workbench_account_sessions(expires_at);
      CREATE INDEX IF NOT EXISTS account_sessions_account ON workbench_account_sessions(account_id);
    `)
    writeTransaction(db, () => {
      if (!db.prepare('PRAGMA table_info(workbench_accounts)').all().some(({ name }) => name === 'disabled_at')) {
        db.exec('ALTER TABLE workbench_accounts ADD COLUMN disabled_at TEXT')
      }
      if (!db.prepare('PRAGMA table_info(workbench_accounts)').all().some(({ name }) => name === 'role')) {
        db.exec("ALTER TABLE workbench_accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('leader', 'member'))")
      }
    })
    const lookup = db.prepare('SELECT id FROM workbench_accounts WHERE username = ?')
    for (const name of leaderUsernames.split(',').map((value) => value.trim().toLowerCase()).filter(Boolean)) {
      const account = lookup.get(name)
      if (typeof account?.id !== 'string') {
        throw new Error('WORKBENCH_LEADER_USERNAMES must contain only existing accounts.')
      }
      this.leaderIds.add(account.id)
    }
  }

  private record(accountId: string, actor: string, action: string) {
    this.db.prepare(`INSERT INTO workbench_account_events (event_id,account_id,actor,action,occurred_at)
      VALUES (?,?,?,?,?)`).run(randomUUID(), accountId, actor, action, new Date().toISOString())
  }

  setRole(username: string, role: AccountRole, actor = 'local-admin'): boolean {
    return writeTransaction(this.db, () => {
      const account = this.findAccount(grantName(username))
      if (!account || account.disabledAt) return false
      this.db.prepare('UPDATE workbench_accounts SET role=? WHERE id=?').run(role, account.id)
      this.record(account.id, actor, 'role-' + role)
      return true
    })
  }

  private revokeSessions(id: string) {
    this.db.prepare('DELETE FROM workbench_account_sessions WHERE account_id=?').run(id)
  }

  revokeAll(user: AccountUser, token: string) {
    writeTransaction(this.db, () => {
      if (this.current(token)?.user.id !== user.id) sessionExpired()
      this.revokeSessions(user.id)
      this.record(user.id, user.id, 'logout-all')
    })
  }

  private clearReset(name: string) {
    this.db.prepare("DELETE FROM workbench_account_grants WHERE username=? AND purpose='reset'").run(name)
  }

  disable(username: string, actor: string) {
    writeTransaction(this.db, () => {
      const account = this.findAccount(grantName(username))
      if (!account || account.disabledAt) noAccount()
      this.db.prepare("UPDATE workbench_accounts SET role='member',disabled_at=? WHERE id=?")
        .run(new Date().toISOString(), account.id)
      this.revokeSessions(account.id)
      this.db.prepare('DELETE FROM workbench_account_grants WHERE username=?').run(account.username)
      this.record(account.id, actor, 'disable')
    })
  }

  private replacePassword(user: AccountUser, encoded: Awaited<ReturnType<typeof newPassword>>, action: string) {
    this.db.prepare('UPDATE workbench_accounts SET password_salt=?,password_hash=? WHERE id=?')
      .run(encoded.salt, encoded.hash, user.id)
    this.clearReset(user.username)
    this.revokeSessions(user.id)
    this.record(user.id, user.id, action)
  }

  async changePassword(user: AccountUser, token: string, current: unknown, next: unknown) {
    const account = this.findAccount(user.username)
    if (!account || account.disabledAt || account.id !== user.id) sessionExpired()
    await verifyPassword(credentials(user.username, current).secret, account)
    if (current === next) throw new RequestError(400, 'INVALID_PASSWORD', '新密码需与原密码不同。')
    const encoded = await newPassword(next, account.username)
    writeTransaction(this.db, () => {
      if (this.current(token)?.user.id !== user.id ||
        this.findAccount(user.username)?.passwordHash !== account.passwordHash) sessionExpired()
      this.replacePassword(account, encoded, 'change-password')
    })
  }

  private user({ id, username, role }: AccountUser): AccountUser {
    return { id, username, role: this.defaultRole === 'leader' || this.leaderIds.has(id) ? 'leader' : role }
  }

  legacyOwner(token: string | undefined): string | undefined {
    if (!token) return
    const record = this.db.prepare(`
      SELECT id FROM sessions WHERE id = ?
        AND NOT EXISTS (SELECT 1 FROM workbench_accounts WHERE owner_id = sessions.id)
    `).get(sessionDigest(token))
    return record?.id as string | undefined
  }

  current(token: string | undefined): AccountSession | undefined {
    if (!token || !tokenPattern.test(token)) return
    const row = this.db.prepare(`
      SELECT account.id, account.username, account.role, account.owner_id AS ownerId
      FROM workbench_account_sessions AS session
      JOIN workbench_accounts AS account ON account.id = session.account_id
      WHERE session.digest = ? AND session.expires_at > ? AND account.disabled_at IS NULL
    `).get(sessionDigest(token), Date.now()) as (AccountUser & { ownerId: string }) | undefined
    if (row) return { user: this.user(row), ownerId: row.ownerId }
  }

  limit(key: string, maximum: number) {
    this.countAttempt(this.attempts, key, maximum)
  }

  private countAttempt(attempts: typeof this.attempts, key: string, maximum: number) {
    const now = Date.now()
    for (const [address, attempt] of attempts) {
      if (attempt.expiresAt > now) break
      attempts.delete(address)
    }
    const existing = attempts.get(key)
    const attempt = existing ?? { expiresAt: now + attemptWindow, count: 0 }
    if (attempt.count >= maximum) {
      throw new RequestError(429, 'AUTH_RATE_LIMITED', '尝试次数过多，请稍后重试。')
    }
    if (!existing && attempts.size >= 1024) {
      const oldest = attempts.keys().next()
      if (!oldest.done) attempts.delete(oldest.value)
    }
    attempt.count++
    attempts.set(key, attempt)
  }

  issueInvitation(username: string) {
    const name = grantName(username)
    const grant = newGrant()
    return writeTransaction(this.db, () => {
      if (this.findAccount(name)) throw new Error('Existing account')
      this.db.prepare(`INSERT INTO workbench_account_grants (username,purpose,digest,expires_at)
        VALUES (?,'invite',?,?) ON CONFLICT (username,purpose)
        DO UPDATE SET digest=excluded.digest,expires_at=excluded.expires_at`).run(name, grant.digest, grant.expiresAt)
      return grant.code
    })
  }

  revokeInvitation(username: string) {
    this.db.prepare("DELETE FROM workbench_account_grants WHERE username=? AND purpose='invite'").run(grantName(username))
  }

  async register(username: unknown, password: unknown, claimLegacy: boolean, legacyToken: string | undefined,
    previousToken: string | undefined, invitation?: unknown) {
    const invitationDigest = inviteDigest(this.registration, invitation)
    const { name, secret } = credentials(username, password)
    if (!usernamePattern.test(name)) {
      throw new RequestError(400, 'INVALID_USERNAME', '账号需为 3–32 个英文字母、数字、点、下划线或短横线，并以字母或数字开头。')
    }
    const { salt, hash } = await newPassword(secret, name)
    return writeTransaction(this.db, () => {
      if (invitationDigest && !this.db.prepare(`DELETE FROM workbench_account_grants
        WHERE username=? AND purpose='invite' AND digest=? AND expires_at>?`).run(name, invitationDigest, Date.now()).changes) invalidGrant()
      if (this.findAccount(name)) throw new RequestError(409, 'ACCOUNT_EXISTS', '该账号已被注册，可以直接登录。')
      const id = randomUUID()
      let ownerId = this.legacyOwner(claimLegacy ? legacyToken : undefined)
      if (!ownerId) {
        if (claimLegacy) throw new RequestError(409, 'LEGACY_UNAVAILABLE', '这份旧会话当前无法关联，请刷新页面后重试。')
        ownerId = randomBytes(32).toString('hex')
        this.db.prepare('INSERT INTO sessions (id) VALUES (?)').run(ownerId)
      }
      this.db.prepare(`
        INSERT INTO workbench_accounts (id, username, owner_id, password_salt, password_hash) VALUES (?, ?, ?, ?, ?)
      `).run(id, name, ownerId, salt, hash)
      const token = this.issue(id, previousToken)
      const user = this.user({ id, username: name, role: 'member' })
      return { user, token }
    })
  }

  async login(username: unknown, password: unknown, previousToken: string | undefined) {
    const { name, secret } = credentials(username, password)
    const validName = usernamePattern.test(name)
    if (validName) this.countAttempt(this.usernameAttempts, name, 8)
    const account = validName ? this.findAccount(name) : undefined
    const upgrade = await verifyPassword(secret, account?.disabledAt ? undefined : account)
    if (!account) return invalidLogin()
    const result = writeTransaction(this.db, () => {
      const current = this.findAccount(name)
      if (!current || current.disabledAt || current.id !== account.id || current.passwordHash !== account.passwordHash ||
          current.passwordSalt !== account.passwordSalt) return invalidLogin()
      if (upgrade) this.db.prepare('UPDATE workbench_accounts SET password_salt=?,password_hash=? WHERE id=?')
        .run(upgrade.salt, upgrade.hash, current.id)
      return { user: this.user(current), token: this.issue(current.id, previousToken) }
    })
    this.usernameAttempts.delete(name)
    return result
  }

  revoke(token: string | undefined) {
    if (token && tokenPattern.test(token)) {
      this.db.prepare('DELETE FROM workbench_account_sessions WHERE digest = ?').run(sessionDigest(token))
    }
  }

  private findAccount(username: string): Account | undefined {
    return this.db.prepare(`
      SELECT id, username, role, disabled_at AS disabledAt, owner_id AS ownerId, password_salt AS passwordSalt, password_hash AS passwordHash
      FROM workbench_accounts WHERE username = ?
    `).get(username) as Account | undefined
  }

  private issue(accountId: string, previousToken: string | undefined): string {
    const token = randomBytes(32).toString('base64url')
    const now = Date.now()
    this.db.prepare('DELETE FROM workbench_account_sessions WHERE expires_at <= ?').run(now)
    this.db.prepare(`
      INSERT INTO workbench_account_sessions (digest, account_id, expires_at) VALUES (?, ?, ?)
    `).run(sessionDigest(token), accountId, now + accountSessionSeconds * 1000)
    this.revoke(previousToken)
    return token
  }
}
