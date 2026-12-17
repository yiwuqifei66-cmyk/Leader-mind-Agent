import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Pool } from 'pg'
import { AccountAuth, sessionDigest } from '../src/account-auth.js'
import { RequestError } from '../src/contracts.js'
import { PostgresAccountAuth } from '../src/postgres/auth.js'
import { migrateSqliteToPostgres } from '../src/postgres/migration.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const schemaPattern = /^leader_test_[a-z0-9_]{1,40}$/
const rawPgTestUrl = process.env.WORKBENCH_PG_TEST_URL

function resolvePgTestUrl(raw: string): string {
  if (/\s/.test(raw) || raw.includes('?') || raw.includes('#')) {
    throw new Error('WORKBENCH_PG_TEST_URL must not contain whitespace, query parameters, or fragments.')
  }
  const parsed = new URL(raw)
  if (
    (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:')
    || parsed.hostname !== '127.0.0.1'
    || parsed.pathname !== '/leader_pg_test'
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    throw new Error('WORKBENCH_PG_TEST_URL must point to 127.0.0.1/leader_pg_test.')
  }
  return raw
}

function createUniqueSchema(): string {
  const schema = `leader_test_auth_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`
  assert.match(schema, schemaPattern)
  return schema
}

function assertRequestError(error: unknown, statusCode: number, code: string): void {
  assert.ok(error instanceof RequestError, `Expected RequestError, got ${String(error)}`)
  assert.equal(error.statusCode, statusCode)
  assert.equal(error.code, code)
}

test(
  'PostgresAccountAuth migrates and preserves SQLite auth semantics',
  { skip: rawPgTestUrl ? false : 'WORKBENCH_PG_TEST_URL is not set' },
  async (t) => {
    const connectionString = resolvePgTestUrl(rawPgTestUrl!)
    const schema = createUniqueSchema()
    let schemaOwned = false
    const pool = new Pool({ connectionString, max: 8 })
    const sqlite = new DatabaseSync(':memory:')

    try {
      const store = new WorkbenchStore(sqlite)
      const sqliteAuth = new AccountAuth(sqlite, '', 'member')

      const memberPass = 'SyntheticMember#1'
      const leaderPass = 'SyntheticLeader#2'
      const memberReg = await sqliteAuth.register('member_one', memberPass, false, undefined, undefined)
      const leaderReg = await sqliteAuth.register('leader_one', leaderPass, false, undefined, undefined)
      assert.equal(sqliteAuth.setRole('leader_one', 'leader'), true)

      const sqliteMemberSession = sqliteAuth.current(memberReg.token)
      const sqliteLeaderSession = sqliteAuth.current(leaderReg.token)
      assert.ok(sqliteMemberSession)
      assert.ok(sqliteLeaderSession)
      assert.equal(sqliteLeaderSession.user.role, 'leader')

      const legacyToken = randomBytes(32).toString('base64url')
      const legacyOwnerId = sessionDigest(legacyToken)
      store.createSession(legacyOwnerId)

      const concurrentLegacyToken = randomBytes(32).toString('base64url')
      const concurrentLegacyOwnerId = sessionDigest(concurrentLegacyToken)
      store.createSession(concurrentLegacyOwnerId)

      const migrationClient = await pool.connect()
      try {
        await migrateSqliteToPostgres(sqlite, migrationClient, schema, { apply: true })
        schemaOwned = true
      } finally {
        migrationClient.release()
      }

      const pgAuth = await PostgresAccountAuth.create(pool, schema, '', 'member')

      await t.test('rejects invalid schema names', async () => {
        assert.throws(() => new PostgresAccountAuth(pool, 'public', '', 'member'))
        assert.throws(() => new PostgresAccountAuth(pool, 'leader_test_', '', 'member'))
        assert.throws(() => new PostgresAccountAuth(pool, 'leader_test_Invalid', '', 'member'))
        await assert.rejects(() => PostgresAccountAuth.create(pool, 'leader_test_bad;drop', '', 'member'))
      })

      await t.test('preserves migrated session tokens, roles, setRole, allowlist, and defaultRole', async () => {
        const pgMember = await pgAuth.current(memberReg.token)
        assert.deepEqual(pgMember, sqliteMemberSession)

        const pgLeader = await pgAuth.current(leaderReg.token)
        assert.deepEqual(pgLeader, sqliteLeaderSession)

        assert.equal(await pgAuth.setRole('member_one', 'leader'), true)
        assert.equal((await pgAuth.current(memberReg.token))?.user.role, 'leader')
        assert.equal(await pgAuth.setRole('member_one', 'member'), true)
        assert.equal((await pgAuth.current(memberReg.token))?.user.role, 'member')
        assert.equal(await pgAuth.setRole('missing_account', 'leader'), false)

        const allowlistAuth = await PostgresAccountAuth.create(pool, schema, 'member_one', 'member')
        assert.equal((await allowlistAuth.current(memberReg.token))?.user.role, 'leader')

        await assert.rejects(
          () => PostgresAccountAuth.create(pool, schema, 'unknown_leader', 'member'),
          /WORKBENCH_LEADER_USERNAMES must contain only existing accounts\./,
        )

        const defaultLeaderAuth = await PostgresAccountAuth.create(pool, schema, '', 'leader')
        assert.equal((await defaultLeaderAuth.current(memberReg.token))?.user.role, 'leader')
      })

      await t.test('handles password failure, login rotation, revoke, and rate limit', async () => {
        await assert.rejects(
          () => pgAuth.login('member_one', 'WrongPassword#9', undefined),
          (error) => {
            assertRequestError(error, 401, 'INVALID_CREDENTIALS')
            return true
          },
        )
        await assert.rejects(
          () => pgAuth.login('no_such_user', memberPass, undefined),
          (error) => {
            assertRequestError(error, 401, 'INVALID_CREDENTIALS')
            return true
          },
        )

        const rotated = await pgAuth.login('member_one', memberPass, memberReg.token)
        assert.equal(rotated.user.id, memberReg.user.id)
        assert.equal(rotated.user.role, 'member')
        assert.equal(await pgAuth.current(memberReg.token), undefined)
        assert.equal((await pgAuth.current(rotated.token))?.user.id, memberReg.user.id)

        await pgAuth.revoke(rotated.token)
        assert.equal(await pgAuth.current(rotated.token), undefined)

        pgAuth.limit('test-client', 2)
        pgAuth.limit('test-client', 2)
        assert.throws(
          () => pgAuth.limit('test-client', 2),
          (error) => {
            assertRequestError(error, 429, 'AUTH_RATE_LIMITED')
            return true
          },
        )
      })

      await t.test('handles legacy owner lookup, claim, and sequential conflict', async () => {
        assert.equal(await pgAuth.legacyOwner(legacyToken), legacyOwnerId)

        const claimed = await pgAuth.register('legacy_owner', 'SyntheticClaim#3', true, legacyToken, undefined)
        const claimedSession = await pgAuth.current(claimed.token)
        assert.equal(claimedSession?.ownerId, legacyOwnerId)
        assert.equal(await pgAuth.legacyOwner(legacyToken), undefined)

        await assert.rejects(
          () => pgAuth.register('legacy_second', 'SyntheticClaim#4', true, legacyToken, undefined),
          (error) => {
            assertRequestError(error, 409, 'LEGACY_UNAVAILABLE')
            return true
          },
        )
      })

      await t.test('handles concurrent legacy claim and duplicate username registration safely', async () => {
        const legacyRace = await Promise.allSettled([
          pgAuth.register('claim_race_a', 'SyntheticRace#5', true, concurrentLegacyToken, undefined),
          pgAuth.register('claim_race_b', 'SyntheticRace#6', true, concurrentLegacyToken, undefined),
        ])
        const legacyFulfilled = legacyRace.filter(
          (result): result is PromiseFulfilledResult<Awaited<ReturnType<PostgresAccountAuth['register']>>> =>
            result.status === 'fulfilled',
        )
        const legacyRejected = legacyRace.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        )
        assert.equal(legacyFulfilled.length, 1)
        assert.equal(legacyRejected.length, 1)
        const legacyWinner = legacyFulfilled[0]
        const legacyFailure = legacyRejected[0]
        assert.ok(legacyWinner)
        assert.ok(legacyFailure)
        assertRequestError(legacyFailure.reason, 409, 'LEGACY_UNAVAILABLE')

        const winnerSession = await pgAuth.current(legacyWinner.value.token)
        assert.equal(winnerSession?.ownerId, concurrentLegacyOwnerId)

        const usernameRace = await Promise.allSettled([
          pgAuth.register('dup_race_user', 'SyntheticRace#7', false, undefined, undefined),
          pgAuth.register('dup_race_user', 'SyntheticRace#8', false, undefined, undefined),
        ])
        const usernameFulfilled = usernameRace.filter(
          (result): result is PromiseFulfilledResult<Awaited<ReturnType<PostgresAccountAuth['register']>>> =>
            result.status === 'fulfilled',
        )
        const usernameRejected = usernameRace.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        )
        assert.equal(usernameFulfilled.length, 1)
        assert.equal(usernameRejected.length, 1)
        const usernameFailure = usernameRejected[0]
        assert.ok(usernameFailure)
        assertRequestError(usernameFailure.reason, 409, 'ACCOUNT_EXISTS')
      })
    } finally {
      sqlite.close()
      if (schemaOwned && schemaPattern.test(schema)) {
        const cleanupClient = await pool.connect()
        try {
          await cleanupClient.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
        } finally {
          cleanupClient.release()
        }
      }
      await pool.end()
    }
  },
)
