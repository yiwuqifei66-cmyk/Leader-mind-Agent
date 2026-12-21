import { useId, useState, type FormEvent } from 'react'
import { PersonalSelect } from './PersonalSelect'
import { displayPersonalDate, personalInputClass, WorkspaceSection, WorkspaceStatus } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'
import { createFeedback, downloadFeedback, getFeedback, type ConversationSummary, type FeedbackCategory } from './workbenchApi'

const categoryLabels: Record<FeedbackCategory, string> = {
  wrong_answer: '答错了',
  missing_knowledge: '缺资料',
  bad_copy: '文案不好用',
  want_file: '想要文件',
  other: '其他',
}

export function TrialFeedbackWorkspace({ conversations }: { conversations: ConversationSummary[] }) {
  const feedback = usePersonalResource(getFeedback)
  const submission = usePersonalTask()
  const download = usePersonalTask()
  const [category, setCategory] = useState<FeedbackCategory>('other')
  const [content, setContent] = useState('')
  const [conversationId, setConversationId] = useState('')
  const categoryLabelId = useId()
  const conversationLabelId = useId()

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!content.trim()) return
    void submission.run(async () => {
      await createFeedback({ content, category, ...(conversationId ? { conversationId } : {}) })
      setContent('')
      setCategory('other')
      setConversationId('')
      feedback.reload()
    }, '已记下，我们会汇总后统一改。')
  }

  return (
    <>
      <WorkspaceSection title="提交反馈">
        <form onSubmit={submit}>
          <fieldset className="m-0 grid min-w-0 gap-3 border-0 p-0" disabled={submission.pending}>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1 text-sm">
                <span id={categoryLabelId}>问题分类</span>
                <PersonalSelect
                  aria-labelledby={categoryLabelId}
                  value={category}
                  options={Object.entries(categoryLabels).map(([value, label]) => ({ value, label }))}
                  onChange={(next) => setCategory(next as FeedbackCategory)}
                />
              </div>
              <div className="grid gap-1 text-sm">
                <span id={conversationLabelId}>关联最近对话</span>
                <PersonalSelect
                  aria-labelledby={conversationLabelId}
                  value={conversationId}
                  options={[
                    { value: '', label: '不关联对话' },
                    ...conversations.map(({ id, title }) => ({ value: id, label: title })),
                  ]}
                  onChange={setConversationId}
                />
              </div>
            </div>
            <label className="grid gap-1 text-sm">
              反馈内容
              <textarea className={personalInputClass} rows={4} required maxLength={2000}
                value={content} onChange={(event) => setContent(event.target.value)} />
            </label>
            <div>
              <button className="button-primary personal-action" type="submit" disabled={!content.trim()}>
                {submission.pending ? '正在提交…' : '提交反馈'}
              </button>
            </div>
          </fieldset>
        </form>
        <WorkspaceStatus error={submission.error} notice={submission.notice} />
      </WorkspaceSection>

      <WorkspaceSection title="我的反馈">
        <WorkspaceStatus error={feedback.error} notice={feedback.loading ? '正在加载反馈…' : undefined} onRetry={feedback.reload} />
        {feedback.data?.items.length === 0 && <p className="m-0 text-sm text-[var(--subtle)]">你还没有提交过反馈。</p>}
        {feedback.data?.items.map((item) => (
          <article key={item.id} className="border-0 border-t border-solid border-[var(--line)] py-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--subtle)]">
              <span className="rounded-md bg-[var(--bubble)] px-2 py-1 font-medium">{categoryLabels[item.category]}</span>
              {item.sourceDeleted && <span>来源对话已删除</span>}
              <time dateTime={item.createdAt}>{displayPersonalDate(item.createdAt)}</time>
              {item.answerId ? <span>关联答复</span> : item.conversationId && <span>关联对话</span>}
            </div>
            <p className="m-0 mt-2 whitespace-pre-wrap break-words text-sm">{item.content}</p>
          </article>
        ))}
      </WorkspaceSection>

      <WorkspaceSection title="导出反馈">
        <div className="flex flex-wrap gap-2">
          <button className="button-secondary personal-action" type="button" disabled={download.pending}
            onClick={() => void download.run(() => downloadFeedback('markdown'))}>导出 Markdown</button>
          <button className="button-secondary personal-action" type="button" disabled={download.pending}
            onClick={() => void download.run(() => downloadFeedback('csv'))}>导出 CSV</button>
        </div>
        <WorkspaceStatus error={download.error} notice={download.pending ? '正在准备下载…' : undefined} />
      </WorkspaceSection>
    </>
  )
}
