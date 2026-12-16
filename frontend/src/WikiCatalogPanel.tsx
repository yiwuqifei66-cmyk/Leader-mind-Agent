import { useCallback, useState } from 'react'
import { personalInputClass } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import { post, request } from './workbenchApi'

type CatalogNode = {
  id: string
  parentId: string | null
  kind: 'directory' | 'topic'
  title: string
  summary: string
  candidateSummary?: string
  departmentTag?: string
  scopeLabel?: string
  revision: number
  childCount: number
  memberCount: number
}

type CatalogMember = {
  id: string
  nodeId: string
  memberKind: 'wiki_page' | 'source_doc'
  pageId?: string
  documentId?: string
  documentVersion?: string
  passageId?: string
  title: string
  purpose: string
  departmentTag?: string
  scopeLabel?: string
}

type CatalogLink = {
  id: string
  sourceKind: 'node' | 'page'
  sourceId: string
  targetKind: 'node' | 'page'
  targetId: string
  targetTitle: string
  relationType: 'navigation' | 'basis' | 'prerequisite' | 'supersedes' | 'conflict'
  origin: 'auto' | 'reviewer'
  reason: string
  revision: number
  status: 'active' | 'revoked'
  suppressed: boolean
}

type CatalogLayer = {
  id: string | null
  parentId: string | null
  title: string
  summary: string
  revision: number
  departmentTag?: string
  children: CatalogNode[]
  members: CatalogMember[]
  links: CatalogLink[]
  nextCursor: string | null
}

type CatalogProposalSourcePreview = {
  documentId: string
  version: string
  passageId: string
  title: string
  section: string
  scopeLabel?: string
  quote: string
  statement?: string
}

type CatalogProposalEndpointPreview = {
  role: 'source' | 'target' | 'existing_page' | 'target_node' | 'parent_node'
  kind: 'node' | 'page'
  id: string
  title: string
  version: number
  scopeLabel?: string
  sources: CatalogProposalSourcePreview[]
}

type CatalogProposalItemPreview = {
  title: string
  purpose: string
  action?: 'attach_existing' | 'create_draft'
  summary?: string
  existingPageId?: string
  existingPageTitle?: string
  existingPageVersion?: number
  sources: CatalogProposalSourcePreview[]
}

type CatalogProposalEvidence = {
  sources: CatalogProposalSourcePreview[]
  items: CatalogProposalItemPreview[]
  endpoints: CatalogProposalEndpointPreview[]
}

type CatalogProposal = {
  id: string
  kind: 'create_topic' | 'attach_member' | 'create_page_draft' | 'link_relation' | 'merge_pages' | 'update_summary'
  status: 'pending' | 'approved' | 'rejected' | 'obsolete'
  revision: number
  nodeId: string | null
  title: string
  purpose: string
  departmentTag?: string
  scopeLabel?: string
  summary: string
  reason: string
  payload?: {
    relationType?: CatalogLink['relationType']
  }
  evidence?: CatalogProposalEvidence
  draftId: string | null
  createdNodeId: string | null
  createdLinkId: string | null
}

type CatalogJob = {
  id: string
  mode: 'incremental' | 'weekly_summary'
  nodeId: string | null
  status: 'pending' | 'running' | 'done' | 'failed'
  reason: string | null
  counts: {
    scanned: number
    proposalsCreated: number
    linksCreated: number
    modelCalls: number
  }
  hasMore: boolean
}

type DecisionResult = {
  id: string
  status: 'approved' | 'rejected'
  revision: number
  nodeId?: string
  directoryNodeId?: string
  linkId?: string
  draftId?: string
  draftIds?: string[]
  pageId?: string
}

type ProposalDecisionEdits = {
  title: string
  purpose: string
  summary: string
  departmentTag?: string
  createDirectory?: boolean
}

const panel = 'grid min-w-0 gap-3 rounded-xl border border-solid border-[var(--line)] p-3 text-sm [overflow-wrap:anywhere]'
const muted = 'm-0 text-xs leading-relaxed text-[var(--subtle)]'
const secondary = 'button-secondary personal-action'
const primary = 'button-primary personal-action'

const proposalKindLabels: Record<CatalogProposal['kind'], string> = {
  create_topic: '新建主题',
  attach_member: '挂接资料',
  create_page_draft: '新建待审草稿',
  link_relation: '制度关系',
  merge_pages: '合并建议',
  update_summary: '摘要更新',
}

