import { credentials, invalidLogin, newPassword, verifyPassword } from '../password.js'
import { profile } from './profile.js'
import { eventSchema, noAccount, sessionExpired, grantName, grantSchema, invalidGrant, inviteDigest, newGrant, registrationMode } from '../account-access.js'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { accountSessionSeconds, sessionDigest } from '../account-auth.js'
import { RequestError, type AccountRole, type AccountUser } from '../contracts.js'

const tokenPattern = /^[\w-]{43}$/
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,31}$/
const schemaPattern = profile.pattern
const attemptWindow = 60_000

type Account = AccountUser & { ownerId: string; disabledAt: string | null; passwordSalt: string; passwordHash: string }
export type AccountSession = { user: AccountUser; ownerId: string }

type PgError = Error & { code?: string; constraint?: string; detail?: string }

function parseDefaultRole(value: string | undefined): AccountRole {
  const normalized = value?.trim().toLowerCase()
  if (!normalized || normalized === 'member') return 'member'
  if (normalized === 'leader') return 'leader'
  throw new Error('WORKBENCH_DEFAULT_ROLE must be "member" or "leader".')
}

function assertValidSchema(schema: string): string {
  if (!schemaPattern.test(schema)) {
    throw new Error('PostgreSQL schema must match ^leader_test_[a-z0-9_]{1,40}$.')
  }
  return schema
}

function parseLeaderUsernames(leaderUsernames: string): string[] {
  const names = new Set<string>()
  for (const value of leaderUsernames.split(',')) {
    const normalized = value.trim().toLowerCase()
    if (normalized) names.add(normalized)
  }
  return [...names]
}

function isPgError(error: unknown): error is PgError {
  return error instanceof Error && typeof (error as PgError).code === 'string'
}

function mapRegisterUniqueViolation(error: unknown): RequestError | undefined {
  if (!isPgError(error) || error.code !== '23505') return undefined
  const constraint = error.constraint?.toLowerCase() ?? ''
  const detail = error.detail?.toLowerCase() ?? ''
  if (constraint.includes('username') || detail.includes('(username)=')) {
    return new RequestError(409, 'ACCOUNT_EXISTS', '该账号已被注册，可以直接登录。')
  }
  if (constraint.includes('owner_id') || detail.includes('(owner_id)=')) {
    return new RequestError(409, 'LEGACY_UNAVAILABLE', '这份旧会话当前无法关联，请刷新页面后重试。')
  }
  return undefined
}

export class PostgresAccountAuth {
  private readonly attempts = new Map<string, { expiresAt: number; count: number }>()
  private readonly usernameAttempts = new Map<string, { expiresAt: number; count: number }>()
  private readonly leaderIds = new Set<string>()
  private readonly leaderUsernames: string[]
  readonly registration = registrationMode()
  private readonly defaultRole: AccountRole
  private readonly schema: string
  private securityReady = false
  private leaderIdsLoaded: boolean
  private leaderIdsPromise: Promise<void> | undefined

  constructor(
    private readonly pool: Pool,
    schema: string,
    leaderUsernames = process.env.WORKBENCH_LEADER_USERNAMES ?? '',
    defaultRole: AccountRole = parseDefaultRole(process.env.WORKBENCH_DEFAULT_ROLE),
  ) {
    this.schema = assertValidSchema(schema)
    this.defaultRole = this.registration === 'open' ? defaultRole : 'member'
    this.leaderUsernames = parseLeaderUsernames(leaderUsernames)
    this.leaderIdsLoaded = this.leaderUsernames.length === 0
  }

  static async create(
    pool: Pool,
    schema: string,
    leaderUsernames = process.env.WORKBENCH_LEADER_USERNAMES ?? '',
    defaultRole: AccountRole = parseDefaultRole(process.env.WORKBENCH_DEFAULT_ROLE),
  ): Promise<PostgresAccountAuth> {
    const auth = new PostgresAccountAuth(pool, schema, leaderUsernames, defaultRole)
    await auth.ensureLeaderAllowlist()
    return auth
  }

