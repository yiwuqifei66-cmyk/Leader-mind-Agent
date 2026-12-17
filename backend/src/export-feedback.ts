import { withMaintenanceStore } from './maintenance-storage.js'
import { formatFeedbackCsv, formatFeedbackMarkdown } from './feedback-export.js'

const [format = 'markdown', ...extra] = process.argv.slice(2)
if ((format !== 'markdown' && format !== 'csv') || extra.length) {
  console.error('用法：npm run feedback:export -- [markdown|csv]')
  process.exitCode = 1
} else {
  try {
    const items = await withMaintenanceStore(store => store.listAllFeedback())
    process.stdout.write(format === 'csv' ? formatFeedbackCsv(items) : formatFeedbackMarkdown(items, '全量反馈'))
  } catch {
    console.error('反馈导出失败，请核对数据库目标、连接和权限。')
    process.exitCode = 1
  }
}
