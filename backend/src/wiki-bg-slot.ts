import type { DatabaseSync } from 'node:sqlite'

type IdleRegistration = {
  listener: () => void
  owner?: string
}

/**
 * Shared single-slot coordinator for background Wiki model work (W2 maintenance + W3 catalog).
 * Guarantees at most one background model task executes at a time and always yields to active chat runs.
 */
export class WikiBackgroundSlot {
  private owner: string | null = null
  private readonly waitingOwners = new Set<string>()
  private readonly idleListeners = new Set<IdleRegistration>()

  constructor(private readonly db: DatabaseSync) {}

  hasActiveChatRuns(): boolean {
    try {
      const row = this.db.prepare(`SELECT 1 AS ok FROM runs WHERE status = 'running' LIMIT 1`).get()
      return row !== undefined
    } catch {
      return false
    }
  }

  isBusy(): boolean {
    return this.owner !== null
  }

  currentOwner(): string | null {
    return this.owner
  }

  tryAcquire(owner: string): boolean {
    if (this.owner !== null && this.owner !== owner) {
      this.waitingOwners.add(owner)
      return false
    }
    if (this.hasActiveChatRuns()) return false
    this.waitingOwners.delete(owner)
    this.owner = owner
    return true
  }

  release(owner: string): void {
    if (this.owner !== owner) return
    this.owner = null
    if (this.waitingOwners.size === 0) return

    const ownedListenerOwners = new Set<string>()
    for (const reg of this.idleListeners) {
      if (reg.owner !== undefined) ownedListenerOwners.add(reg.owner)
    }

    const unownedWaiters: string[] = []
    for (const waiter of this.waitingOwners) {
      if (waiter !== owner && !ownedListenerOwners.has(waiter)) {
        unownedWaiters.push(waiter)
      }
    }
    const hasUnownedWaiter = unownedWaiters.length > 0

    const toNotify: Array<() => void> = []
    const satisfiedOwners = new Set<string>()
    for (const reg of this.idleListeners) {
      if (reg.owner !== undefined) {
        if (reg.owner !== owner && this.waitingOwners.has(reg.owner)) {
          toNotify.push(reg.listener)
          satisfiedOwners.add(reg.owner)
        }
      } else if (hasUnownedWaiter) {
        toNotify.push(reg.listener)
      }
    }

    for (const satisfied of satisfiedOwners) {
      this.waitingOwners.delete(satisfied)
    }
    if (hasUnownedWaiter && toNotify.length > 0) {
      for (const waiter of unownedWaiters) {
        this.waitingOwners.delete(waiter)
      }
    }

    for (const listener of toNotify) {
      setImmediate(() => {
        try {
          listener()
        } catch {
          // Listener failures must not affect slot release.
        }
      })
    }
  }

  onIdle(listener: () => void, owner?: string): () => void {
    const reg: IdleRegistration = { listener, ...(owner !== undefined ? { owner } : {}) }
    this.idleListeners.add(reg)
    return () => {
      this.idleListeners.delete(reg)
      if (owner !== undefined) {
        this.waitingOwners.delete(owner)
      }
    }
  }
}
