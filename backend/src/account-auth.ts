import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { RequestError } from './contracts.js'

export const legacyCookie = 'leader_session'
export const accountCookie = 'leader_account_session'
export const accountSessionSeconds = 7 * 24 * 60 * 60
const tokenPattern = /^[\w-]{43}$/
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,31}$/
const attemptWindow = 60_000
const dummySalt = randomBytes(16).toString('hex')
const dummyHash = Buffer.alloc(64)

type Account = { id: string; username: string; ownerId: string; passwordSalt: string; passwordHash: string }
type AccountUser = Pick<Account, 'id' | 'username'>
type AccountSession = { user: AccountUser; ownerId: string }

export function sessionDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function derivePassword(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (error, key) => error ? reject(error) : resolve(key))
  })
}

function credentials(username: unknown, password: unknown) {
  const name = typeof username === 'string' ? username.trim().toLowerCase() : ''
  const secret = typeof password === 'string' && password.length <= 128 ? password : ''
  return { name, secret }
}

export class AccountAuth {
  private readonly attempts = new Map<string, { expiresAt: number; count: number }>()

  constructor(private readonly db: DatabaseSync) {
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
    `)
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
      SELECT account.id, account.username, account.owner_id AS ownerId
      FROM workbench_account_sessions AS session
      JOIN workbench_accounts AS account ON account.id = session.account_id
      WHERE session.digest = ? AND session.expires_at > ?
    `).get(sessionDigest(token), Date.now()) as Pick<Account, 'id' | 'username' | 'ownerId'> | undefined
    if (row) return { user: { id: row.id, username: row.username }, ownerId: row.ownerId }
  }

  limit(key: string, maximum: number) {
    const now = Date.now()
    for (const [address, attempt] of this.attempts) {
      if (attempt.expiresAt <= now) this.attempts.delete(address)
    }
    const attempt = this.attempts.get(key) ?? { expiresAt: now + attemptWindow, count: 0 }
    if (attempt.count >= maximum || (!this.attempts.has(key) && this.attempts.size >= 1024)) {
      throw new RequestError(429, 'AUTH_RATE_LIMITED', '尝试次数过多，请稍后重试。')
    }
    attempt.count++
    this.attempts.set(key, attempt)
  }

  async register(username: unknown, password: unknown, claimLegacy: boolean, legacyToken: string | undefined,
    previousToken: string | undefined) {
    const { name, secret } = credentials(username, password)
    if (!usernamePattern.test(name)) {
      throw new RequestError(400, 'INVALID_USERNAME', '账号需为 3–32 个英文字母、数字、点、下划线或短横线，并以字母或数字开头。')
    }
    if (secret.length < 8 || !secret.trim()) {
      throw new RequestError(400, 'INVALID_PASSWORD', '密码须为 8–128 个字符。')
    }
    const salt = randomBytes(16).toString('hex')
    const hash = (await derivePassword(secret, salt)).toString('hex')
    this.db.exec('BEGIN IMMEDIATE')
    try {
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
      this.db.exec('COMMIT')
      return { user: { id, username: name }, token }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async login(username: unknown, password: unknown, previousToken: string | undefined) {
    const { name, secret } = credentials(username, password)
    const account = usernamePattern.test(name) ? this.findAccount(name) : undefined
    const hash = await derivePassword(secret, account?.passwordSalt ?? dummySalt)
    const expected = account ? Buffer.from(account.passwordHash, 'hex') : dummyHash
    if (!timingSafeEqual(hash, expected) || !account) {
      throw new RequestError(401, 'INVALID_CREDENTIALS', '账号或密码不正确。')
    }
    const token = this.issue(account.id, previousToken)
    return { user: { id: account.id, username: account.username }, token }
  }

  revoke(token: string | undefined) {
    if (token && tokenPattern.test(token)) {
      this.db.prepare('DELETE FROM workbench_account_sessions WHERE digest = ?').run(sessionDigest(token))
    }
  }

  private findAccount(username: string): Account | undefined {
    return this.db.prepare(`
      SELECT id, username, owner_id AS ownerId, password_salt AS passwordSalt, password_hash AS passwordHash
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
