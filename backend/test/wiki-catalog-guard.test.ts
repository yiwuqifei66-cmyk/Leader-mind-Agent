import assert from 'node:assert/strict'
import test from 'node:test'
import { RequestError } from '../src/contracts.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import { WikiBackgroundSlot } from '../src/wiki-bg-slot.js'
import { WikiCatalogStore } from '../src/wiki-catalog-store.js'
import { WikiMaintenanceService } from '../src/wiki-maintenance.js'
import { formatStructuredScenarioBody, scenarioPageIdFor } from '../src/wiki-scenario.js'
import { WikiStore, type WikiPage } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const ONLINE_SCOPE = '{"campus":{"kind":"all"},"format":"online"}'
const OFFLINE_SCOPE = '{"campus":{"kind":"all"},"format":"offline"}'

function policyMarkdown(opts: {
  id: string
  version?: string
  title: string
  scope?: string
  sections: Array<{ heading: string; text: string }>
}): string {
  return [
    '---',
    `id: ${opts.id}`,
    `version: ${opts.version ?? '1'}`,
    `title: ${opts.title}`,
    'source: W3 守卫合成夹具',
    'status: reviewed',
    ...(opts.scope ? [`scope: ${opts.scope}`] : []),
    '---',
    '',
    ...opts.sections.flatMap(sec => [`## ${sec.heading}`, sec.text, '']),
  ].join('\n')
}

function makeScenarioPage(opts: {
  title: string
  scopeLabel: string
  documentId: string
  version: string
  passageId: string
  statement: string
  quote: string
}): WikiPage {
  const sources = [{ documentId: opts.documentId, version: opts.version, passageId: opts.passageId }]
  return {
    id: scenarioPageIdFor(opts.title, sources),
    title: opts.title,
    kind: 'scenario',
    body: formatStructuredScenarioBody({
      scopeLabel: opts.scopeLabel,
      verifiedItems: [{ ordinal: 1, statement: opts.statement, quote: opts.quote }],
      exceptions: [],
      conflicts: [],
      unknowns: [],
    }),
    aliases: [],
    links: [],
    sources,
  }
}

function createHarness() {
  const db = openDatabase(':memory:')
  new WorkbenchStore(db)
  const knowledge = new KnowledgeStore(db)
  const wiki = new WikiStore(db)
  const catalog = new WikiCatalogStore(db, wiki)
  return { db, knowledge, wiki, catalog }
}

