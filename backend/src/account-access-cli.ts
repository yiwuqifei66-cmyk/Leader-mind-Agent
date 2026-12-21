import { confirmAdminAction } from './admin-confirmation.js'
import { withMaintenanceStore } from './maintenance-storage.js'

const [action, username, ...extra] = process.argv.slice(2)
const actions = ['invite', 'revoke-invite', 'disable']
if (!username || !action || extra.length || !actions.includes(action)) {
  console.error('用法 npm run account:access -- ' + actions.join('|') + ' <已核实账号>')
  process.exitCode = 1
} else {
  try {
    const actor = await confirmAdminAction(action, username)
    await withMaintenanceStore(async store => {
      if (action === 'invite') {
        const code = await store.issueInvitation(username)
        process.stdout.write(`仅交给已核实人员，24 小时内一次有效。切勿转发或记录。\n${code}\n`)
      } else if (action === 'disable') {
        await store.disable(username, actor)
        console.log('已停用并撤销会话。请另核对授权名单及资料交接。')
      } else {
        await store.revokeInvitation(username)
        console.log('凭据已撤销。')
      }
    })
  } catch {
    console.error('未完成。请使用受信任交互终端，核对操作权限、目标账号及数据库。')
    process.exitCode = 1
  }
}
