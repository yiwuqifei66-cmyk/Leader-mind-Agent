import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { accountCookie, AccountAuth } from '../src/account-auth.js'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/database.js'
import { KnowledgeStore } from '../src/knowledge.js'
import {
  WikiCatalogStore,
  type CatalogLayerView,
  type CatalogProposalDecisionResult,
  type CatalogProposalView,
} from '../src/wiki-catalog-store.js'
import { WikiStore } from '../src/wiki-store.js'
import { WorkbenchStore } from '../src/workbench-store.js'

const ONLINE_SCOPE = '{"campus":{"kind":"all"},"format":"online"}'
const OFFLINE_SCOPE = '{"campus":{"kind":"all"},"format":"offline"}'

function policyMarkdown(opts: {
  id: string
  version?: string
  title: string
  sections: Array<{ heading: string; text: string }>
  status?: 'reviewed' | 'sample'
  scope?: string
  source?: string
}) {
  return [
    '---',
    `id: ${opts.id}`,
    `version: ${opts.version ?? '1'}`,
    `title: ${opts.title}`,
    `source: ${opts.source ?? 'W3 树状编目合成夹具'}`,
    `status: ${opts.status ?? 'reviewed'}`,
    ...(opts.scope ? [`scope: ${opts.scope}`] : []),
    '---',
    '',
    ...opts.sections.flatMap(sec => [`## ${sec.heading}`, sec.text, '']),
  ].join('\n')
}

async function setup(t: TestContext) {
  const db = openDatabase(':memory:')
  new WorkbenchStore(db)
  const accounts = new AccountAuth(db, '', 'leader')
  const { user, token } = await accounts.register('w3-tree-reviewer', 'synthetic-test-only', false, undefined, undefined)
  const reviewer = { cookie: `${accountCookie}=${token}`, 'x-workbench-account': user.id }

  const app = createApp({
    db,
    accountLogin: true,
    defaultRole: 'leader',
    chunkDelay: 0,
    wikiEnabled: true,
    wikiMaintenanceEnabled: false,
    wikiOrganizationEnabled: true,
    wikiCatalogOptions: { weeklyIntervalMs: 0 },
    wikiReviewerIds: [user.id],
    memoryExtractor: async () => [],
  })
  t.after(async () => {
    await app.close()
    db.close()
  })

  const knowledge = new KnowledgeStore(db)
  const wiki = new WikiStore(db)
  const store = new WikiCatalogStore(db, wiki)

  function api(
    path: string,
    payload?: object,
    method: 'GET' | 'POST' | 'PATCH' = payload ? 'POST' : 'GET',
  ) {
    return app.inject({ method, url: '/api/wiki' + path, headers: reviewer, payload })
  }

  return { db, app, knowledge, wiki, store, reviewer, api }
}