const relationLabels: Record<CatalogLink['relationType'], string> = {
  navigation: '普通导航',
  basis: '依据',
  prerequisite: '前置',
  supersedes: '替代',
  conflict: '冲突',
}

const jobStatusLabels: Record<CatalogJob['status'], string> = {
  pending: '排队中',
  running: '整理中',
  done: '已完成',
  failed: '失败',
}

const endpointRoleLabels: Record<CatalogProposalEndpointPreview['role'], string> = {
  source: '来源对象',
  target: '目标对象',
  existing_page: '已有专题页',
  target_node: '目标目录',
  parent_node: '上级目录',
}

function SourcePreviewList({ sources }: { sources: CatalogProposalSourcePreview[] }) {
  if (!sources.length) return null
  return <div className="grid gap-1">
    {sources.map(src => <div
      key={`${src.documentId}:${src.version}:${src.passageId}`}
      className="rounded border border-solid border-[var(--line)] px-2 py-1"
    >
      <p className="m-0 text-xs font-medium">
        {src.title} · v{src.version} · {src.section}
        {src.scopeLabel ? ` · ${src.scopeLabel}` : ''}
      </p>
      {src.statement && <p className={muted}>{src.statement}</p>}
      {src.quote && <p className={muted}>摘句：「{src.quote}」</p>}
    </div>)}
  </div>
}

