import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { RequestError } from './contracts.js'
import { passwordLength, passwordProblem } from './password-policy.js'

const prefix = 'scrypt$16384$8$5$'
const dummySalt = randomBytes(16).toString('hex')
const waits: Array<() => void> = []
let active = 0

// One process-wide bound including legacy verification, upgrade and recovery.
async function derive(secret: string, salt: string, legacy: boolean): Promise<Buffer> {
  if (active < 2) active++
  else {
    if (waits.length >= 12) throw new RequestError(429, 'AUTH_RATE_LIMITED', '尝试次数过多，请稍后重试。')
    await new Promise<void>(resolve => waits.push(resolve))
  }
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(secret, salt, 64, { N: 16384, r: 8, p: legacy ? 1 : 5, maxmem: 32 * 1024 * 1024 },
        (error, key) => error ? reject(error) : resolve(key))
    })
  } finally {
    const next = waits.shift()
    if (next) next()
    else active--
  }
}

export function credentials(username: unknown, password: unknown) {
  const name = typeof username === 'string' ? username.trim().toLowerCase() : ''
  const secret = typeof password === 'string' && password.length <= 256 && passwordLength(password) <= 128 &&
    !/\p{Cs}/u.test(password) ? password : ''
  return { name, secret }
}

async function encode(secret: string) {
  const salt = randomBytes(16).toString('hex')
  const hash = prefix + (await derive(secret, salt, false)).toString('hex')
  return { salt, hash }
}

export async function newPassword(secret: unknown, name: string) {
  if (typeof secret !== 'string') throw new RequestError(400, 'INVALID_PASSWORD', '请设置密码。')
  const issue = passwordProblem(secret, name)
  if (issue) throw new RequestError(400, 'INVALID_PASSWORD', issue)
  return encode(secret)
}

export function invalidLogin(): never {
  throw new RequestError(401, 'INVALID_CREDENTIALS', '账号或密码不正确。')
}

type Record = { passwordSalt: string; passwordHash: string }
export async function verifyPassword(secret: string, account: Record | undefined) {
  const stored = account?.passwordHash ?? ''
  const legacy = /^[a-f\d]{128}$/.test(stored)
  const hex = legacy ? stored : stored.startsWith(prefix) ? stored.slice(prefix.length) : ''
  const valid = /^[a-f\d]{128}$/.test(hex)
  const derived = await derive(secret, account?.passwordSalt ?? dummySalt, legacy)
  const expected = valid ? Buffer.from(hex, 'hex') : Buffer.alloc(64)
  if (!timingSafeEqual(derived, expected) || !valid || !account || !secret) invalidLogin()
  return legacy ? encode(secret) : undefined
}
