import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { accountCookie, AccountAuth } from '../src/account-auth.js'
import type { ModelClient, ModelRequest } from '../src/agent/model-client.js'
import { createApp } from '../src/app.js'
import type { Run, Submission } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { WikiStore, type WikiDraft, type WikiPage } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const ONLINE_SCOPE = '{"campus":{"kind":"all"},"format":"online"}'
const MAIN_QUESTION = '线上班每学期几次口语测评，学费包含测评费吗？'

type ObservedPassage = {
  referenceId: string
  documentId: string
  version: string
  title: string
  section: string
  status: string
  visibility?: string
  category: string
  excerpt: string
}

type GuideSourceRef = {
  ordinal: string
  documentId: string
  version: string
  passageId: string
  referenceId: string | null
}

type MappedGuide = {
  id: string
  version: number
  title: string
  body: string
  sourceReferences: GuideSourceRef[]
}

type QaCallRecord = {
  hasWikiGuides: boolean
  guides: MappedGuide[]
  observations: ObservedPassage[]
  remainingToolCalls: number
}

function policyDoc(opts: {
  id: string
  version?: string
  title: string
  section: string
  text: string
  status?: 'reviewed' | 'sample'
  scope?: string
}) {
  return [
    '---',
    `id: ${opts.id}`,
    `version: ${opts.version ?? '1'}`,
    `title: ${opts.title}`,
    'source: 合成试点夹具',
    `status: ${opts.status ?? 'reviewed'}`,
    ...(opts.scope ? [`scope: ${opts.scope}`] : []),
    '---',
    '',
    `## ${opts.section}`,
    opts.text,
  ].join('\n')
}

function seedPilotCorpus(db: ReturnType<typeof openDatabase>, knowledge: KnowledgeStore) {
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-a-schedule',
    title: '线上班教学安排',
    section: '课程与测评',
    text: '线上班每学期 12 次常规课，另安排 2 次口语测评。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-b-tuition',
    title: '线上班收费标准',
    section: '学费与测评费',
    text: '线上班每学期学费 1,200 元，已包含当学期口语测评费用。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-c-legacy-fee',
    version: '1',
    title: '旧版测评收费说明',
    section: '历史标准',
    text: '每次测评另收 50 元。',
    scope: ONLINE_SCOPE,
  }))
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-c-legacy-fee',
    version: '2',
    title: '旧版测评收费说明',
    section: '作废声明',
    text: '旧版另收测评费条款已废止，现行费用标准以线上班收费标准为准。',
    scope: ONLINE_SCOPE,
  }))
  db.exec('BEGIN IMMEDIATE')
  try {
    knowledge.insertLeaderScript(
      {
        documentId: 'leader-script-pilot-d',
        title: '口语测评沟通案例',
        scope: { campus: { kind: 'all' }, format: 'online' },
      },
      '## 核心话术\n去年有位老师说这次没另收钱。',
      [{ section: '核心话术', text: '去年有位老师说这次没另收钱。' }],
      null,
    )
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-e-process',
    title: '线上班测评执行流程',
    section: '测评执行',
    text: '线上班由任课老师安排测评，现场不收款。',
    scope: ONLINE_SCOPE,
  }))
}