test('opt-in edits.createDirectory builds department directory > topic hierarchy, reuses same scope only, and keeps default unchanged', async t => {
  const ctx = await setup(t)
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'tree-doc-online-1',
    title: '线上口语测评规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '规则', text: '线上班每学期安排 2 次口语测评，教师提前 48 小时预约。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'tree-doc-online-2',
    title: '线上考勤登记规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '规则', text: '线上班开课后 10 分钟内完成学员出勤登记。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'tree-doc-offline-1',
    title: '线下口语测评规范',
    scope: OFFLINE_SCOPE,
    sections: [{ heading: '规则', text: '线下班口语测评需提前一天在校区前台登记教室。' }],
  }))

  // 1. Default approval (no createDirectory) creates topic directly at root
  const defaultProp = ctx.store.createProposal({
    kind: 'create_topic',
    dedupKey: 'tree-default-' + randomUUID(),
    title: '默认顶层主题',
    departmentTag: '教务',
    scopeJson: ONLINE_SCOPE,
    summary: '默认不建部门目录',
    reason: '验证默认行为不变',
    payload: {
      sources: [{ documentId: 'tree-doc-online-1', version: '1', passageId: 'p1' }],
    },
  })
  const defaultRes = await ctx.api(`/catalog/proposals/${defaultProp.id}/decision`, {
    revision: 1,
    action: 'approve',
  })
  assert.equal(defaultRes.statusCode, 200, defaultRes.body)
  const defaultDecided = defaultRes.json<CatalogProposalDecisionResult>()
  assert.equal(defaultDecided.directoryNodeId, undefined)
  const rootAfterDefault = (await ctx.api('/catalog')).json<CatalogLayerView>()
  assert.equal(rootAfterDefault.children.some(c => c.id === defaultDecided.nodeId && c.kind === 'topic'), true)

  // 2. Opt-in createDirectory=true with non-boolean or empty departmentTag -> 400
  const invalidProp = ctx.store.createProposal({
    kind: 'create_topic',
    dedupKey: 'tree-invalid-' + randomUUID(),
    title: '缺部门标签主题',
    scopeJson: ONLINE_SCOPE,
    summary: '缺少部门标签',
    reason: '验证参数校验',
    payload: {
      sources: [{ documentId: 'tree-doc-online-1', version: '1', passageId: 'p1' }],
    },
  })
  const badType = await ctx.api(`/catalog/proposals/${invalidProp.id}/decision`, {
    revision: 1,
    action: 'approve',
    edits: { createDirectory: 'yes', departmentTag: '教务' },
  })
  assert.equal(badType.statusCode, 400)

  const missingDept = await ctx.api(`/catalog/proposals/${invalidProp.id}/decision`, {
    revision: 1,
    action: 'approve',
    edits: { createDirectory: true, departmentTag: '   ' },
  })
  assert.equal(missingDept.statusCode, 400)

  // 3. Opt-in createDirectory=true + departmentTag='教务' (ONLINE_SCOPE) -> creates directory > topic
  const pOnline1 = ctx.store.createProposal({
    kind: 'create_topic',
    dedupKey: 'tree-online-1-' + randomUUID(),
    title: '线上口语测评',
    departmentTag: '旧标签',
    scopeJson: ONLINE_SCOPE,
    summary: '线上口语测评主题摘要',
    reason: '按部门建目录',
    payload: {
      sources: [{ documentId: 'tree-doc-online-1', version: '1', passageId: 'p1' }],
    },
  })
  const rOnline1 = await ctx.api(`/catalog/proposals/${pOnline1.id}/decision`, {
    revision: 1,
    action: 'approve',
    edits: { createDirectory: true, departmentTag: '教务' },
  })
  assert.equal(rOnline1.statusCode, 200, rOnline1.body)
  const dOnline1 = rOnline1.json<CatalogProposalDecisionResult>()
  assert.ok(dOnline1.directoryNodeId)
  assert.ok(dOnline1.nodeId)

  // 4. Second topic in SAME scope + SAME departmentTag reuses the exact same directory node
  const pOnline2 = ctx.store.createProposal({
    kind: 'create_topic',
    dedupKey: 'tree-online-2-' + randomUUID(),
    title: '线上考勤登记',
    scopeJson: ONLINE_SCOPE,
    summary: '线上考勤登记摘要',
    reason: '复用同范围部门目录',
    payload: {
      sources: [{ documentId: 'tree-doc-online-2', version: '1', passageId: 'p1' }],
    },
  })
  const rOnline2 = await ctx.api(`/catalog/proposals/${pOnline2.id}/decision`, {
    revision: 1,
    action: 'approve',
    edits: { createDirectory: true, departmentTag: '教务' },
  })
  assert.equal(rOnline2.statusCode, 200, rOnline2.body)
  const dOnline2 = rOnline2.json<CatalogProposalDecisionResult>()
  assert.equal(dOnline2.directoryNodeId, dOnline1.directoryNodeId)

  const onlineDirLayer = (await ctx.api(`/catalog?parentId=${dOnline1.directoryNodeId!}`)).json<CatalogLayerView>()
  assert.equal(onlineDirLayer.title, '教务')
  assert.equal(onlineDirLayer.children.length, 2)
  assert.equal(onlineDirLayer.children.every(c => c.kind === 'topic'), true)

  // 5. Topic in DIFFERENT scope (OFFLINE_SCOPE) + SAME departmentTag does NOT reuse online directory
  const pOffline = ctx.store.createProposal({
    kind: 'create_topic',
    dedupKey: 'tree-offline-1-' + randomUUID(),
    title: '线下口语测评',
    scopeJson: OFFLINE_SCOPE,
    summary: '线下口语测评摘要',
    reason: '跨范围不得复用目录',
    payload: {
      sources: [{ documentId: 'tree-doc-offline-1', version: '1', passageId: 'p1' }],
    },
  })
  const rOffline = await ctx.api(`/catalog/proposals/${pOffline.id}/decision`, {
    revision: 1,
    action: 'approve',
    edits: { createDirectory: true, departmentTag: '教务' },
  })
  assert.equal(rOffline.statusCode, 200, rOffline.body)
  const dOffline = rOffline.json<CatalogProposalDecisionResult>()
  assert.ok(dOffline.directoryNodeId)
  assert.notEqual(dOffline.directoryNodeId, dOnline1.directoryNodeId)

  const offlineDirLayer = (await ctx.api(`/catalog?parentId=${dOffline.directoryNodeId!}`)).json<CatalogLayerView>()
  assert.equal(offlineDirLayer.children.length, 1)
  assert.equal(offlineDirLayer.children[0]!.title, '线下口语测评')
})

