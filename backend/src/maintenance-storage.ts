import type { AccountRole, FeedbackItem } from './contracts.js'
import { AccountAuth } from './account-auth.js'
import { openDatabase, storageTarget } from './database.js'
import { WorkbenchStore } from './workbench-store.js'

interface MaintenanceStore {
  issueInvitation(username: string): string | Promise<string>
  revokeInvitation(username: string): void | Promise<void>
  disable(username: string, actor: string): void | Promise<void>
  setRole(username: string, role: AccountRole, actor?: string): Promise<boolean>
  listAllFeedback(): Promise<FeedbackItem[]>
}

// Both administrative commands must use the same explicitly selected target.
export async function withMaintenanceStore<T>(task: (store: MaintenanceStore) => Promise<T>): Promise<T> {
  const target = storageTarget()
  if (target.driver !== 'sqlite') {
    const { openPostgresRehearsal } = await import('./postgres/connection.js')
    const store = await openPostgresRehearsal(target.schema)
    try {
      return await task({
        issueInvitation: name => store.auth.issueInvitation(name),
        revokeInvitation: name => store.auth.revokeInvitation(name),
        disable: (name, actor) => store.auth.disable(name, actor),
        setRole: (name, role, actor) => store.auth.setRole(name, role, actor),
        listAllFeedback: () => store.workbench.listAllFeedback(),
      })
    } finally {
      await store.close()
    }
  }
  const db = openDatabase()
  try {
    return await task({
      issueInvitation: name => new AccountAuth(db, '').issueInvitation(name),
      revokeInvitation: name => new AccountAuth(db, '').revokeInvitation(name),
      disable: (name, actor) => new AccountAuth(db, '').disable(name, actor),
      setRole: async (name, role, actor) => new AccountAuth(db, '').setRole(name, role, actor),
      listAllFeedback: async () => new WorkbenchStore(db).listAllFeedback(),
    })
  } finally {
    db.close()
  }
}