test('W1 end-to-end scenario lifecycle: overlap dedup, reject/replay, publish, QA, wiki-off parity, and B v2 stale fallback', async t => {
  const db = openDatabase(':memory:')
  new WorkbenchStore(db)
  const knowledge = new KnowledgeStore(db)
  seedPilotCorpus(db, knowledge)

  const accounts = new AccountAuth(db, '', 'leader')
  async function register(name: string) {
    const { user, token } = await accounts.register(name, 'synthetic-test-only', false, undefined, undefined)
    return { cookie: `${accountCookie}=${token}`, 'x-workbench-account': user.id }
  }
  const reviewer = await register('lifecycle-reviewer')
  const teacher = await register('lifecycle-teacher')
  const reviewerIds = [reviewer['x-workbench-account']]

  // Deterministic barrier so the two duplicate creation requests genuinely overlap inside model.generate.
  let overlapExpected = 2
  let overlapArrived = 0
  let releaseOverlap: (() => void) | undefined
  const overlapPromise = new Promise<void>(resolve => {
    releaseOverlap = resolve
  })

  let scenarioModelCalls = 0
  const qaCalls: QaCallRecord[] = []

  const model: ModelClient = {
    async generate(request: ModelRequest) {
      const parsed = JSON.parse(request.input) as Record<string, unknown>

      // Scenario draft creation branch: derive verifiedItems strictly from raw input sources.
      if (Array.isArray(parsed.sources)) {
        scenarioModelCalls += 1
        if (overlapExpected > 1) {
          overlapArrived += 1
          if (overlapArrived >= overlapExpected) {
            overlapExpected = 1
            releaseOverlap?.()
          }
          await overlapPromise
        }
        const rawSources = parsed.sources as Array<{ ordinal: string; title: string; section: string; text: string }>
        const topic = String(parsed.topic ?? '').trim()
        const sampleQuestions = Array.isArray(parsed.sampleQuestions)
          ? parsed.sampleQuestions.map(q => String(q).trim()).filter(Boolean)
          : []
        return {
          title: topic,
          aliases: [...new Set([topic, ...sampleQuestions])],
          verifiedItems: rawSources.map(src => {
            const excerpt = src.text.trim().replace(/。$/u, '')
            return { source: src.ordinal, statement: excerpt, quote: excerpt }
          }),
          exceptions: [],
          conflicts: [],
          unknowns: [],
          links: [],
          issues: [],
        }
      }

      // QA branch: strictly driven by actual raw observations & mapped wikiGuides.
      const hasWikiGuides = 'wikiGuides' in parsed
      const guides = hasWikiGuides ? (parsed.wikiGuides as MappedGuide[]) : []
      const observations = (Array.isArray(parsed.observations) ? parsed.observations : []) as ObservedPassage[]
      const remainingToolCalls = Number(parsed.remainingToolCalls)
      qaCalls.push({ hasWikiGuides, guides, observations, remainingToolCalls })

      const reviewedPolicies = observations.filter(
        o => o.status === 'reviewed' && o.category === 'policy' && o.visibility !== 'personal',
      )
      const obsA = reviewedPolicies.find(o => o.documentId === 'pilot-a-schedule')
      const obsB = reviewedPolicies.find(o => o.documentId === 'pilot-b-tuition')

      if (!obsA || !obsB) {
        assert.ok(remainingToolCalls > 0, 'Expected remaining tool budget for direct retrieval')
        return {
          action: 'search_knowledge',
          query: '线上班 口语测评 学费',
          campus: null,
          format: 'online',
          documentId: null,
          section: null,
          kind: null,
          title: null,
          paragraphs: null,
          deliverableKind: null,
          referenceIds: null,
          followUp: null,
          conversationMode: null,
        }
      }

      const byRef = new Map(observations.map(o => [o.referenceId, o]))
      let refA = obsA.referenceId
      let refB = obsB.referenceId
      if (guides.length > 0) {
        const mappedA = guides[0]!.sourceReferences.find(r => r.documentId === 'pilot-a-schedule')?.referenceId
        const mappedB = guides[0]!.sourceReferences.find(r => r.documentId === 'pilot-b-tuition')?.referenceId
        assert.ok(mappedA && byRef.has(mappedA), 'Expected mapped S-ordinal referenceId for A')
        assert.ok(mappedB && byRef.has(mappedB), 'Expected mapped S-ordinal referenceId for B')
        refA = mappedA
        refB = mappedB
      }

      const textA = byRef.get(refA)!.excerpt
      const textB = byRef.get(refB)!.excerpt
      const title = textB.includes('已包含')
        ? '线上班每学期 2 次口语测评，学费已包含测评费'
        : textB.includes('另收')
          ? '线上班每学期 2 次口语测评，口语测评另收每次 80 元'
          : '线上班口语测评与收费标准'

      return {
        action: 'answer',
        kind: 'answered',
        title,
        deliverableKind: 'steps',
        paragraphs: [textA, textB],
        referenceIds: [refA, refB],
        followUp: null,
        query: null,
        campus: null,
        format: null,
        documentId: null,
        section: null,
        conversationMode: null,
      }
    },
  }

  const appOn = createApp({
    db,
    model,
    accountLogin: true,
    defaultRole: 'leader',
    chunkDelay: 0,
    wikiEnabled: true,
    wikiReviewerIds: reviewerIds,
    memoryExtractor: async () => [],
  })
  const appOff = createApp({
    db,
    model,
    accountLogin: true,
    defaultRole: 'leader',
    chunkDelay: 0,
    wikiEnabled: false,
    wikiReviewerIds: reviewerIds,
    memoryExtractor: async () => [],
  })
  t.after(async () => {
    await appOff.close()
    await appOn.close()
    db.close()
  })

  type TestApp = ReturnType<typeof createApp>

  function wikiApi(
    app: TestApp,
    path: string,
    payload?: object,
    method: 'GET' | 'POST' | 'PATCH' = payload ? 'POST' : 'GET',
    headers = reviewer,
  ) {
    return app.inject({ method, url: '/api/wiki' + path, headers, payload })
  }

  async function askFresh(app: TestApp, question: string) {
    const convId = randomUUID()
    const created = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: teacher,
      payload: { id: convId },
    })
    assert.equal(created.statusCode, 200, created.body)
    const sent = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convId}/messages`,
      headers: teacher,
      payload: { requestId: randomUUID(), question },
    })
    assert.equal(sent.statusCode, 202, sent.body)
    const runUrl = '/api/runs/' + sent.json<Submission>().runId
    await app.inject({ url: runUrl + '/events', headers: teacher })
    const run = (await app.inject({ url: runUrl, headers: teacher })).json<Run>()
    assert.equal(run.status, 'completed', JSON.stringify(run.error))
    assert.ok(run.answer)
    return { convId, run, answer: run.answer }
  }

  const sourcesAB = [
    { documentId: 'pilot-a-schedule', version: '1', passageId: 'p1' },
    { documentId: 'pilot-b-tuition', version: '1', passageId: 'p1' },
  ]

  // 1. Overlapping duplicate parallel creation requests via routes -> single pending draft.
  const rejectedTopic = '线上班口语测评与费用初稿'
  const [dupRes1, dupRes2] = await Promise.all([
    wikiApi(appOn, '/scenarios', {
      topic: rejectedTopic,
      sampleQuestions: [MAIN_QUESTION],
      sources: sourcesAB,
    }),
    wikiApi(appOn, '/scenarios', {
      topic: `  ${rejectedTopic}  `,
      sampleQuestions: [MAIN_QUESTION],
      sources: [sourcesAB[1]!, sourcesAB[0]!],
    }),
  ])
  assert.equal(dupRes1.statusCode, 200, dupRes1.body)
  assert.equal(dupRes2.statusCode, 200, dupRes2.body)
  const pendingDraft1 = dupRes1.json<WikiDraft>()
  const pendingDraft2 = dupRes2.json<WikiDraft>()
  assert.equal(pendingDraft1.id, pendingDraft2.id)
  assert.equal(pendingDraft1.revision, 1)
  assert.equal(overlapArrived, 2)

  const stateAfterOverlap = (await wikiApi(appOn, '')).json<{
    pages: Array<WikiPage & { version: number; stale: boolean }>
    drafts: WikiDraft[]
  }>()
  assert.equal(stateAfterOverlap.drafts.length, 1)
  assert.equal(stateAfterOverlap.pages.length, 0)

  // 2. Reject pending draft and verify replay protection (409, no model call).
  const rejectRes = await wikiApi(appOn, `/drafts/${pendingDraft1.id}/reject`, { revision: pendingDraft1.revision })
  assert.equal(rejectRes.statusCode, 200, rejectRes.body)

  const callsBeforeRejectedReplay = scenarioModelCalls
  const rejectedReplay = await wikiApi(appOn, '/scenarios', {
    topic: rejectedTopic,
    sampleQuestions: [MAIN_QUESTION],
    sources: sourcesAB,
  })
  assert.equal(rejectedReplay.statusCode, 409)
  assert.equal(rejectedReplay.json().error.code, 'WIKI_SCENARIO_EXISTS')
  assert.equal(scenarioModelCalls, callsBeforeRejectedReplay)

  // 3. Create and approve a new proposal with a different topic.
  const publishedTopic = '线上班口语测评与学费包含说明'
  const createRes = await wikiApi(appOn, '/scenarios', {
    topic: publishedTopic,
    sampleQuestions: [MAIN_QUESTION],
    sources: sourcesAB,
  })
  assert.equal(createRes.statusCode, 200, createRes.body)
  const publishedDraft = createRes.json<WikiDraft>()
  assert.notEqual(publishedDraft.page.id, pendingDraft1.page.id)
  assert.match(publishedDraft.page.body, /\[S1\]/u)
  assert.match(publishedDraft.page.body, /\[S2\]/u)

  const draftSources = (await wikiApi(appOn, `/drafts/${publishedDraft.id}/sources`)).json<{
    sources: Array<{ ordinal: string; documentId: string; version: string; passageId: string }>
  }>()
  assert.deepEqual(
    draftSources.sources.map(s => `${s.ordinal}:${s.documentId}@${s.version}#${s.passageId}`),
    ['S1:pilot-a-schedule@1#p1', 'S2:pilot-b-tuition@1#p1'],
  )

  const approveRes = await wikiApi(appOn, `/drafts/${publishedDraft.id}/approve`, { revision: publishedDraft.revision })
  assert.equal(approveRes.statusCode, 200, approveRes.body)

  const pageId = publishedDraft.page.id
  const stateAfterApprove = (await wikiApi(appOn, '')).json<{
    pages: Array<WikiPage & { version: number; stale: boolean }>
    drafts: WikiDraft[]
  }>()
  assert.equal(stateAfterApprove.drafts.length, 0)
  assert.equal(stateAfterApprove.pages.length, 1)
  assert.equal(stateAfterApprove.pages[0]!.id, pageId)
  assert.equal(stateAfterApprove.pages[0]!.version, 1)
  assert.equal(stateAfterApprove.pages[0]!.stale, false)

  const historyBeforeOff = (await wikiApi(appOn, `/pages/${pageId}/history`)).json<{
    versions: Array<WikiPage & { version: number }>
  }>()
  assert.equal(historyBeforeOff.versions.length, 1)
  assert.equal(historyBeforeOff.versions[0]!.version, 1)

  // 4. Normal teacher message on wiki-enabled app hits published scenario with A+B sourceReferences.
  const qaStartPublished = qaCalls.length
  const onResult = await askFresh(appOn, MAIN_QUESTION)
  const publishedCalls = qaCalls.slice(qaStartPublished)
  assert.equal(publishedCalls.length, 1)
  assert.equal(publishedCalls[0]!.hasWikiGuides, true)
  assert.equal(publishedCalls[0]!.remainingToolCalls, 2)
  assert.equal(publishedCalls[0]!.guides.length, 1)
  const activeGuide = publishedCalls[0]!.guides[0]!
  assert.equal(activeGuide.id, pageId)
  assert.equal(activeGuide.version, 1)
  assert.deepEqual(
    activeGuide.sourceReferences.map(r => `${r.ordinal}:${r.documentId}@${r.version}#${r.passageId}`),
    ['S1:pilot-a-schedule@1#p1', 'S2:pilot-b-tuition@1#p1'],
  )
  assert.ok(activeGuide.sourceReferences.every(r => typeof r.referenceId === 'string' && r.referenceId.length > 0))
  assert.equal(onResult.answer.kind, 'answered')
  assert.deepEqual(
    onResult.answer.citations.map(c => [c.documentId, c.version, c.passageId]).sort(),
    [['pilot-a-schedule', '1', 'p1'], ['pilot-b-tuition', '1', 'p1']],
  )
  assert.match(onResult.answer.steps.join('\n'), /已包含当学期口语测评费用/u)

  // 5. Separate app on same DB with wikiEnabled:false omits guides, uses direct retrieval, preserves history.
  const offAccess = await wikiApi(appOff, '/access')
  assert.equal(offAccess.statusCode, 200)
  assert.deepEqual(offAccess.json(), { canReview: false })

  const qaStartOff = qaCalls.length
  const offResult = await askFresh(appOff, MAIN_QUESTION)
  const offCalls = qaCalls.slice(qaStartOff)
  assert.equal(offCalls.length, 2)
  assert.equal(offCalls[0]!.hasWikiGuides, false)
  assert.equal(offCalls[0]!.remainingToolCalls, 3)
  assert.equal(offCalls[0]!.observations.length, 0)
  assert.equal(offCalls[1]!.hasWikiGuides, false)
  assert.equal(offCalls[1]!.remainingToolCalls, 2)
  assert.equal(offResult.answer.kind, 'answered')
  assert.deepEqual(
    offResult.answer.citations.map(c => [c.documentId, c.version, c.passageId]).sort(),
    [['pilot-a-schedule', '1', 'p1'], ['pilot-b-tuition', '1', 'p1']],
  )

  const historyAfterOff = (await wikiApi(appOn, `/pages/${pageId}/history`)).json<{
    versions: Array<WikiPage & { version: number }>
  }>()
  assert.deepEqual(historyAfterOff, historyBeforeOff)

  // 6. Replace B with v2 (changed explicit fee clause); verify first app skips stale guide,
  //    drops old content, cites B v2 p1 via direct retrieval, and retains stale page history.
  knowledge.importMarkdown(policyDoc({
    id: 'pilot-b-tuition',
    version: '2',
    title: '线上班收费标准',
    section: '学费与测评费',
    text: '线上班每学期学费 1,200 元，口语测评另收每次 80 元。',
    scope: ONLINE_SCOPE,
  }))

  const stateAfterChange = (await wikiApi(appOn, '')).json<{
    pages: Array<WikiPage & { version: number; stale: boolean }>
  }>()
  assert.equal(stateAfterChange.pages.length, 1)
  assert.equal(stateAfterChange.pages[0]!.id, pageId)
  assert.equal(stateAfterChange.pages[0]!.stale, true)
  assert.equal(new WikiStore(db).current(pageId), null)

  const historyAfterChange = (await wikiApi(appOn, `/pages/${pageId}/history`)).json<{
    versions: Array<WikiPage & { version: number }>
  }>()
  assert.deepEqual(historyAfterChange, historyBeforeOff)

  const qaStartPostChange = qaCalls.length
  const postChangeResult = await askFresh(appOn, MAIN_QUESTION)
  const postChangeCalls = qaCalls.slice(qaStartPostChange)
  assert.equal(postChangeCalls.length, 2)
  assert.equal(postChangeCalls[0]!.hasWikiGuides, false)
  assert.equal(postChangeCalls[0]!.remainingToolCalls, 3)
  assert.equal(postChangeCalls[0]!.observations.length, 0)
  assert.equal(postChangeCalls[1]!.hasWikiGuides, false)
  assert.equal(postChangeCalls[1]!.remainingToolCalls, 2)
  assert.ok(!postChangeCalls[1]!.observations.some(o => o.documentId === 'pilot-b-tuition' && o.version === '1'))
  assert.ok(postChangeCalls[1]!.observations.some(o => o.documentId === 'pilot-b-tuition' && o.version === '2'))

  assert.equal(postChangeResult.answer.kind, 'answered')
  const postChangeVisible = [
    postChangeResult.answer.title,
    ...postChangeResult.answer.steps,
    postChangeResult.answer.deliverable?.text ?? '',
  ].join('\n')
  assert.doesNotMatch(postChangeVisible, /已包含当学期口语测评费用|学费已包含测评费/u)
  assert.match(postChangeVisible, /口语测评另收每次\s*80\s*元/u)
  const postChangeCitations = postChangeResult.answer.citations.map(c => [c.documentId, c.version, c.passageId]).sort()
  assert.deepEqual(postChangeCitations, [['pilot-a-schedule', '1', 'p1'], ['pilot-b-tuition', '2', 'p1']])

  t.diagnostic(JSON.stringify({
    draftBody: publishedDraft.page.body,
    page: { id: pageId, version: activeGuide.version },
    mappings: activeGuide.sourceReferences.map(r => ({
      ordinal: r.ordinal,
      source: `${r.documentId}@${r.version}#${r.passageId}`,
      referenceId: r.referenceId,
    })),
    publishedCitations: onResult.answer.citations.map(c => `${c.documentId}@${c.version}#${c.passageId}`),
    switchOff: {
      hasWikiGuides: offCalls.map(c => c.hasWikiGuides),
      turns: offCalls.length,
      citations: offResult.answer.citations.map(c => `${c.documentId}@${c.version}#${c.passageId}`),
      historyVersions: historyAfterOff.versions.map(v => v.version),
    },
    postChange: {
      pageStale: stateAfterChange.pages[0]!.stale,
      historyRetainedVersions: historyAfterChange.versions.map(v => v.version),
      hasWikiGuides: postChangeCalls.map(c => c.hasWikiGuides),
      turns: postChangeCalls.length,
      title: postChangeResult.answer.title,
      citations: postChangeResult.answer.citations.map(c => `${c.documentId}@${c.version}#${c.passageId}`),
    },
  }))
})