test('protects existing parent scope and rejects node hierarchy cycles', async t => {
  const ctx = await setup(t)
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'scope-doc-online',
    title: '线上排课规定',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '规定', text: '线上班排课须提前 24 小时确认。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'scope-doc-offline',
    title: '线下排课规定',
    scope: OFFLINE_SCOPE,
    sections: [{ heading: '规定', text: '线下班排课须提前确认校区教室。' }],
  }))

  // Seed an ONLINE_SCOPE parent directory and an unscoped parent directory that already has an ONLINE child
  const onlineParent = ctx.store.ensureNode({
    parentId: null,
    kind: 'directory',
    title: '线上教务总目',
    summary: '线上教务',
    departmentTag: '教务',
    scopeJson: ONLINE_SCOPE,
    actor: 'reviewer',
  })
  const unscopedParent = ctx.store.ensureNode({
    parentId: null,
    kind: 'directory',
    title: '历史未标范围目录',
    summary: '历史目录',
    scopeJson: null,
    actor: 'reviewer',
  })
  ctx.store.ensureNode({
    parentId: unscopedParent.id,
    kind: 'topic',
    title: '线上排课',
    summary: '线上排课摘要',
    scopeJson: ONLINE_SCOPE,
    actor: 'reviewer',
  })

  // Offline proposal trying to attach under ONLINE parent (with or without createDirectory) -> 400 WIKI_MIXED_SCOPE
  const offlineProp = ctx.store.createProposal({
    kind: 'create_topic',
    dedupKey: 'scope-protect-' + randomUUID(),
    title: '线下排课',
    departmentTag: '教务',
    scopeJson: OFFLINE_SCOPE,
    summary: '线下排课摘要',
    reason: '测试父目录范围保护',
    payload: {
      sources: [{ documentId: 'scope-doc-offline', version: '1', passageId: 'p1' }],
    },
  })
  const mixedScoped = await ctx.api(`/catalog/proposals/${offlineProp.id}/decision`, {
    revision: 1,
    action: 'approve',
    edits: { parentId: onlineParent.id, createDirectory: true, departmentTag: '教务' },
  })
  assert.equal(mixedScoped.statusCode, 400)
  assert.ok(mixedScoped.body.includes('适用范围'))

  // Offline proposal trying to attach under unscoped parent that already has ONLINE child -> 400 WIKI_MIXED_SCOPE
  const mixedUnscoped = await ctx.api(`/catalog/proposals/${offlineProp.id}/decision`, {
    revision: 1,
    action: 'approve',
    edits: { parentId: unscopedParent.id },
  })
  assert.equal(mixedUnscoped.statusCode, 400)
  assert.ok(mixedUnscoped.body.includes('适用范围'))

  // Verify unscoped parent's scope_json was NOT mutated
  assert.equal(ctx.store.getNodeRow(unscopedParent.id)?.scope_json, null)

  // Cycle validation: self-parenting and ancestor cycle must throw 400
  assert.throws(
    () => ctx.store.ensureNode({
      id: onlineParent.id,
      parentId: onlineParent.id,
      kind: 'directory',
      title: '线上教务总目',
      summary: '自循环',
      scopeJson: ONLINE_SCOPE,
      actor: 'reviewer',
    }),
    (err: unknown) => Boolean(err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 400),
  )

  const childTopic = ctx.store.ensureNode({
    parentId: onlineParent.id,
    kind: 'topic',
    title: '子主题A',
    summary: '子主题摘要',
    scopeJson: ONLINE_SCOPE,
    actor: 'reviewer',
  })
  assert.throws(
    () => ctx.store.ensureNode({
      id: onlineParent.id,
      parentId: childTopic.id,
      kind: 'directory',
      title: '线上教务总目',
      summary: '祖先循环',
      scopeJson: ONLINE_SCOPE,
      actor: 'reviewer',
    }),
    (err: unknown) => Boolean(err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 400),
  )

  // Proposal with nodeId pointing to ancestor and edits.parentId pointing to descendant -> 400 cycle rejection
  const cycleProp = ctx.store.createProposal({
    kind: 'create_topic',
    dedupKey: 'cycle-prop-' + randomUUID(),
    nodeId: onlineParent.id,
    title: '循环主题',
    scopeJson: ONLINE_SCOPE,
    summary: '循环测试',
    reason: '循环校验',
    payload: {
      sources: [{ documentId: 'scope-doc-online', version: '1', passageId: 'p1' }],
    },
  })
  const cycleRes = await ctx.api(`/catalog/proposals/${cycleProp.id}/decision`, {
    revision: 1,
    action: 'approve',
    edits: { parentId: childTopic.id },
  })
  assert.equal(cycleRes.statusCode, 400)
  assert.ok(cycleRes.body.includes('循环'))
})