function waitTicks(ms = 40): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('WikiStore.proposeInTransaction enforces active transaction and decideProposal rolls back on invalid parent', (t) => {
  const { db, knowledge, wiki, catalog } = createHarness()
  t.after(() => db.close())

  knowledge.importMarkdown(policyMarkdown({
    id: 'doc-oral',
    title: '口语测评规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '测评步骤', text: '线上班口语测评需提前十分钟核对麦克风并记录测评打分表。' }],
  }))

  const source = { documentId: 'doc-oral', version: '1', passageId: 'p1' }
  const directPage = makeScenarioPage({
    title: '口语测评直写校验',
    scopeLabel: '全部校区 · 线上班',
    documentId: source.documentId,
    version: source.version,
    passageId: source.passageId,
    statement: '提前核对麦克风并记录打分表',
    quote: '线上班口语测评需提前十分钟核对麦克风并记录测评打分表',
  })

  assert.throws(
    () => wiki.proposeInTransaction(directPage, 'reviewer-1'),
    /requires an active SQLite transaction/i,
  )

  const offlineDir = catalog.ensureNode({
    parentId: null,
    kind: 'directory',
    title: '线下教务目录',
    summary: '线下班制度目录',
    scopeJson: OFFLINE_SCOPE,
    actor: 'reviewer-1',
  })

  const proposal = catalog.createProposal({
    kind: 'create_topic',
    dedupKey: 'guard-invalid-parent-topic',
    title: '口语测评主题',
    purpose: '操作指南',
    scopeJson: ONLINE_SCOPE,
    summary: '线上口语测评操作指南摘要',
    reason: '聚合口语测评制度',
    payload: {
      parentId: 'non-existent-parent',
      entries: [
        {
          purpose: '操作指南',
          pageTitle: '口语测评操作指南',
          action: 'create_draft',
          sources: [source],
          summary: '线上口语测评操作要点',
        },
      ],
    },
  })

  // Missing parentId must fail with 404 and leave zero drafts / zero nodes / pending proposal.
  assert.throws(
    () => catalog.decideProposal(proposal.id, { revision: 1, action: 'approve' }, 'reviewer-1'),
    (err: unknown) => err instanceof RequestError && err.statusCode === 404,
  )
  assert.equal(wiki.drafts().length, 0)
  assert.equal(catalog.getCatalogLayer({}).children.length, 1) // Only offlineDir
  assert.equal(catalog.listProposals('pending').length, 1)

  // Cross-scope edited parentId must fail with 400 WIKI_MIXED_SCOPE and roll back completely.
  assert.throws(
    () => catalog.decideProposal(
      proposal.id,
      { revision: 1, action: 'approve', edits: { parentId: offlineDir.id } },
      'reviewer-1',
    ),
    (err: unknown) => err instanceof RequestError && err.statusCode === 400 && err.code === 'WIKI_MIXED_SCOPE',
  )
  assert.equal(wiki.drafts().length, 0)
  assert.equal(catalog.getCatalogLayer({ parentId: offlineDir.id }).children.length, 0)
  assert.equal(catalog.listProposals('pending')[0]?.status, 'pending')

  // create_page_draft with non-existent or cross-scope editedTargetNodeId must also fail atomically.
  const draftProposal = catalog.createProposal({
    kind: 'create_page_draft',
    dedupKey: 'guard-invalid-target-draft',
    title: '口语测评单页',
    purpose: '操作指南',
    scopeJson: ONLINE_SCOPE,
    summary: '单页草稿摘要',
    reason: '新建单页',
    payload: { sources: [source] },
  })

  assert.throws(
    () => catalog.decideProposal(
      draftProposal.id,
      { revision: 1, action: 'approve', edits: { targetNodeId: 'missing-node-id' } },
      'reviewer-1',
    ),
    (err: unknown) => err instanceof RequestError && err.statusCode === 404,
  )
  assert.throws(
    () => catalog.decideProposal(
      draftProposal.id,
      { revision: 1, action: 'approve', edits: { targetNodeId: offlineDir.id } },
      'reviewer-1',
    ),
    (err: unknown) => err instanceof RequestError && err.statusCode === 400 && err.code === 'WIKI_MIXED_SCOPE',
  )
  assert.equal(wiki.drafts().length, 0)
})

test('decideProposal rolls back multi-entry create_topic atomically on second entry draft collision', (t) => {
  const { db, knowledge, wiki, catalog } = createHarness()
  t.after(() => db.close())

  knowledge.importMarkdown(policyMarkdown({
    id: 'doc-ops',
    title: '口语测评操作制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '测评操作', text: '测评老师需提前十分钟进入线上教室并完成录音自检。' }],
  }))
  knowledge.importMarkdown(policyMarkdown({
    id: 'doc-comm',
    title: '口语测评家长沟通制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '家长沟通', text: '测评结束后二十四小时内向家长发送文字反馈和建议。' }],
  }))

  const src1 = { documentId: 'doc-ops', version: '1', passageId: 'p1' }
  const src2 = { documentId: 'doc-comm', version: '1', passageId: 'p1' }

  // Pre-create a different pending W1 draft with the EXACT same page ID as entry 2 to force 409 collision.
  const collidingDraft = wiki.propose(makeScenarioPage({
    title: '口语测评家长沟通',
    scopeLabel: '全部校区 · 线上班',
    documentId: src2.documentId,
    version: src2.version,
    passageId: src2.passageId,
    statement: '人工已起草的不同内容，不能被覆盖',
    quote: '测评结束后二十四小时内向家长发送文字反馈和建议',
  }), 'human-editor')

  const proposal = catalog.createProposal({
    kind: 'create_topic',
    dedupKey: 'guard-multi-entry-collision',
    title: '口语测评双页主题',
    purpose: '操作与沟通',
    scopeJson: ONLINE_SCOPE,
    summary: '包含操作与沟通两页',
    reason: '拆分两个用途',
    payload: {
      parentId: null,
      entries: [
        {
          purpose: '操作指南',
          pageTitle: '口语测评操作',
          action: 'create_draft',
          sources: [src1],
          summary: '操作摘要',
        },
        {
          purpose: '家长沟通',
          pageTitle: '口语测评家长沟通',
          action: 'create_draft',
          sources: [src2],
          summary: '沟通摘要',
        },
      ],
    },
  })

  assert.throws(
    () => catalog.decideProposal(proposal.id, { revision: 1, action: 'approve' }, 'reviewer-1'),
    (err: unknown) => err instanceof RequestError && err.statusCode === 409 && err.code === 'PENDING_DRAFT_EXISTS',
  )

  // Entry 1's W1 draft, the topic node, and all catalog members must be rolled back!
  const remainingDrafts = wiki.drafts()
  assert.equal(remainingDrafts.length, 1)
  assert.equal(remainingDrafts[0]?.id, collidingDraft.id)
  assert.equal(catalog.getCatalogLayer({}).children.length, 0)
  const pending = catalog.listProposals('pending')
  assert.equal(pending.length, 1)
  assert.equal(pending[0]?.id, proposal.id)
  assert.equal(pending[0]?.revision, 1)
})

