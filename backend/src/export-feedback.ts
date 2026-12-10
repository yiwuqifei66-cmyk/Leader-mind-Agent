import { openDatabase } from './database.js'
import { formatFeedbackCsv, formatFeedbackMarkdown } from './feedback-export.js'
import { WorkbenchStore } from './workbench-store.js'

const [format = 'markdown', ...extra] = process.argv.slice(2)
if ((format !== 'markdown' && format !== 'csv') || extra.length) {
  console.error('用法：npm run feedback:export -- [markdown|csv]')
  process.exitCode = 1
} else {
  try {
    const db = openDatabase()
    try {
      const items = new WorkbenchStore(db).listAllFeedback()
      process.stdout.write(format === 'csv' ? formatFeedbackCsv(items) : formatFeedbackMarkdown(items, '全量反馈'))
    } finally {
      db.close()
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