test('W1 draft pages from topics show as members ONLY after publication, hide when stale/withdrawn, and never poison while pending or rejected', async t => {
  const ctx = await setup(t)
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'pub-doc-ops',
    title: '口语测评操作规范',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '执行', text: '线上班每学期安排 2 次口语测评，教师提前 48 小时预约。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'pub-doc-comm',
    title: '口语测评家长沟通说明',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '沟通', text: '测评结束后 24 小时内向家长反馈结果与学习建议。' }],
  }))

  const topicProp = ctx.store.createProposal({
    kind: 'create_topic',
    dedupKey: 'pub-topic-' + randomUUID(),
    title: '口语测评',
    departmentTag: '教务',
    scopeJson: ONLINE_SCOPE,
    summary: '口语测评专题汇总',
    reason: '按用途拆分为两份待审草稿',
    payload: {
      entries: [
        {
          purpose: '操作规范',
          pageTitle: '口语测评操作规范页',
          action: 'create_draft',
          sources: [{ documentId: 'pub-doc-ops', version: '1', passageId: 'p1' }],
          summary: '操作规范摘要',
          quotes: [{ sourceIndex: 0, statement: '每学期安排2次口语测评', quote: '每学期安排 2 次口语测评' }],
        },
        {
          purpose: '家长沟通',
          pageTitle: '口语测评家长沟通页',
          action: 'create_draft',
          sources: [{ documentId: 'pub-doc-comm', version: '1', passageId: 'p1' }],
          summary: '家长沟通摘要',
          quotes: [{ sourceIndex: 0, statement: '测评后24小时内反馈家长', quote: '测评结束后 24 小时内向家长反馈结果' }],
        },
      ],
    },
  })

  const decRes = await ctx.api(`/catalog/proposals/${topicProp.id}/decision`, {
    revision: 1,
    action: 'approve',
    edits: { createDirectory: true, departmentTag: '教务' },
  })
  assert.equal(decRes.statusCode, 200, decRes.body)
  const decided = decRes.json<CatalogProposalDecisionResult>()
  assert.ok(decided.directoryNodeId)
  assert.ok(decided.nodeId)
  assert.equal(decided.draftIds?.length, 2)

  // Before publication: NO wiki_page members shown, and NO pending-member poisoning!
  const topicBefore = (await ctx.api(`/catalog?parentId=${decided.nodeId!}`)).json<CatalogLayerView>()
  assert.equal(topicBefore.summary, '口语测评专题汇总')
  assert.equal(topicBefore.members.filter(m => m.memberKind === 'wiki_page').length, 0)
  assert.equal(topicBefore.members.filter(m => m.memberKind === 'source_doc').length, 2)

  const dirBefore = (await ctx.api(`/catalog?parentId=${decided.directoryNodeId!}`)).json<CatalogLayerView>()
  assert.ok(dirBefore.summary.includes('口语测评'))

  // Reject draft 2: must NOT appear and must NOT poison topic or directory health
  const drafts = ctx.wiki.drafts()
  const opsDraft = drafts.find(d => d.page.title === '口语测评操作规范页')!
  const commDraft = drafts.find(d => d.page.title === '口语测评家长沟通页')!
  assert.ok(opsDraft && commDraft)
  ctx.wiki.reject(commDraft.id, commDraft.revision, 'reviewer')

  const topicAfterReject = (await ctx.api(`/catalog?parentId=${decided.nodeId!}`)).json<CatalogLayerView>()
  assert.equal(topicAfterReject.summary, '口语测评专题汇总')
  assert.equal(topicAfterReject.members.filter(m => m.memberKind === 'wiki_page').length, 0)

  // Publish draft 1 in W1: NOW appears as a wiki_page member of the topic!
  ctx.wiki.approve(opsDraft.id, opsDraft.revision, 'reviewer')
  const topicAfterPublish = (await ctx.api(`/catalog?parentId=${decided.nodeId!}`)).json<CatalogLayerView>()
  const pageMembers = topicAfterPublish.members.filter(m => m.memberKind === 'wiki_page')
  assert.equal(pageMembers.length, 1)
  assert.equal(pageMembers[0]!.pageId, opsDraft.page.id)
  assert.equal(pageMembers[0]!.title, '口语测评操作规范页')
  assert.equal(pageMembers[0]!.purpose, '操作规范')

  const dirAfterPublish = (await ctx.api(`/catalog?parentId=${decided.directoryNodeId!}`)).json<CatalogLayerView>()
  assert.equal(dirAfterPublish.children[0]!.memberCount, 3)

  // Withdraw published page 1: immediately hidden from members and stale summary hidden
  const currentOps = ctx.wiki.current(opsDraft.page.id)!
  ctx.wiki.withdraw(currentOps.id, currentOps.version, 'reviewer')
  const topicAfterWithdraw = (await ctx.api(`/catalog?parentId=${decided.nodeId!}`)).json<CatalogLayerView>()
  assert.equal(topicAfterWithdraw.members.filter(m => m.memberKind === 'wiki_page').length, 0)
  assert.equal(topicAfterWithdraw.summary, '')
})