  private async record(client: PoolClient, accountId: string, actor: string, action: string) {
    await client.query(`INSERT INTO workbench_account_events (event_id,account_id,actor,action,occurred_at)
      VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), accountId, actor, action, new Date().toISOString()])
  }

  async setRole(username: string, role: AccountRole, actor = 'local-admin'): Promise<boolean> {
    return this.withTransaction(async client => {
      const account = await this.findAccount(client, grantName(username), true)
      if (!account || account.disabledAt) return false
      await client.query('UPDATE workbench_accounts SET role=$1 WHERE id=$2', [role, account.id])
      await this.record(client, account.id, actor, 'role-' + role)
      return true
    })
  }

  private async verifySession(client: PoolClient, user: AccountUser, token: string) {
    const account = await this.findAccount(client, user.username, true)
    if (!account || account.id !== user.id || account.disabledAt) sessionExpired()
    const session = await client.query(`SELECT 1 FROM workbench_account_sessions WHERE account_id=$1
      AND digest=$2 AND expires_at>$3 FOR UPDATE`, [user.id, sessionDigest(token), Date.now()])
    if (!session.rowCount) sessionExpired()
    return account
  }

  private async revokeSessions(client: PoolClient, id: string) {
    await client.query('DELETE FROM workbench_account_sessions WHERE account_id=$1', [id])
  }

  async revokeAll(user: AccountUser, token: string) {
    await this.withTransaction(async client => {
      await this.verifySession(client, user, token)
      await this.revokeSessions(client, user.id)
      await this.record(client, user.id, user.id, 'logout-all')
    })
  }

  async disable(username: string, actor: string) {
    await this.withTransaction(async client => {
      const account = await this.findAccount(client, grantName(username), true)
      if (!account || account.disabledAt) noAccount()
      await client.query("UPDATE workbench_accounts SET role='member',disabled_at=$1 WHERE id=$2",
        [new Date().toISOString(), account.id])
      await this.revokeSessions(client, account.id)
      await client.query('DELETE FROM workbench_account_grants WHERE username=$1', [account.username])
      await this.record(client, account.id, actor, 'disable')
    })
  }

  private async clearReset(client: PoolClient, name: string) {
    await client.query("DELETE FROM workbench_account_grants WHERE username=$1 AND purpose='reset'", [name])
  }

  private async replacePassword(client: PoolClient, user: AccountUser, encoded: Awaited<ReturnType<typeof newPassword>>, action: string) {
    await client.query('UPDATE workbench_accounts SET password_salt=$1,password_hash=$2 WHERE id=$3',
      [encoded.salt, encoded.hash, user.id])
    await this.clearReset(client, user.username)
    await this.revokeSessions(client, user.id)
    await this.record(client, user.id, user.id, action)
  }

  async changePassword(user: AccountUser, token: string, current: unknown, next: unknown) {
    const account = await this.withTransaction(client => this.findAccount(client, user.username))
    if (!account || account.disabledAt || account.id !== user.id) sessionExpired()
    await verifyPassword(credentials(user.username, current).secret, account)
    if (current === next) throw new RequestError(400, 'INVALID_PASSWORD', '新密码需与原密码不同。')
    const encoded = await newPassword(next, user.username)
    await this.withTransaction(async client => {
      const locked = await this.verifySession(client, user, token)
      if (locked.passwordHash !== account.passwordHash) sessionExpired()
      await this.replacePassword(client, user, encoded, 'change-password')
    })
  }

  async legacyOwner(token: string | undefined): Promise<string | undefined> {
    if (!token) return undefined
    return this.withTransaction((client) => this.findLegacyOwner(client, token, false))
  }

  async current(token: string | undefined): Promise<AccountSession | undefined> {
    if (!token || !tokenPattern.test(token)) return undefined
    await this.ensureLeaderAllowlist()
    return this.withTransaction(async (client) => {
      const result = await client.query<AccountUser & { ownerId: string }>(
        `SELECT
          account.id AS "id",
          account.username AS "username",
          account.role AS "role",
          account.owner_id AS "ownerId"
        FROM workbench_account_sessions AS session
        JOIN workbench_accounts AS account ON account.id = session.account_id
        WHERE session.digest = $1 AND session.expires_at > $2 AND account.disabled_at IS NULL`,
        [sessionDigest(token), Date.now()],
      )
      const row = result.rows[0]
      if (!row) return undefined
      return { user: this.user(row), ownerId: row.ownerId }
    })
  }

  limit(key: string, maximum: number): void {
    this.countAttempt(this.attempts, key, maximum)
  }

  async issueInvitation(username: string) {
    const name = grantName(username)
    const grant = newGrant()
    return this.withTransaction(async client => {
      if (await this.findAccount(client, name)) throw new Error('Existing account')
      await client.query(grantSchema(true))
      await client.query(`INSERT INTO workbench_account_grants (username,purpose,digest,expires_at)
        VALUES ($1,'invite',$2,$3) ON CONFLICT (username,purpose)
        DO UPDATE SET digest=excluded.digest,expires_at=excluded.expires_at`, [name, grant.digest, grant.expiresAt])
      return grant.code
    })
  }

  async revokeInvitation(username: string) {
    await this.withTransaction(async client => {
      await client.query(grantSchema(true))
      await client.query("DELETE FROM workbench_account_grants WHERE username=$1 AND purpose='invite'", [grantName(username)])
    })
  }

  async register(
    username: unknown,
    password: unknown,
    claimLegacy: boolean,
    legacyToken: string | undefined,
    previousToken: string | undefined,
    invitation?: unknown,
  ): Promise<{ user: AccountUser; token: string }> {
    const invitationDigest = inviteDigest(this.registration, invitation)
    const { name, secret } = credentials(username, password)
    if (!usernamePattern.test(name)) {
      throw new RequestError(400, 'INVALID_USERNAME', '账号需为 3–32 个英文字母、数字、点、下划线或短横线，并以字母或数字开头。')
    }
    await this.ensureLeaderAllowlist()
    const { salt, hash } = await newPassword(secret, name)
    return this.withTransaction(async (client) => {
      if (invitationDigest) {
        const grants = await client.query("SELECT to_regclass('workbench_account_grants') AS available")
        if (!grants.rows[0]?.available) invalidGrant()
        const consumed = await client.query(`DELETE FROM workbench_account_grants
          WHERE username=$1 AND purpose='invite' AND digest=$2 AND expires_at>$3`, [name, invitationDigest, Date.now()])
        if (!consumed.rowCount) invalidGrant()
      }
      if (await this.findAccount(client, name)) {
        throw new RequestError(409, 'ACCOUNT_EXISTS', '该账号已被注册，可以直接登录。')
      }
      const id = randomUUID()
      let ownerId = claimLegacy ? await this.findLegacyOwner(client, legacyToken, true) : undefined
      if (!ownerId) {
        if (claimLegacy) {
          throw new RequestError(409, 'LEGACY_UNAVAILABLE', '这份旧会话当前无法关联，请刷新页面后重试。')
        }
        ownerId = randomBytes(32).toString('hex')
        await client.query('INSERT INTO sessions (id) VALUES ($1)', [ownerId])
      }
      try {
        await client.query(
          `INSERT INTO workbench_accounts (id, username, owner_id, password_salt, password_hash, role)
          VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, name, ownerId, salt, hash, 'member'],
        )
      } catch (error) {
        const mapped = mapRegisterUniqueViolation(error)
        if (mapped) throw mapped
        throw error
      }
      const token = await this.issue(client, id, previousToken)
      const user = this.user({ id, username: name, role: 'member' })
      return { user, token }
    })
  }

  async login(
    username: unknown,
    password: unknown,
    previousToken: string | undefined,
  ): Promise<{ user: AccountUser; token: string }> {
    const { name, secret } = credentials(username, password)
    const validName = usernamePattern.test(name)
    if (validName) this.countAttempt(this.usernameAttempts, name, 8)
    await this.ensureLeaderAllowlist()
    const account = validName
      ? await this.withTransaction((client) => this.findAccount(client, name))
      : undefined
    const upgrade = await verifyPassword(secret, account?.disabledAt ? undefined : account)
    if (!account) return invalidLogin()
    const result = await this.withTransaction(async client => {
      const current = await this.findAccount(client, name, true)
      if (!current || current.disabledAt || current.id !== account.id || current.passwordHash !== account.passwordHash ||
          current.passwordSalt !== account.passwordSalt) return invalidLogin()
      if (upgrade) await client.query('UPDATE workbench_accounts SET password_salt=$1,password_hash=$2 WHERE id=$3',
        [upgrade.salt, upgrade.hash, current.id])
      return { user: this.user(current), token: await this.issue(client, current.id, previousToken) }
    })
    this.usernameAttempts.delete(name)
    return result
  }

  async revoke(token: string | undefined): Promise<void> {
    if (!token || !tokenPattern.test(token)) return
    await this.withTransaction((client) => this.revokeInTransaction(client, token))
  }

  private user({ id, username, role }: AccountUser): AccountUser {
    return { id, username, role: this.defaultRole === 'leader' || this.leaderIds.has(id) ? 'leader' : role }
  }

  private countAttempt(attempts: typeof this.attempts, key: string, maximum: number): void {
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

  private async ensureLeaderAllowlist(): Promise<void> {
    if (this.leaderIdsLoaded) return
    if (!this.leaderIdsPromise) {
      this.leaderIdsPromise = this.withTransaction(async (client) => {
        const resolved = new Set<string>()
        for (const name of this.leaderUsernames) {
          const result = await client.query<{ id: string }>(
            'SELECT id AS "id" FROM workbench_accounts WHERE username = $1',
            [name],
          )
          const id = result.rows[0]?.id
          if (typeof id !== 'string') {
            throw new Error('WORKBENCH_LEADER_USERNAMES must contain only existing accounts.')
          }
          resolved.add(id)
        }
        this.leaderIds.clear()
        for (const id of resolved) this.leaderIds.add(id)
        this.leaderIdsLoaded = true
      }).catch((error) => {
        this.leaderIdsPromise = undefined
        throw error
      })
    }
    await this.leaderIdsPromise
  }

  private async withTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    let begun = false
    let rollbackFailed = false
    try {
      await client.query('BEGIN')
      begun = true
      await client.query(`SET LOCAL search_path TO "${this.schema}"`)
      if (!this.securityReady) {
        const check = await client.query(`SELECT
          to_regclass('workbench_account_events') IS NOT NULL AND
          to_regclass('workbench_account_grants') IS NOT NULL AND EXISTS (
            SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
            AND table_name='workbench_accounts' AND column_name='disabled_at') AS ready`)
        if (!check.rows[0]?.ready) {
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [this.schema + ':accounts'])
          await client.query('ALTER TABLE workbench_accounts ADD COLUMN IF NOT EXISTS disabled_at TEXT')
          await client.query(grantSchema(true))
          await client.query(eventSchema(true))
        }
      }
      const result = await work(client)
      await client.query('COMMIT')
      this.securityReady = true
      return result
    } catch (error) {
      if (begun) {
        try {
          await client.query('ROLLBACK')
        } catch {
          rollbackFailed = true
          // Preserve the original error if rollback fails on a broken connection.
        }
      }
      throw error
    } finally {
      if (rollbackFailed) {
        client.release(true)
      } else {
        client.release()
      }
    }
  }

  private async findLegacyOwner(
    client: PoolClient,
    token: string | undefined,
    forUpdate: boolean,
  ): Promise<string | undefined> {
    if (!token) return undefined
    const digest = sessionDigest(token)
    if (forUpdate) {
      const locked = await client.query<{ id: string }>(
        'SELECT id AS "id" FROM sessions WHERE id = $1 FOR UPDATE',
        [digest],
      )
      const sessionId = locked.rows[0]?.id
      if (!sessionId) return undefined
      const claimed = await client.query(
        'SELECT 1 FROM workbench_accounts WHERE owner_id = $1 LIMIT 1',
        [sessionId],
      )
      return claimed.rows.length === 0 ? sessionId : undefined
    }
    const result = await client.query<{ id: string }>(
      `SELECT id AS "id" FROM sessions WHERE id = $1
        AND NOT EXISTS (SELECT 1 FROM workbench_accounts WHERE owner_id = sessions.id)`,
      [digest],
    )
    return result.rows[0]?.id
  }

  private async findAccount(client: PoolClient, username: string, lock = false): Promise<Account | undefined> {
    const result = await client.query<Account>(
      `SELECT
        id AS "id",
        username AS "username",
        role AS "role",
        owner_id AS "ownerId",
        disabled_at AS "disabledAt",
        password_salt AS "passwordSalt",
        password_hash AS "passwordHash"
      FROM workbench_accounts
      WHERE username = $1 ${lock ? 'FOR UPDATE' : ''}`,
      [username],
    )
    return result.rows[0]
  }

  private async revokeInTransaction(client: PoolClient, token: string | undefined): Promise<void> {
    if (token && tokenPattern.test(token)) {
      await client.query('DELETE FROM workbench_account_sessions WHERE digest = $1', [sessionDigest(token)])
    }
  }

  private async issue(
    client: PoolClient,
    accountId: string,
    previousToken: string | undefined,
  ): Promise<string> {
    const token = randomBytes(32).toString('base64url')
    const now = Date.now()
    await client.query('DELETE FROM workbench_account_sessions WHERE expires_at <= $1', [now])
    await client.query(
      'INSERT INTO workbench_account_sessions (digest, account_id, expires_at) VALUES ($1, $2, $3)',
      [sessionDigest(token), accountId, now + accountSessionSeconds * 1000],
    )
    await this.revokeInTransaction(client, previousToken)
    return token
  }
}
