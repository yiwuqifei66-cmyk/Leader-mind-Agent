import { confirmAdminAction } from './admin-confirmation.js'
import { withMaintenanceStore } from './maintenance-storage.js'

const [username, role, ...extra] = process.argv.slice(2)
if (!username || (role !== 'leader' && role !== 'member') || extra.length) {
  console.error('用法：npm run account:set-role -- <username> <leader|member>')
  process.exitCode = 1
} else {
  try {
    const actor = await confirmAdminAction('设置角色 ' + role, username)
    if (await withMaintenanceStore(store => store.setRole(username, role, actor))) {
      console.log('账号角色已更新。')
    } else {
      console.error('账号不存在。')
      process.exitCode = 1
    }
  } catch {
    console.error('账号角色更新失败，请核对数据库目标、连接和权限。')
    process.exitCode = 1
  }
}