test('proposals expose current validated source titles, versions, quotes, and endpoints before approval, without leaking withdrawn sources', async t => {
  const ctx = await setup(t)
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'ev-doc-1',
    version: '2',
    title: '报销审批制度',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '审批链', text: '员工提交报销单后须经直属主管与财务部门复核通过。' }],
  }))
  ctx.knowledge.importMarkdown(policyMarkdown({
    id: 'ev-doc-2',
    version: '3',
    title: '报销票据要求',
    scope: ONLINE_SCOPE,
    sections: [{ heading: '票据规范', text: '报销须附电子发票原件及审批流截图。' }],
  }))

  // 1. create_topic proposal with validated quote & item preview
  const topicProp = ctx.store.createProposal({
    kind: 'create_topic',
    dedupKey: 'ev-topic-' + randomUUID(),
    title: '财务报销',
    departmentTag: '财务',
    scopeJson: ONLINE_SCOPE,
    summary: '财务报销制度与票据要求',
    reason: '跨文档归类',
    payload: {
      entries: [
        {
          purpose: '审批流程',
          pageTitle: '报销审批流程页',
          action: 'create_draft',
          sources: [{ documentId: 'ev-doc-1', version: '2', passageId: 'p1' }],
          summary: '审批流程说明',
          quotes: [{ sourceIndex: 0, statement: '须经直属主管与财务复核', quote: '须经直属主管与财务部门复核通过' }],
        },
      ],
    },
  })

  // 2. Published pages for link_relation & merge_pages endpoint previews
  const d1 = ctx.wiki.propose({
    id: 'ev-page-1',
    title: '报销审批流程专题',
    kind: 'workflow',
    body: '员工提交报销单后须经直属主管与财务部门复核通过。',
    aliases: [],
    links: [],
    sources: [{ documentId: 'ev-doc-1', version: '2', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(d1.id, d1.revision, 'reviewer')
  const d2 = ctx.wiki.propose({
    id: 'ev-page-2',
    title: '报销票据材料专题',
    kind: 'policy',
    body: '报销须附电子发票原件及审批流截图。',
    aliases: [],
    links: [],
    sources: [{ documentId: 'ev-doc-2', version: '3', passageId: 'p1' }],
  }, 'reviewer')
  ctx.wiki.approve(d2.id, d2.revision, 'reviewer')

  const linkProp = ctx.store.createProposal({
    kind: 'link_relation',
    dedupKey: 'ev-link-' + randomUUID(),
    title: 'basis 关系建议',
    scopeJson: ONLINE_SCOPE,
    reason: '票据要求以审批制度为依据',
    payload: {
      sourceKind: 'page',
      sourceId: 'ev-page-2',
      targetKind: 'page',
      targetId: 'ev-page-1',
      relationType: 'basis',
    },
  })

  const mergeProp = ctx.store.createProposal({
    kind: 'merge_pages',
    dedupKey: 'ev-merge-' + randomUUID(),
    title: '合并报销说明',
    scopeJson: ONLINE_SCOPE,
    reason: '疑似重复合并核对',
    payload: {
      sourcePageId: 'ev-page-1',
      targetPageId: 'ev-page-2',
    },
  })

  const pendingRes = await ctx.api('/catalog/proposals?status=pending')
  assert.equal(pendingRes.statusCode, 200)
  const pending = pendingRes.json<{ items: CatalogProposalView[] }>().items

  const topicView = pending.find(p => p.id === topicProp.id)!
  assert.ok(topicView.evidence)
  assert.equal(topicView.evidence.items.length, 1)
  assert.equal(topicView.evidence.items[0]!.sources[0]!.title, '报销审批制度')
  assert.equal(topicView.evidence.items[0]!.sources[0]!.version, '2')
  assert.equal(topicView.evidence.items[0]!.sources[0]!.quote, '须经直属主管与财务部门复核通过')

  const linkView = pending.find(p => p.id === linkProp.id)!
  assert.ok(linkView.evidence)
  assert.equal(linkView.evidence.endpoints.length, 2)
  assert.equal(linkView.evidence.endpoints[0]!.title, '报销票据材料专题')
  assert.equal(linkView.evidence.endpoints[0]!.version, 1)
  assert.equal(linkView.evidence.endpoints[0]!.sources[0]!.title, '报销票据要求')
  assert.equal(linkView.evidence.endpoints[0]!.sources[0]!.version, '3')
  assert.ok(linkView.evidence.endpoints[0]!.sources[0]!.quote.includes('电子发票'))
  assert.equal(linkView.evidence.endpoints[1]!.title, '报销审批流程专题')

  const mergeView = pending.find(p => p.id === mergeProp.id)!
  assert.ok(mergeView.evidence)
  assert.equal(mergeView.evidence.endpoints.length, 2)
  assert.equal(mergeView.evidence.sources.length, 2)

  // Withdraw ev-doc-2 -> obsolete proposals must NOT expose withdrawn source title or quote
  ctx.db.prepare(`UPDATE knowledge_documents SET active = 0, withdrawn = 1 WHERE document_id = 'ev-doc-2'`).run()
  const obsoleteRes = await ctx.api('/catalog/proposals?status=obsolete')
  assert.equal(obsoleteRes.statusCode, 200)
  const obsoleteMerge = obsoleteRes.json<{ items: CatalogProposalView[] }>().items.find(p => p.id === mergeProp.id)!
  assert.ok(obsoleteMerge)
  assert.equal(obsoleteMerge.evidence?.sources.some(s => s.documentId === 'ev-doc-2'), false)
  assert.equal(obsoleteMerge.evidence?.endpoints.some(ep => ep.id === 'ev-page-2'), false)
})

test('rejects merges beyond six unique sources rather than truncating, while allowing six unique sources with overlap', async t => {
  const ctx = await setup(t)
  for (let i = 1; i <= 7; i += 1) {
    ctx.knowledge.importMarkdown(policyMarkdown({
      id: `merge-doc-${i}`,
      title: `合并制度条款${i}`,
      scope: ONLINE_SCOPE,
      sections: [{ heading: `第${i}条`, text: `线上班第 ${i} 条独立共享制度规定内容，供合并上限校验使用。` }],
    }))
  }

  const makePublished = (id: string, title: string, docIndices: number[]) => {
    const draft = ctx.wiki.propose({
      id,
      title,
      kind: 'policy',
      body: `${title}正文说明。`,
      aliases: [],
      links: [],
      sources: docIndices.map(i => ({ documentId: `merge-doc-${i}`, version: '1', passageId: 'p1' })),
    }, 'reviewer')
    ctx.wiki.approve(draft.id, draft.revision, 'reviewer')
  }

  // Case A: 4 + 3 with 1 overlapping source = 6 unique sources -> ALLOWED
  makePublished('merge-ok-left', '合并允许左页', [1, 2, 3, 4])
  makePublished('merge-ok-right', '合并允许右页', [4, 5, 6])
  const okMerge = ctx.store.createProposal({
    kind: 'merge_pages',
    dedupKey: 'merge-six-ok-' + randomUUID(),
    title: '六条唯一来源合并页',
    scopeJson: ONLINE_SCOPE,
    reason: '正好六条唯一来源',
    payload: {
      sourcePageId: 'merge-ok-left',
      targetPageId: 'merge-ok-right',
    },
  })
  const okRes = await ctx.api(`/catalog/proposals/${okMerge.id}/decision`, {
    revision: 1,
    action: 'approve',
  })
  assert.equal(okRes.statusCode, 200, okRes.body)
  const okDecided = okRes.json<CatalogProposalDecisionResult>()
  const okDraft = ctx.wiki.drafts().find(d => d.id === okDecided.draftId)
  assert.ok(okDraft)
  assert.equal(okDraft.page.sources.length, 6)

  // Case B: 4 + 3 distinct sources = 7 unique sources -> REJECTED (400), NOT truncated!
  makePublished('merge-over-left', '合并超限左页', [1, 2, 3, 4])
  makePublished('merge-over-right', '合并超限右页', [5, 6, 7])
  const overMerge = ctx.store.createProposal({
    kind: 'merge_pages',
    dedupKey: 'merge-seven-reject-' + randomUUID(),
    title: '七条来源不得截断合并',
    scopeJson: ONLINE_SCOPE,
    reason: '测试超过六条唯一来源拒绝合并',
    payload: {
      sourcePageId: 'merge-over-left',
      targetPageId: 'merge-over-right',
    },
  })
  const draftsBefore = ctx.wiki.drafts().length
  const overRes = await ctx.api(`/catalog/proposals/${overMerge.id}/decision`, {
    revision: 1,
    action: 'approve',
  })
  assert.equal(overRes.statusCode, 400, overRes.body)
  assert.ok(overRes.body.includes('TOO_MANY_SOURCES') || overRes.body.includes('超过单页上限'))
  assert.equal(ctx.wiki.drafts().length, draftsBefore)
  const stillPending = (await ctx.api('/catalog/proposals?status=pending')).json<{ items: CatalogProposalView[] }>().items
  assert.equal(stillPending.some(p => p.id === overMerge.id), true)
})