test('node IDs are unique per scope and mismatched parent/target/scope overwrites are rejected', (t) => {
  const { db, knowledge, catalog } = createHarness()
  t.after(() => db.close())

  knowledge.importMarkdown(policyMarkdown({
    id: 'doc-reimb-online',
    title: '线上报销规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '流程', text: '线上班报销需提交电子发票并在三个工作日内完成审批。' }],
  }))

  const onlineTopic = catalog.ensureNode({
    parentId: null,
    kind: 'topic',
    title: '报销流程',
    summary: '线上报销流程摘要',
    scopeJson: ONLINE_SCOPE,
    actor: 'reviewer-1',
  })
  const offlineTopic = catalog.ensureNode({
    parentId: null,
    kind: 'topic',
    title: '报销流程',
    summary: '线下报销流程摘要',
    scopeJson: OFFLINE_SCOPE,
    actor: 'reviewer-1',
  })

  assert.notEqual(onlineTopic.id, offlineTopic.id)

  // Reject explicit scope overwrite on existing node ID.
  assert.throws(
    () => catalog.ensureNode({
      id: onlineTopic.id,
      parentId: null,
      kind: 'topic',
      title: '报销流程',
      summary: '试图覆盖范围',
      scopeJson: OFFLINE_SCOPE,
      actor: 'reviewer-1',
    }),
    (err: unknown) => err instanceof RequestError && err.statusCode === 400 && err.code === 'WIKI_MIXED_SCOPE',
  )

  // Reject mismatched parentId on existing node ID.
  const otherOnlineDir = catalog.ensureNode({
    parentId: null,
    kind: 'directory',
    title: '财务总目录',
    summary: '财务目录',
    scopeJson: ONLINE_SCOPE,
    actor: 'reviewer-1',
  })
  assert.throws(
    () => catalog.ensureNode({
      id: onlineTopic.id,
      parentId: otherOnlineDir.id,
      kind: 'topic',
      title: '报销流程',
      summary: '试图改父节点',
      scopeJson: ONLINE_SCOPE,
      actor: 'reviewer-1',
    }),
    (err: unknown) => err instanceof RequestError && err.statusCode === 400,
  )

  // Reject cross-scope attach_member via edited targetNodeId.
  const attachProposal = catalog.createProposal({
    kind: 'attach_member',
    dedupKey: 'guard-attach-cross-scope',
    nodeId: onlineTopic.id,
    title: '挂接线上报销制度',
    purpose: '报销依据',
    scopeJson: ONLINE_SCOPE,
    summary: '线上报销制度',
    reason: '挂接到报销主题',
    payload: {
      targetNodeId: onlineTopic.id,
      sources: [{ documentId: 'doc-reimb-online', version: '1', passageId: 'p1' }],
    },
  })
  assert.throws(
    () => catalog.decideProposal(
      attachProposal.id,
      { revision: 1, action: 'approve', edits: { targetNodeId: offlineTopic.id } },
      'reviewer-1',
    ),
    (err: unknown) => err instanceof RequestError && err.statusCode === 400 && err.code === 'WIKI_MIXED_SCOPE',
  )

  // Reject mismatched edited targetNodeId on update_summary.
  const summaryProposal = catalog.createProposal({
    kind: 'update_summary',
    dedupKey: 'guard-summary-mismatch-target',
    nodeId: onlineTopic.id,
    title: '更新报销摘要',
    scopeJson: ONLINE_SCOPE,
    summary: '更新后的线上报销摘要',
    reason: '定期整理',
    payload: { targetNodeId: onlineTopic.id },
  })
  assert.throws(
    () => catalog.decideProposal(
      summaryProposal.id,
      { revision: 1, action: 'approve', edits: { targetNodeId: otherOnlineDir.id } },
      'reviewer-1',
    ),
    (err: unknown) => err instanceof RequestError && err.statusCode === 400,
  )
})

