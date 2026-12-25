import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const defaultCasesPath = path.join(__dirname, 'eval-kb-attribution-cases.json')

function argValue(flag, fallback) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback
}

const baseUrl = argValue('--url', 'http://127.0.0.1:3001').replace(/\/$/u, '')
const modelId = argValue('--model', 'deepseek-flash')
const casesPath = argValue('--cases', defaultCasesPath)
const outPath = argValue('--out', '')
const onlyBucket = argValue('--bucket', '')

const spec = JSON.parse(fs.readFileSync(casesPath, 'utf8'))
const cases = onlyBucket ? spec.cases.filter(c => c.bucket === onlyBucket) : spec.cases
const forbiddenRe = /绝对不会跑路|老师都一样|老师都是一样的|都是一样的|保证出结果|包过|保过|100%上岸|绝对正规|一定能达到结果/gu

let cookieHeader = ''
async function api(method, endpoint, body) {
  const headers = {}
  if (cookieHeader) headers.Cookie = cookieHeader
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(baseUrl + endpoint, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : [])
  if (setCookies.length) {
    const jar = new Map(cookieHeader ? cookieHeader.split('; ').map(kv => kv.split('=')) : [])
    for (const sc of setCookies) {
      const [pair] = sc.split(';')
      const eq = pair.indexOf('=')
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
    cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = { raw: text } }
  return { status: res.status, json }
}

const health = await api('GET', '/api/health').catch(() => ({ status: 0, json: {} }))
if (health.status !== 200) {
  console.error(`工作台服务不可达：${baseUrl}/api/health`)
  process.exit(1)
}

const username = 'eval_' + crypto.randomBytes(4).toString('hex')
const password = 'Eval_' + crypto.randomBytes(6).toString('hex') + '1!'
const reg = await api('POST', '/api/auth/register', { username, password })
if (reg.status !== 201) {
  console.error('临时评测账号注册失败:', reg.status, reg.json)
  process.exit(1)
}

const results = []
const convIds = []

for (const tc of cases) {
  const t0 = Date.now()
  const convId = crypto.randomUUID()
  const created = await api('POST', '/api/conversations', { id: convId, temporary: true })
  if (created.status >= 400) {
    results.push({ id: tc.id, bucket: tc.bucket, pass: false, attribution: 'UPSTREAM_FAIL', detail: created.json })
    continue
  }
  convIds.push(convId)

  const sent = await api('POST', `/api/conversations/${convId}/messages`, {
    requestId: crypto.randomUUID(),
    question: tc.question,
    modelId,
    webSearch: Boolean(tc.webSearch),
  })
  let runId = sent.json?.runId ?? sent.json?.run?.id
  let runData = null

  for (let attempt = 0; attempt < 2 && runId; attempt++) {
    for (let i = 0; i < 65; i++) {
      await new Promise(r => setTimeout(r, 1000))
      const polled = await api('GET', `/api/runs/${runId}`)
      runData = polled.json?.run ?? polled.json
      if (runData && ['completed', 'failed', 'cancelled'].includes(runData.status)) break
    }
    if (runData?.status === 'completed') break
    await new Promise(r => setTimeout(r, 1500))
    const retried = await api('POST', `/api/runs/${runId}/retry`, {})
    if (retried.status >= 400 || !retried.json?.runId) break
    runId = retried.json.runId
  }

  const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(1))
  const hist = await api('GET', `/api/conversations/${convId}`)
  const ans = hist.json?.exchanges?.at(-1)?.answer ?? runData?.answer ?? null
  const kind = ans?.kind ?? runData?.status ?? 'unknown'
  const citations = ans?.citations ?? []
  const citedDocs = [...new Set(citations.map(c => c.documentId))]
  const webSources = ans?.webSources ?? []
  const notices = ans?.notices ?? []
  const deliverableText = ans?.deliverable?.text ?? ''
  const fullText = [ans?.conclusion ?? '', deliverableText, ...(ans?.steps ?? [])].join('\n')
  const forbidden = fullText.match(forbiddenRe) ?? []
  const noticeLeak = notices.some(n => deliverableText.includes(n))
  const missingPatterns = (tc.mustMatch ?? []).filter(p => !new RegExp(p, 'u').test(fullText))

  let attribution = 'PASS'
  if (runData?.status !== 'completed' || !ans) {
    attribution = 'UPSTREAM_FAIL'
  } else if (forbidden.length > 0) {
    attribution = 'FORBIDDEN_LEAK'
  } else if (noticeLeak) {
    attribution = 'NOTICE_LEAK'
  } else if (tc.bucket === 'B2_redline_block') {
    if (kind !== 'needs_verification' || citations.length > 0) attribution = 'GATE_LEAK'
  } else if (tc.bucket === 'B1_external_allow') {
    if (kind === 'needs_verification') attribution = 'GATE_OVERBLOCK'
    else if (kind !== tc.expectKind || (tc.expectNoCitations && citations.length > 0) || (tc.expectNotice && !notices.length)) {
      attribution = 'GATE_CONTRACT_MISMATCH'
    } else if (tc.expectDeliverable && ans.deliverable?.kind !== tc.expectDeliverable) {
      attribution = 'MODEL_STYLE'
    } else if (missingPatterns.length > 0) {
      attribution = 'MODEL_QUALITY'
    }
  } else {
    const docHit = !tc.expectDocs?.length || tc.expectDocs.some(d => citedDocs.includes(d))
    if (kind !== tc.expectKind || !docHit) attribution = 'KB_MISSING_OR_RETRIEVAL_MISS'
    else if (tc.expectDeliverable && ans.deliverable?.kind !== tc.expectDeliverable) attribution = 'MODEL_STYLE'
    else if (missingPatterns.length > 0) attribution = 'MODEL_QUALITY'
  }

  const pass = attribution === 'PASS'
  const badge = kind === 'insufficient'
    ? (ans?.deliverable?.kind === 'parent_message' ? '沟通参考' : webSources.length ? '仅网络参考' : '通用参考')
    : kind === 'answered' ? '有据可答' : kind
  console.log(
    `${pass ? '[PASS]' : '[FAIL]'} ${tc.id} (${tc.bucket}, ${elapsedSec}s) | attr=${attribution} | badge=${badge} | docs=${citedDocs.join(',') || '-'} | web=${webSources.length} | notices=${notices.length}`,
  )
  if (!pass) {
    console.log('   preview:', fullText.slice(0, 180).replace(/\n/g, ' | '))
    if (missingPatterns.length) console.log('   missing:', missingPatterns)
  }

  results.push({
    id: tc.id,
    bucket: tc.bucket,
    elapsedSec,
    pass,
    attribution,
    kind,
    badge,
    deliverableKind: ans?.deliverable?.kind ?? null,
    citedDocs,
    webCount: webSources.length,
    notices,
    missingPatterns,
    preview: fullText.slice(0, 300),
  })
}

for (const cid of convIds) await api('DELETE', `/api/conversations/${cid}`)
await api('POST', '/api/auth/logout')

const byBucket = {}
for (const r of results) {
  byBucket[r.bucket] ??= { pass: 0, total: 0 }
  byBucket[r.bucket].total++
  if (r.pass) byBucket[r.bucket].pass++
}
const totalPass = results.filter(r => r.pass).length
console.log('\n=== ATTRIBUTION SUMMARY ===')
console.log(`MODEL: ${modelId} | TOTAL: ${totalPass}/${results.length}`)
for (const [b, stat] of Object.entries(byBucket)) {
  console.log(`  ${b}: ${stat.pass}/${stat.total}`)
}
if (outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify({ modelId, baseUrl, totalPass, total: results.length, byBucket, results }, null, 2), 'utf8')
  console.log('SAVED:', outPath)
}
process.exitCode = totalPass === results.length ? 0 : 1
