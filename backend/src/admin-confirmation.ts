import { userInfo } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { grantName } from './account-access.js'

// The maintenance terminal must be protected by the organization's own login.
export async function confirmAdminAction(action: string, username: string) {
  const target = grantName(username)
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Interactive terminal required')
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const confirmed = await input.question(`已核实身份和工单后，请再次输入 ${action} 的目标账号 ${target} 以确认。\n`)
    if (grantName(confirmed) !== target) throw new Error('Account mismatch')
    return 'os:' + userInfo().username
  } finally { input.close() }
}