test('ANY stale member invalidates node/ancestor summaries, navigation, and redacts approved stale refs', (t) => {
  const { db, knowledge, catalog } = createHarness()
  t.after(() => db.close())

  knowledge.importMarkdown(policyMarkdown({
    id: 'doc-stale-a',
    title: '旧版试听制度A',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '规则A', text: '线上班试听课需提前二十四小时预约并确认教材版本。' }],
  }))
  knowledge.importMarkdown(policyMarkdown({
    id: 'doc-valid-b',
    title: '现行试听制度B',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '规则B', text: '试听结束后老师需填写学员英语水平评估记录表。' }],
  }))
  knowledge.importMarkdown(policyMarkdown({
    id: 'doc-valid-c',
    title: '现行排课制度C',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '排课', text: '线上班排课每周五前完成下周课表核对。' }],
  }))

  const parentDir = catalog.ensureNode({
    parentId: null,
    kind: 'directory',
    title: '教务总目录',
    summary: '教务总目录初始摘要',
    scopeJson: ONLINE_SCOPE,
    actor: 'reviewer-1',
  })

  const createProp = catalog.createProposal({
    kind: 'create_topic',
    dedupKey: 'guard-partial-stale-topic',
    title: '试听管理',
    purpose: '试听规范',
    scopeJson: ONLINE_SCOPE,
    summary: '包含旧版试听制度A与现行制度B的摘要',
    reason: '归类试听文档',
    payload: {
      parentId: parentDir.id,
      sources: [
        { documentId: 'doc-stale-a', version: '1', passageId: 'p1' },
        { documentId: 'doc-valid-b', version: '1', passageId: 'p1' },
      ],
    },
  })
  const approved = catalog.decideProposal(createProp.id, { revision: 1, action: 'approve' }, 'reviewer-1')
  const childTopicId = approved.nodeId!

  const siblingProp = catalog.createProposal({
    kind: 'create_topic',
    dedupKey: 'guard-healthy-sibling-topic',
    title: '排课管理',
    purpose: '排课规范',
    scopeJson: ONLINE_SCOPE,
    summary: '现行排课制度摘要',
    reason: '归类排课文档',
    payload: {
      parentId: null,
      sources: [{ documentId: 'doc-valid-c', version: '1', passageId: 'p1' }],
    },
  })
  const siblingApproved = catalog.decideProposal(siblingProp.id, { revision: 1, action: 'approve' }, 'reviewer-1')
  const siblingTopicId = siblingApproved.nodeId!

  // Establish navigation links from both childTopic and parentDir to siblingTopic.
  const childLink = catalog.tryCreateAutoNavigationLink({
    sourceKind: 'node',
    sourceId: childTopicId,
    targetKind: 'node',
    targetId: siblingTopicId,
    reason: '试听与排课衔接',
    actor: 'catalog-auto',
  })
  const parentLink = catalog.tryCreateAutoNavigationLink({
    sourceKind: 'node',
    sourceId: parentDir.id,
    targetKind: 'node',
    targetId: siblingTopicId,
    reason: '总目录关联排课',
    actor: 'catalog-auto',
  })
  assert.equal(childLink.created, true)
  assert.equal(parentLink.created, true)

  // Before withdrawal, summaries and both links are visible.
  assert.ok(catalog.getCatalogLayer({ parentId: childTopicId }).summary.includes('旧版试听制度A'))
  assert.ok(catalog.getCatalogLayer({ parentId: parentDir.id }).summary.includes('试听管理'))
  assert.equal(catalog.getCatalogLayer({}).links.length, 2)

  // Withdraw ONLY doc-stale-a; doc-valid-b remains active (partial membership staleness!).
  assert.equal(knowledge.withdraw('doc-stale-a', '1'), true)

  // Child topic has 1 valid member left, but its summary & links MUST be invalidated!
  const childLayer = catalog.getCatalogLayer({ parentId: childTopicId })
  assert.equal(childLayer.members.length, 1)
  assert.equal(childLayer.members[0]?.documentId, 'doc-valid-b')
  assert.equal(childLayer.summary, '')
  assert.equal(childLayer.links.length, 0)

  // Parent directory has 0 direct members, but has a stale descendant -> summary & links MUST be invalidated!
  const parentLayer = catalog.getCatalogLayer({ parentId: parentDir.id })
  assert.equal(parentLayer.summary, '')
  assert.equal(parentLayer.links.length, 0)
  assert.equal(parentLayer.children[0]?.summary, '')

  // Root layer must hide both stale links and parentDir's summary, while healthy sibling keeps its summary!
  const rootLayer = catalog.getCatalogLayer({})
  assert.equal(rootLayer.links.length, 0)
  const rootParentView = rootLayer.children.find(c => c.id === parentDir.id)
  const rootSiblingView = rootLayer.children.find(c => c.id === siblingTopicId)
  assert.equal(rootParentView?.summary, '')
  assert.equal(rootSiblingView?.summary, '现行排课制度摘要')

  // Approved proposal list must NOT leak stale summary or withdrawn doc-stale-a ref!
  const approvedList = catalog.listProposals('approved')
  const staleApproved = approvedList.find(p => p.id === createProp.id)
  assert.ok(staleApproved)
  assert.equal(staleApproved.summary, '')
  assert.equal(staleApproved.payload.sources?.some(s => s.documentId === 'doc-stale-a'), false)
})

