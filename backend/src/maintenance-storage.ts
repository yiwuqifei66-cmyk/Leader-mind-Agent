import type { AccountRole, FeedbackItem } from './contracts.js'
import { AccountAuth } from './account-auth.js'
import { openDatabase, storageTarget } from './database.js'
import { WorkbenchStore } from './workbench-store.js'

interface MaintenanceStore {
  setRole(username: string, role: AccountRole): Promise<boolean>
  listAllFeedback(): Promise<FeedbackItem[]>
}

// Both administrative commands must use the same explicitly selected target.
export async function withMaintenanceStore<T>(task: (store: MaintenanceStore) => Promise<T>): Promise<T> {
  const target = storageTarget()
  if (target.driver === 'postgres-rehearsal') {
    const { openPostgresRehearsal } = await import('./postgres/connection.js')
    const store = await openPostgresRehearsal(target.schema)
    try {
      return await task({
        setRole: (name, role) => store.auth.setRole(name, role),
        listAllFeedback: () => store.workbench.listAllFeedback(),
      })
    } finally {
      await store.close()
    }
  }
  const db = openDatabase()
  try {
    return await task({
      setRole: async (name, role) => new AccountAuth(db, '').setRole(name, role),
      listAllFeedback: async () => new WorkbenchStore(db).listAllFeedback(),
    })
  } finally {
    db.close()
  }
}
