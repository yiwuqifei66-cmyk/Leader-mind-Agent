export function draftKey(accountId: string | undefined, view: string, activeId: string): string {
  return `${accountId ?? 'anon'}::${view}::${activeId || '__new__'}`
}

export function saveDraft(store: Map<string, string>, key: string, value: string): void {
  if (value) store.set(key, value)
  else store.delete(key)
}

export function loadDraft(store: Map<string, string>, key: string): string {
  return store.get(key) ?? ''
}

export function clearConversationDraft(store: Map<string, string>, accountId: string | undefined, conversationId: string): void {
  const prefix = `${accountId ?? 'anon'}::`
  for (const key of [...store.keys()]) {
    if (key.startsWith(prefix) && key.endsWith(`::${conversationId}`)) store.delete(key)
  }
}

export function clearAccountDrafts(store: Map<string, string>, accountId: string | undefined): void {
  const prefix = `${accountId ?? 'anon'}::`
  for (const key of [...store.keys()]) {
    if (key.startsWith(prefix)) store.delete(key)
  }
}

export function shouldConfirmDraftOverwrite(currentDraft: string, nextValue: string): boolean {
  return Boolean(currentDraft.trim()) && currentDraft !== nextValue
}

export function shouldConfirmAttachmentSwitch(hasAttachment: boolean, isSameConversation: boolean): boolean {
  return hasAttachment && !isSameConversation
}