test('merge_pages and link_relation proposals pin page versions at creation and reject stale approval with 409', (t) => {
  const { db, knowledge, wiki, catalog } = createHarness()
  t.after(() => db.close())

  knowledge.importMarkdown(policyMarkdown({
    id: 'doc-p1',
    title: '制度一',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '细则', text: '线上班请假需提前四小时在系统提交申请并通知班主任。' }],
  }))
  knowledge.importMarkdown(policyMarkdown({
    id: 'doc-p2',
    title: '制度二',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '细则', text: '线上班补课须在请假后两周内通过系统预约空余时段。' }],
  }))

  const pageA = makeScenarioPage({
    title: '线上请假指引',
    scopeLabel: '全部校区 · 线上班',
    documentId: 'doc-p1',
    version: '1',
    passageId: 'p1',
    statement: '提前四小时提交请假申请',
    quote: '线上班请假需提前四小时在系统提交申请并通知班主任',
  })
  const pageB = makeScenarioPage({
    title: '线上补课指引',
    scopeLabel: '全部校区 · 线上班',
    documentId: 'doc-p2',
    version: '1',
    passageId: 'p1',
    statement: '两周内预约补课时段',
    quote: '线上班补课须在请假后两周内通过系统预约空余时段',
  })

  const draftA = wiki.propose(pageA, 'reviewer-1')
  wiki.approve(draftA.id, draftA.revision, 'reviewer-1')
  const draftB = wiki.propose(pageB, 'reviewer-1')
  wiki.approve(draftB.id, draftB.revision, 'reviewer-1')

  // Create merge_pages & link_relation WITHOUT passing versions -> store must auto-pin v1!
  const mergeProp = catalog.createProposal({
    kind: 'merge_pages',
    dedupKey: 'guard-merge-pin-v1',
    title: '合并请假与补课指引',
    scopeJson: ONLINE_SCOPE,
    summary: '合并两份相近页面',
    reason: '疑似重复页面',
    payload: {
      sourcePageId: pageA.id,
      targetPageId: pageB.id,
    },
  })
  const linkProp = catalog.createProposal({
    kind: 'link_relation',
    dedupKey: 'guard-link-pin-v1',
    title: '请假前置补课',
    scopeJson: ONLINE_SCOPE,
    summary: '建立前置关系',
    reason: '请假后才能补课',
    payload: {
      sourceKind: 'page',
      sourceId: pageA.id,
      targetKind: 'page',
      targetId: pageB.id,
      relationType: 'prerequisite',
    },
  })

  const pendingBefore = catalog.listProposals('pending')
  const mergeView = pendingBefore.find(p => p.id === mergeProp.id)
  const linkView = pendingBefore.find(p => p.id === linkProp.id)
  assert.equal(mergeView?.payload.sourcePageVersion, 1)
  assert.equal(mergeView?.payload.targetPageVersion, 1)
  assert.equal(linkView?.payload.sourceVersion, 1)
  assert.equal(linkView?.payload.targetVersion, 1)

  // Publish v2 of pageA -> pinned v1 proposals become stale!
  const draftAv2 = wiki.propose({ ...pageA, aliases: ['请假新别名'] }, 'reviewer-1')
  wiki.approve(draftAv2.id, draftAv2.revision, 'reviewer-1')
  assert.equal(wiki.current(pageA.id)?.version, 2)

  assert.throws(
    () => catalog.decideProposal(mergeProp.id, { revision: 1, action: 'approve' }, 'reviewer-1'),
    (err: unknown) => err instanceof RequestError && err.statusCode === 409 && err.code === 'WIKI_STALE',
  )
  assert.throws(
    () => catalog.decideProposal(linkProp.id, { revision: 1, action: 'approve' }, 'reviewer-1'),
    (err: unknown) => err instanceof RequestError && err.statusCode === 409 && err.code === 'WIKI_STALE',
  )

  // Both proposals must be persisted as obsolete, with zero merge drafts or links created.
  const obsolete = catalog.listProposals('obsolete')
  assert.ok(obsolete.some(p => p.id === mergeProp.id))
  assert.ok(obsolete.some(p => p.id === linkProp.id))
  assert.equal(wiki.drafts().length, 0)
  assert.equal(catalog.getCatalogLayer({}).links.length, 0)
})

