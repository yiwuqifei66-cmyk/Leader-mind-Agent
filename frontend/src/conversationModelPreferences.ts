const preferencePrefix = "leader-mind-agent.conversation-model.v1.";
const lastConversationKey = "leader-mind-agent.last-model-conversation.v1";

export type ConversationModelPreference = { modelId: string; draft: boolean; temporary?: boolean };

export function readConversationModelPreferences() {
  const preferences = new Map<string, ConversationModelPreference>();
  try {
    const storage = window.localStorage;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key?.startsWith(preferencePrefix)) continue;
      try {
        const value = JSON.parse(storage.getItem(key) ?? "null") as Partial<ConversationModelPreference> | null;
        const id = key.slice(preferencePrefix.length);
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

export function saveConversationModelPreference(id: string, preference: ConversationModelPreference) {
  try {
    window.localStorage.setItem(preferencePrefix + id, JSON.stringify(preference));
  } catch {
    // Keep the choice active for this page.
  }
}

export function readLastModelConversation() {
  try {
    return window.sessionStorage.getItem(lastConversationKey);
  } catch {
    return null;
  }
}

export function saveLastModelConversation(id: string) {
  try {
    window.sessionStorage.setItem(lastConversationKey, id);
  } catch {
    // The active conversation remains available on this page.
  }
}
