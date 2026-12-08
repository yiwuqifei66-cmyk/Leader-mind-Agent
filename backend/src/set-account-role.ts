import { AccountAuth } from './account-auth.js'
import { openDatabase } from './database.js'

const [username, role, ...extra] = process.argv.slice(2)
if (!username || (role !== 'leader' && role !== 'member') || extra.length) {
  console.error('用法：npm run account:set-role -- <username> <leader|member>')
  process.exitCode = 1
} else {
  const db = openDatabase()
  try {
    if (!new AccountAuth(db, '').setRole(username, role)) throw new Error('账号不存在。')
    console.log('账号角色已更新。')
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally {
    db.close()
  }
}
