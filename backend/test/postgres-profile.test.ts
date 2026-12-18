import test from 'node:test'
import assert from 'node:assert/strict'
import { storageTarget } from '../src/database.js'
import { pgProfile } from '../src/postgres/profile.js'
import { localAddress, rehearsalAddress } from '../src/postgres/address.js'

test('local workbench and disposable rehearsals use disjoint targets and ports', () => {
  const env = { WORKBENCH_STORAGE: 'postgres-local', WORKBENCH_PG_SCHEMA: 'leader_local_ready' }
  assert.deepEqual(storageTarget(env), { driver: 'postgres-local', schema: 'leader_local_ready' })
  assert.equal(pgProfile(env).port, 56549)
  assert.equal(pgProfile(env).database, 'leader_workbench')
  assert.equal(pgProfile({}).port, 56547)
  assert.throws(() => storageTarget({ ...env, WORKBENCH_PG_SCHEMA: 'leader_test_bad' }))
  assert.throws(() => storageTarget({ ...env, WORKBENCH_STORAGE: 'postgres-rehearsal' }))
  assert.throws(() => storageTarget({ ...env, WORKBENCH_PG_TEST_URL: 'not-a-workbench' }))
  for (const NODE_ENV of ['production', 'test']) assert.throws(() => storageTarget({ ...env, NODE_ENV }))
  assert.equal(localAddress({}).port, 3001)
  assert.throws(() => localAddress({ WORKBENCH_HOST: '0.0.0.0' }))
  assert.throws(() => localAddress({ WORKBENCH_PORT: '56548' }))
  assert.throws(() => rehearsalAddress({ WORKBENCH_PORT: '3001' }))
  assert.throws(() => localAddress({ WORKBENCH_TRUST_PROXY: 'true' }))
})
