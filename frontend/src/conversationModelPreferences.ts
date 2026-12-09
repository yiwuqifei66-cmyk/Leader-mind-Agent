const preferencePrefix = "leader-mind-agent.conversation-model.v1.";
const lastConversationKey = "leader-mind-agent.last-model-conversation.v1";

export type ConversationModelPreference = { modelId: string; draft: boolean; temporary?: boolean };

function modelPreferencePrefix(accountId?: string) {
  return accountId ? `leader-mind-agent.account.${accountId}.conversation-model.v1.` : preferencePrefix;
}

function lastModelKey(accountId?: string) {
  return accountId ? `${lastConversationKey}.${accountId}` : lastConversationKey;
}

export function readConversationModelPreferences(accountId?: string) {
  const preferences = new Map<string, ConversationModelPreference>();
  const prefix = modelPreferencePrefix(accountId);
  try {
    const storage = window.localStorage;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key?.startsWith(prefix)) continue;
      try {
        const value = JSON.parse(storage.getItem(key) ?? "null") as Partial<ConversationModelPreference> | null;
        const id = key.slice(prefix.length);
        if (id && typeof value?.modelId === "string" && value.modelId) {
          preferences.set(id, { modelId: value.modelId, draft: value.draft === true, temporary: value.temporary === true });
        }
      } catch {
        // A damaged entry must not prevent other conversations from restoring.
      }
    }
  } catch {
    // The current page can remember model choices without browser storage.
  }
  return preferences;
}

export function saveConversationModelPreference(id: string, preference: ConversationModelPreference, accountId?: string) {
  try {
    window.localStorage.setItem(modelPreferencePrefix(accountId) + id, JSON.stringify(preference));
  } catch {
    // Keep the choice active for this page.
  }
}

export function readLastModelConversation(accountId?: string) {
  try {
    return window.sessionStorage.getItem(lastModelKey(accountId));
  } catch {
    return null;
  }
}

export function saveLastModelConversation(id: string, accountId?: string) {
  try {
    window.sessionStorage.setItem(lastModelKey(accountId), id);
  } catch {
    // The active conversation remains available on this page.
  }
}

export function removeConversationModelPreference(id: string, accountId?: string) {
  try {
    window.localStorage.removeItem(modelPreferencePrefix(accountId) + id);
  } catch {
    // The in-memory preference is still removed.
  }
  try {
    const key = lastModelKey(accountId);
    if (window.sessionStorage.getItem(key) === id) window.sessionStorage.removeItem(key);
  } catch {
    // Session storage may be unavailable independently of local storage.
  }
}
