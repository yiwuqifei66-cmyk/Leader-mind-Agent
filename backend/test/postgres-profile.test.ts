import test from 'node:test'
import assert from 'node:assert/strict'
import { storageTarget } from '../src/database.js'
import { assertLocalServingTarget, localWikiSettings, pgProfile } from '../src/postgres/profile.js'
import { localAddress, productionAddress, rehearsalAddress, workbenchHosts } from '../src/postgres/address.js'

test('production uses a dedicated target and refuses rehearsal settings and offline writers', () => {
  const env = { NODE_ENV: 'production', WORKBENCH_STORAGE: 'postgres-production', WORKBENCH_PG_SCHEMA: 'leader_live',
    WORKBENCH_HOST: '0.0.0.0', WORKBENCH_PORT: '3001', WORKBENCH_TRUST_PROXY: 'true' }
  assert.equal(storageTarget(env).driver, 'postgres-production')
  assert.equal(pgProfile(env).database, 'leader_production')
  assert.equal(productionAddress(env).port, 3001)
  assert.throws(() => productionAddress({ ...env, WORKBENCH_TRUST_PROXY: 'false' }))
  assert.throws(() => storageTarget({ ...env, WORKBENCH_PG_TEST_URL: 'test' }))
  assert.throws(() => storageTarget({ ...env, WORKBENCH_PG_SCHEMA: 'leader_test_mock' }))
  assert.throws(() => storageTarget({ ...env, NODE_ENV: 'development' }))
  assert.throws(() => storageTarget({ ...env, WORKBENCH_STORAGE: 'postgres-offline-copy', NODE_ENV: 'migration' }))
})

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


test('workbench 3001 requires the verified live schema and preview never serves live data', () => {
  const live = 'leader_local_live_' + 'a'.repeat(32)
  const preview = 'leader_local_pre_' + 'b'.repeat(32)
  assertLocalServingTarget(live, 3001, live)
  assertLocalServingTarget(preview, 56550, undefined)
  assert.throws(() => assertLocalServingTarget(live, 3001, undefined))
  assert.throws(() => assertLocalServingTarget(live, 56550, live))
  assert.throws(() => assertLocalServingTarget(preview, 3001, preview))
  assert.throws(() => assertLocalServingTarget(live, 3001, live.replace(/a$/, 'b')))
  assert.deepEqual(localWikiSettings({ WORKBENCH_WIKI_REVIEWER_IDS: 'explicit' }), { wikiEnabled: true })
  assert.deepEqual(localWikiSettings({ WORKBENCH_WIKI_REVIEWER_IDS: '', WORKBENCH_WIKI_ENABLED: 'false' }), { wikiEnabled: false })
})


test('the local UI proxy preserves its Host while rehearsal and unrelated hosts stay isolated', () => {
  const defaults = workbenchHosts(3001, {})
  assert.ok(defaults.has('127.0.0.1:3001'))
  assert.ok(defaults.has('127.0.0.1:5173'))
  assert.equal(defaults.has('outside.invalid:5173'), false)
  assert.equal(defaults.has('127.0.0.1:56550'), false)
  assert.deepEqual([...workbenchHosts(56548, {})], ['127.0.0.1:56548'])
  assert.deepEqual([...workbenchHosts(56550, {})], ['127.0.0.1:56550'])
  assert.deepEqual([...workbenchHosts(3001, { WORKBENCH_UI_PORT: '5179' })], ['127.0.0.1:3001', '127.0.0.1:5179'])
  assert.throws(() => workbenchHosts(3001, { WORKBENCH_UI_PORT: '70000' }))
})
