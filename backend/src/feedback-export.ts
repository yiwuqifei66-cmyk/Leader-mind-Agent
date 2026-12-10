import type { FeedbackCategory, FeedbackItem } from './contracts.js'

export const feedbackCategoryLabels: Record<FeedbackCategory, string> = {
  wrong_answer: '答错了',
  missing_knowledge: '缺资料',
  bad_copy: '文案不好用',
  want_file: '想要文件',
  other: '其他',
}

export function formatFeedbackMarkdown(items: FeedbackItem[], scopeLabel: string): string {
  const lines = ['# 试用反馈', '', scopeLabel, '']
  if (!items.length) lines.push('暂无反馈。', '')
  for (const item of items) {
    lines.push(`## ${feedbackCategoryLabels[item.category]}`, '', `- 反馈 ID：${item.id}`,
      `- 提交者：${item.authorUsername || '未记录'}`, `- 提交时间：${item.createdAt}`,
      `- 更新时间：${item.updatedAt}`)
    if (item.authorAccountId) lines.push(`- 账号 ID：${item.authorAccountId}`)
    if (item.conversationId) lines.push(`- 对话 ID：${item.conversationId}`)
    if (item.messageId) lines.push(`- 消息 ID：${item.messageId}`)
    if (item.answerId) lines.push(`- 答复 ID：${item.answerId}`)
    lines.push('', ...item.content.split(/\r\n|\r|\n/u).map((line) => `    ${line}`), '')
  }
  return lines.join('\n')
}

function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value
  return `"${safe.replaceAll('"', '""')}"`
}

export function formatFeedbackCsv(items: FeedbackItem[]): string {
  const rows = [['反馈 ID', '分类', '正文', '提交者', '账号 ID', '提交时间', '更新时间', '对话 ID', '消息 ID', '答复 ID']]
  for (const item of items) {
    rows.push([item.id, feedbackCategoryLabels[item.category], item.content, item.authorUsername, item.authorAccountId ?? '',
      item.createdAt, item.updatedAt, item.conversationId ?? '', item.messageId ?? '', item.answerId ?? ''])
  }
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`
}
