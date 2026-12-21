// node --import tsx scripts/measure-password.mjs
// No server or user data. Execute inside the intended resource limits.
import { performance } from 'node:perf_hooks'
import { AccountAuth } from '../backend/src/account-auth.ts'
import { openDatabase } from '../backend/src/database.ts'
import { WorkbenchStore } from '../backend/src/workbench-store.ts'

const db = openDatabase(':memory:')
try {
  new WorkbenchStore(db)
  const auth = new AccountAuth(db)
  const name = i => 'synthetic.' + i
  const phrase = i => 'Synthetic phrase for the classroom demo ' + i
  for (let i = 0; i < 8; i++) await auth.register(name(i), phrase(i), false, undefined, undefined)
  for (const concurrency of [1, 2, 4, 8]) {
    const samples = []
    let failures = 0
    for (let run = 0; run < 16; run += concurrency) {
      await Promise.all(Array.from({ length: concurrency }, async (_, i) => {
        const id = (run + i) % 8
        const start = performance.now()
        try {
          const login = await auth.login(name(id), phrase(id), undefined)
          if (!auth.current(login.token)) failures++
          auth.revoke(login.token)
        } catch { failures++ }
        samples.push(Math.round(performance.now() - start))
      }))
    }
    samples.sort((a, b) => a - b)
    console.log(JSON.stringify({ concurrency, samples: samples.length, failures, p50ms: samples[7], p95ms: samples[15],
      peakProcessMiB: Math.ceil(process.resourceUsage().maxRSS / 1024) }))
    if (failures) process.exitCode = 1
  }
} finally {
  db.close()
}
