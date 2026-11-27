import type { Answer, Citation, Conversation, Exchange } from "./demo";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCitation(value: unknown): value is Citation {
  return isRecord(value) && typeof value.title === "string"
    && typeof value.section === "string" && typeof value.status === "string"
    && typeof value.excerpt === "string";
}

function isAnswer(value: unknown): value is Answer {
  return isRecord(value)
    && typeof value.title === "string"
    && Array.isArray(value.steps)
    && value.steps.every((step: unknown) => typeof step === "string")
    && (value.followUp === undefined || typeof value.followUp === "string")
    && (value.citation === undefined || isCitation(value.citation));
}

function isExchange(value: unknown): value is Exchange {
  return isRecord(value) && typeof value.id === "string"
    && typeof value.question === "string" && isAnswer(value.answer);
}

function isConversation(value: unknown): value is Conversation {
  return isRecord(value) && typeof value.id === "string" && typeof value.title === "string"
    && Array.isArray(value.exchanges) && value.exchanges.length > 0 && value.exchanges.every(isExchange);
}

export function readLegacyHistory(): Conversation[] {
  try {
    const raw = window.localStorage.getItem("leader-mind-agent.workbench.v1");
    const stored: unknown = raw ? JSON.parse(raw) : null;
    if (isRecord(stored) && Array.isArray(stored.conversations)) {
      return stored.conversations.filter(isConversation);
    }
  } catch {
    // Browser storage may be disabled or contain data from an older build.
  }
  return [];
}