function ProposalCard({
  proposal,
  busy,
  onDecide,
}: {
  proposal: CatalogProposal
  busy: boolean
  onDecide: (
    proposal: CatalogProposal,
    action: 'approve' | 'reject',
    edits: ProposalDecisionEdits,
  ) => void
}) {
  const [title, setTitle] = useState(proposal.title)
  const [purpose, setPurpose] = useState(proposal.purpose)
  const [summary, setSummary] = useState(proposal.summary)
  const [departmentTag, setDepartmentTag] = useState(proposal.departmentTag ?? '')
  const [createDirectory, setCreateDirectory] = useState(false)

  const evidence = proposal.evidence
  const endpoints = evidence?.endpoints ?? []
  const items = evidence?.items ?? []
  const topSources = evidence?.sources ?? []
  const hasEndpointSources = endpoints.some(ep => ep.sources.length > 0)
  const hasEvidence = endpoints.length > 0 || items.length > 0 || topSources.length > 0

  const currentEdits: ProposalDecisionEdits = {
    title,
    purpose,
    summary,
    ...(proposal.kind === 'create_topic' ? { departmentTag, createDirectory } : {}),
  }

  return <div className={panel}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>
        {proposalKindLabels[proposal.kind]}
        {proposal.payload?.relationType ? `（${relationLabels[proposal.payload.relationType]}）` : ''}
        {' '}· {proposal.title}
      </strong>
      <span className={muted}>
        v{proposal.revision}
        {proposal.departmentTag ? ` · ${proposal.departmentTag}` : ''}
        {proposal.scopeLabel ? ` · ${proposal.scopeLabel}` : ''}
      </span>
    </div>
    {proposal.reason && <p className={muted}>{proposal.reason}</p>}

    {hasEvidence && <div className="grid gap-2 rounded border border-solid border-[var(--line)] p-2">
      <strong className="text-xs">核验出处与关联对象（审批前核对）</strong>

      {endpoints.length > 0 && <div className="grid gap-1.5">
        {endpoints.map(ep => <div key={`${ep.role}:${ep.kind}:${ep.id}`} className="grid gap-1">
          <p className="m-0 text-xs font-medium">
            [{endpointRoleLabels[ep.role]}] {ep.kind === 'page' ? '专题页' : '目录节点'} · {ep.title} · v{ep.version}
            {ep.scopeLabel ? ` · ${ep.scopeLabel}` : ''}
          </p>
          <SourcePreviewList sources={ep.sources} />
        </div>)}
      </div>}

      {items.length > 0 && <div className="grid gap-1.5">
        {items.map((item, idx) => <div key={`${item.title}:${idx}`} className="grid gap-1">
          <p className="m-0 text-xs font-medium">
            条目 {idx + 1}：{item.title}
            {item.purpose ? ` · 用途：${item.purpose}` : ''}
            {item.action ? ` · ${item.action === 'attach_existing' ? '挂接已有页' : '新建草稿'}` : ''}
            {item.existingPageTitle && item.existingPageVersion !== undefined
              ? `（${item.existingPageTitle} v${item.existingPageVersion}）`
              : ''}
          </p>
          {item.summary && <p className={muted}>{item.summary}</p>}
          <SourcePreviewList sources={item.sources} />
        </div>)}
      </div>}

      {items.length === 0 && !hasEndpointSources && topSources.length > 0 && (
        <SourcePreviewList sources={topSources} />
      )}
    </div>}

    <div className="grid gap-2">
      <label className="grid gap-1 text-xs">
        建议标题
        <input
          className={personalInputClass}
          value={title}
          disabled={busy}
          onChange={e => setTitle(e.target.value)}
        />
      </label>
      <label className="grid gap-1 text-xs">
        用途说明
        <input
          className={personalInputClass}
          value={purpose}
          disabled={busy}
          onChange={e => setPurpose(e.target.value)}
        />
      </label>
      <label className="grid gap-1 text-xs">
        候选摘要
        <textarea
          className={personalInputClass}
          rows={2}
          value={summary}
          disabled={busy}
          onChange={e => setSummary(e.target.value)}
        />
      </label>
      {proposal.kind === 'create_topic' && <>
        <label className="grid gap-1 text-xs">
          部门标签
          <input
            className={personalInputClass}
            value={departmentTag}
            placeholder="例如：教务、财务"
            disabled={busy}
            onChange={e => setDepartmentTag(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={createDirectory}
            disabled={busy}
            onChange={e => setCreateDirectory(e.target.checked)}
          />
          <span>按部门标签创建/复用同范围部门目录（部门目录 → 主题 → 专题）</span>
        </label>
      </>}
    </div>
    <div className="flex flex-wrap gap-2">
      <button
        type="button"
        className={primary}
        disabled={busy}
        onClick={() => onDecide(proposal, 'approve', currentEdits)}
      >
        批准建议
      </button>
      <button
        type="button"
        className={secondary}
        disabled={busy}
        onClick={() => onDecide(proposal, 'reject', currentEdits)}
      >
        驳回建议
      </button>
    </div>
  </div>
}

export function WikiCatalogPanel({
  onReloadReview,
  onOpenDraft,
}: {
  onReloadReview: () => void
  onOpenDraft: (pageId: string) => void
}) {
  const task = usePersonalTask()
  const [parentId, setParentId] = useState<string>('')
  const [trail, setTrail] = useState<Array<{ id: string; title: string }>>([])
  const [cursor, setCursor] = useState<string>('')
  const [activeJobId, setActiveJobId] = useState<string>('')
  const [notice, setNotice] = useState<string>('')
  const [lastDraftPageId, setLastDraftPageId] = useState<string>('')

  function enterNode(id: string, title: string) {
    setParentId(id)
    setCursor('')
    setTrail(prev => {
      const idx = prev.findIndex(item => item.id === id)
      if (idx >= 0) return prev.slice(0, idx + 1)
      return [...prev, { id, title }]
    })
  }

  function goToRoot() {
    setParentId('')
    setCursor('')
    setTrail([])
  }

  function goToParent(nextParentId: string | null) {
    if (!nextParentId) {
      goToRoot()
      return
    }
    setParentId(nextParentId)
    setCursor('')
    setTrail(prev => {
      const idx = prev.findIndex(item => item.id === nextParentId)
      return idx >= 0 ? prev.slice(0, idx + 1) : [{ id: nextParentId, title: nextParentId }]
    })
  }

  const loadCatalog = useCallback((signal: AbortSignal) => {
    const params = new URLSearchParams()
    if (parentId) params.set('parentId', parentId)
    if (cursor) params.set('cursor', cursor)
    const qs = params.toString()
    return request<CatalogLayer>('/api/wiki/catalog' + (qs ? '?' + qs : ''), { signal })
  }, [parentId, cursor])

  const loadProposals = useCallback((signal: AbortSignal) =>
    request<{ items: CatalogProposal[] }>('/api/wiki/catalog/proposals?status=pending', { signal }), [])

  const loadActiveJob = useCallback((signal: AbortSignal) => {
    if (!activeJobId) return Promise.resolve(null)
    return request<CatalogJob>('/api/wiki/catalog/jobs/' + encodeURIComponent(activeJobId), { signal })
  }, [activeJobId])

  const shouldPollJob = useCallback((job: CatalogJob | null) =>
    Boolean(job && (job.status === 'pending' || job.status === 'running')), [])

  const catalog = usePersonalResource(loadCatalog)
  const proposals = usePersonalResource(loadProposals)
  const activeJob = usePersonalResource(loadActiveJob, shouldPollJob)

  function refreshAll() {
    catalog.reload()
    proposals.reload()
    if (activeJobId) activeJob.reload()
  }

  function triggerScan(mode: 'incremental' | 'weekly_summary') {
    void task.run(async () => {
      const payload = {
        mode,
        ...(parentId ? { nodeId: parentId } : {}),
      }
      const res = await post<{ jobId: string; status: string; deduplicated?: boolean }>('/api/wiki/catalog/scan', payload)
      setActiveJobId(res.jobId)
      setNotice(
        res.deduplicated
          ? `已命中去重任务（${res.jobId.slice(0, 8)}），不重复扫描。`
          : `已提交${mode === 'weekly_summary' ? '周度摘要整理' : '增量编目扫描'}任务（${res.jobId.slice(0, 8)}）。`,
      )
      setTimeout(() => {
        catalog.reload()
        proposals.reload()
      }, 400)
    })
  }

  function decide(
    proposal: CatalogProposal,
    action: 'approve' | 'reject',
    edits: ProposalDecisionEdits,
  ) {
    void task.run(async () => {
      const approvalEdits: Record<string, unknown> = {
        title: edits.title,
        purpose: edits.purpose,
        summary: edits.summary,
      }
      if (proposal.kind === 'create_topic') {
        if (edits.departmentTag !== undefined) {
          approvalEdits.departmentTag = edits.departmentTag
        }
        if (edits.createDirectory) {
          approvalEdits.createDirectory = true
        }
      }
      const res = await post<DecisionResult>(
        '/api/wiki/catalog/proposals/' + encodeURIComponent(proposal.id) + '/decision',
        {
          revision: proposal.revision,
          action,
          ...(action === 'approve' ? { edits: approvalEdits } : {}),
        },
      )
      if (res.pageId) {
        setLastDraftPageId(res.pageId)
        setNotice(
          res.directoryNodeId
            ? `已批准建议、建立部门目录与主题并生成待审草稿（${res.draftId ?? res.pageId}），请核对原文后人工发布。`
            : `已批准建议并生成待审草稿（${res.draftId ?? res.pageId}），请核对原文后人工发布。`,
        )
      } else if (action === 'approve') {
        setNotice(`已批准建议「${edits.title || proposal.title}」。`)
      } else {
        setNotice(`已驳回建议「${proposal.title}」。`)
      }
      refreshAll()
      onReloadReview()
    })
  }

  function revokeLink(link: CatalogLink) {
    void task.run(async () => {
      await post('/api/wiki/catalog/links/' + encodeURIComponent(link.id) + '/revoke', {
        revision: link.revision,
      })
      setNotice(`已撤销关联「${link.targetTitle}」，并记录撤销抑制。`)
      catalog.reload()
    })
  }

  const pendingProposals = proposals.data?.items ?? []
  const layer = catalog.data
  const job = activeJob.data

  return <details open>
    <summary>
      分层目录与编目建议（待审建议 {pendingProposals.length} · 当前层子节点 {layer?.children.length ?? 0}）
    </summary>
    <div className={panel + ' mt-2'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={muted}>
          仅使用现行已审核、同适用范围的共享制度进行分层编目；审核通过的建页与合并建议仅形成 W1 待审草稿，绝不自动发布。
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={secondary}
            disabled={task.pending}
            onClick={() => triggerScan('incremental')}
          >
            触发增量编目扫描
          </button>
          <button
            type="button"
            className={secondary}
            disabled={task.pending}
            onClick={() => triggerScan('weekly_summary')}
          >
            触发周度摘要整理
          </button>
          <button
            type="button"
            className={secondary}
            disabled={task.pending}
            onClick={refreshAll}
          >
            刷新目录
          </button>
        </div>
      </div>

      {notice && <div className="flex flex-wrap items-center gap-2">
        <p role="status" className={muted}>{notice}</p>
        {lastDraftPageId && <button
          type="button"
          className={secondary}
          onClick={() => onOpenDraft(lastDraftPageId)}
        >
          查看生成草稿
        </button>}
      </div>}

      {(task.error || catalog.error || proposals.error || activeJob.error) && (
        <span role="alert">{task.error || catalog.error || proposals.error || activeJob.error}</span>
      )}

      {job && <div className={panel}>
        <strong>
          编目任务状态 · {jobStatusLabels[job.status]}
        </strong>
        <p className={muted}>
          扫描 {job.counts.scanned} · 新增建议 {job.counts.proposalsCreated} · 自动导航 {job.counts.linksCreated} · 模型调用 {job.counts.modelCalls}
        </p>
        {job.reason && <p className={job.status === 'failed' ? 'm-0 text-xs text-amber-700' : muted}>{job.reason}</p>}
      </div>}

      {layer && <div className={panel}>
        <nav aria-label="目录层级路径" className="flex flex-wrap items-center gap-1 text-xs">
          <button
            type="button"
            className="underline"
            onClick={goToRoot}
          >
            组织目录
          </button>
          {trail.map(crumb => <span key={crumb.id} className="flex items-center gap-1">
            <span className={muted}>/</span>
            <button
              type="button"
              className="underline"
              onClick={() => enterNode(crumb.id, crumb.title)}
            >
              {crumb.title}
            </button>
          </span>)}
        </nav>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>
            {layer.title} · v{layer.revision}
            {layer.departmentTag ? ` · ${layer.departmentTag}` : ''}
          </strong>
          {layer.id && <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={secondary}
              onClick={() => goToParent(layer.parentId)}
            >
              返回上级
            </button>
            <button
              type="button"
              className={secondary}
              onClick={goToRoot}
            >
              返回总目录
            </button>
          </div>}
        </div>
        {layer.summary && <p className={muted}>{layer.summary}</p>}

        {layer.children.length === 0
          ? <p className={muted}>当前层暂无子目录或主题节点。</p>
          : <div className="grid gap-2">
            {layer.children.map(child => <div key={child.id} className={panel}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong>
                  {child.kind === 'directory' ? '目录' : '主题'} · {child.title}
                </strong>
                <span className={muted}>
                  v{child.revision}
                  {child.departmentTag ? ` · ${child.departmentTag}` : ''}
                  {child.scopeLabel ? ` · ${child.scopeLabel}` : ''}
                  {' '}· 子节点 {child.childCount} · 成员 {child.memberCount}
                </span>
              </div>
              {child.summary && <p className={muted}>{child.summary}</p>}
              <div>
                <button
                  type="button"
                  className={secondary}
                  onClick={() => enterNode(child.id, child.title)}
                >
                  进入目录
                </button>
              </div>
            </div>)}
          </div>}

        {layer.nextCursor && <div>
          <button
            type="button"
            className={secondary}
            onClick={() => setCursor(layer.nextCursor ?? '')}
          >
            加载更多目录
          </button>
        </div>}

        {layer.members.length > 0 && <div className="grid gap-1.5">
          <strong className="text-xs">当前节点关联资料 / 专题（{layer.members.length}）</strong>
          {layer.members.map(member => <div
            key={member.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded border border-solid border-[var(--line)] px-2 py-1.5"
          >
            <span className={muted}>
              [{member.memberKind === 'wiki_page' ? '专题页' : '原文'}] {member.title}
              {member.memberKind === 'source_doc' && member.documentId && member.documentVersion
                ? ` · ${member.documentId}@v${member.documentVersion}`
                : ''}
              {member.purpose ? ` · 用途：${member.purpose}` : ''}
              {member.scopeLabel ? ` · ${member.scopeLabel}` : ''}
              {member.departmentTag ? ` · ${member.departmentTag}` : ''}
            </span>
            {member.memberKind === 'wiki_page' && member.pageId && (
              <button
                type="button"
                className={secondary}
                onClick={() => onOpenDraft(member.pageId!)}
              >
                查看专题页
              </button>
            )}
          </div>)}
        </div>}

        {layer.links.length > 0 && <div className="grid gap-2">
          <strong className="text-xs">目录关联与导航（{layer.links.length}）</strong>
          {layer.links.map(link => <div key={link.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-solid border-[var(--line)] p-2">
            <div className="grid gap-0.5">
              <span className="text-xs font-medium">
                [{relationLabels[link.relationType]}] {link.targetTitle} · {link.origin === 'auto' ? '自动导航' : '人工审核'} · v{link.revision}
              </span>
              {link.reason && <span className={muted}>{link.reason}</span>}
            </div>
            <button
              type="button"
              className={secondary}
              disabled={task.pending}
              onClick={() => revokeLink(link)}
            >
              撤销关联
            </button>
          </div>)}
        </div>}
      </div>}

      <div className="grid gap-2">
        <strong className="text-xs">待审编目建议（{pendingProposals.length}）</strong>
        {pendingProposals.length === 0
          ? <p className={muted}>暂无待审编目建议。</p>
          : pendingProposals.map(proposal => <ProposalCard
              key={proposal.id + ':' + proposal.revision}
              proposal={proposal}
              busy={task.pending}
              onDecide={decide}
            />)}
      </div>
    </div>
  </details>
}