test('WikiBackgroundSlot wakes only waiting owners and WikiMaintenanceService releases slot on idle & SQL claim error', async (t) => {
  const { db, knowledge, wiki } = createHarness()
  const slot = new WikiBackgroundSlot(db)

  let w2Wakes = 0
  let legacyWakes = 0
  const unsubW2 = slot.onIdle(() => { w2Wakes += 1 }, 'w2-maintenance')
  const unsubLegacy = slot.onIdle(() => { legacyWakes += 1 })

  // Releasing with NO waiting owner must not wake anyone (prevents self-wake loop).
  assert.equal(slot.tryAcquire('w2-maintenance'), true)
  slot.release('w2-maintenance')
  await waitTicks(20)
  assert.equal(w2Wakes, 0)
  assert.equal(legacyWakes, 0)

  // When w2-maintenance is waiting while w3-catalog holds slot, releasing wakes ONLY w2-maintenance.
  assert.equal(slot.tryAcquire('w3-catalog'), true)
  assert.equal(slot.tryAcquire('w2-maintenance'), false)
  slot.release('w3-catalog')
  await waitTicks(20)
  assert.equal(w2Wakes, 1)
  assert.equal(legacyWakes, 0)

  // When an unowned waiter (w3-catalog) is waiting while w2-maintenance holds slot, releasing wakes legacy listener only.
  assert.equal(slot.tryAcquire('w2-maintenance'), true)
  assert.equal(slot.tryAcquire('w3-catalog'), false)
  slot.release('w2-maintenance')
  await waitTicks(20)
  assert.equal(w2Wakes, 1)
  assert.equal(legacyWakes, 1)

  unsubW2()
  unsubLegacy()

  // Verify WikiMaintenanceService does NOT self-wake endlessly when there are no pending tasks.
  let acquireCount = 0
  const origTryAcquire = slot.tryAcquire.bind(slot)
  slot.tryAcquire = (owner: string) => {
    if (owner === 'w2-maintenance') acquireCount += 1
    return origTryAcquire(owner)
  }

  const maintenance = new WikiMaintenanceService(db, wiki, knowledge, () => undefined, {
    enabled: true,
    pollIntervalMs: 0,
    eventPollIntervalMs: 0,
    slot,
  })
  t.after(async () => {
    await maintenance.stop()
    db.close()
  })

  maintenance.notifyChange()
  await waitTicks(60)
  assert.ok(acquireCount <= 2, `expected no self-wake loop, got ${acquireCount} tryAcquire calls`)
  assert.equal(slot.isBusy(), false)
  assert.equal(slot.currentOwner(), null)

  // Verify slot is released in finally even when SQL claim throws an exception.
  const origPrepare = db.prepare.bind(db)
  let injected = false
  db.prepare = ((sql: string) => {
    if (!injected && sql.includes('UPDATE wiki_maintenance_tasks') && sql.includes('RETURNING *')) {
      injected = true
      throw new Error('simulated SQL claim failure')
    }
    return origPrepare(sql)
  }) as typeof db.prepare

  maintenance.notifyChange()
  await waitTicks(60)
  db.prepare = origPrepare

  assert.equal(injected, true)
  assert.equal(slot.isBusy(), false)
  assert.equal(slot.currentOwner(), null)
})
