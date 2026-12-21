import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { backupChanges, backupWorkbench, restoreWorkbench } from '../src/postgres/archive.js'
import { originColumns } from '../src/wiki-trace.js'
import { isolatedPg, pgOnly } from './isolated-pg.js'

for (const state of ['fresh', 'missing', 'legacy']) {
  test('O01 full and incremental link recovery: ' + state, pgOnly, async () => {
    await isolatedPg(async (store, client, schema) => {
      const target = 'leader_test_ra_' + randomUUID().replaceAll('-', '')
      const folder = mkdtempSync(join(tmpdir(), 'leader-links-'))
      const base = join(folder, 'base.json')
      const delta = join(folder, 'changes.json')
      const db = openDatabase(':memory:')
      const app = createApp({ db, wikiEnabled: true, wikiMaintenanceEnabled: false })
      const insert = (name: string, id: string) => client.query(
        `INSERT INTO "${name}".wiki_origin_links (${originColumns.join(',')})
         VALUES ($1,'1','p1','digest','original','1','p1','source') RETURNING rowid`, [id])
      let restored = false
      try {
        if (state === 'missing') await client.query('DROP TABLE wiki_origin_links')
        if (state === 'legacy') {
          await insert(schema, 'legacy')
          await client.query('ALTER TABLE wiki_origin_links DROP COLUMN rowid')
        }
        await store.wiki.drafts(true, () => null)
        const first = await insert(schema, 'first')
        await store.wiki.drafts(true, () => null)
        assert.equal((await client.query("SELECT rowid FROM wiki_origin_links WHERE document_id='first'")).rows[0].rowid,
          first.rows[0].rowid)
        await backupWorkbench(client, schema, base)
        await insert(schema, 'second')
        await backupChanges(client, schema, base, delta)
        const check = await restoreWorkbench(client, db, target, base, delta)
        restored = true
        assert.ok(check.verified)
        await insert(target, 'after')
        await assert.rejects(insert(target, 'after'), { code: '23505' })
        const rows = await client.query(`SELECT DISTINCT rowid FROM "${target}".wiki_origin_links`)
        assert.equal(rows.rowCount, state === 'legacy' ? 4 : 3)
      } finally {
        if (restored) await client.query('DROP SCHEMA "' + target + '" CASCADE')
        await app.close()
        db.close()
        rmSync(folder, { recursive: true, force: true })
      }
    })
  })
}
