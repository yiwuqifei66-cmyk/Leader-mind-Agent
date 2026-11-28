import type { Citation } from "./demo";

export type ServerCitation = Omit<Citation, "excerpt"> & {
  documentId: string;
  version: string | number;
  passageId: string;
};

export type CitationReference = Citation | ServerCitation;

export function citationKey(citation: CitationReference): string {
  return "documentId" in citation
    ? JSON.stringify([citation.documentId, citation.version, citation.passageId])
    : JSON.stringify([citation.title, citation.section]);
}

export type CitationPreview = ServerCitation & { source: string; text: string };

export type RunAnswer = {
  id: string;
  kind: "answered" | "needs_more_info" | "insufficient" | "needs_verification";
  title: string;
  steps: string[];
  followUp?: string;
  citations: ServerCitation[];
};

export type Run = {
  id: string;
  conversationId: string;
  messageId: string;
  status: "running" | "completed" | "failed";
  sequence: number;
  text: string;
  modelId?: string;
  answer?: RunAnswer;
  error?: { code: string; message: string };
};

export type ConversationSummary = { id: string; title: string; updatedAt: string };
export type ConversationDetail = ConversationSummary & {
  exchanges: { id: string; question: string; run: Run }[];
};

export type ModelCatalog = { models: { id: string; label: string }[]; defaultModelId: string };

type AcceptedMessage = { messageId: string; runId: string };
type Delta = { sequence: number; text: string };

const jsonHeaders = { Accept: "application/json", "Content-Type": "application/json" };

export class WorkbenchRequestError extends Error {
  constructor(readonly code: string | undefined, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin", ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    throw new WorkbenchRequestError(body?.error?.code, body?.error?.message || "工作台服务暂时无法响应，请稍后重试。");
  }
  return await response.json() as T;
}

function post<T>(path: string, body?: object): Promise<T> {
  return request<T>(path, {
    method: "POST",
    headers: body ? jsonHeaders : { Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

let sessionRequest: Promise<{ ok: true }> | undefined;

export function ensureSession(): Promise<{ ok: true }> {
  const establish = () => post<{ ok: true }>("/api/workbench/session");
  // Two tabs without a cookie must not establish separate anonymous sessions concurrently.
  async function establishOnce() {
    if (navigator.locks) return await navigator.locks.request("leader-workbench-session", establish);
    return await establish();
  }
  sessionRequest ??= establishOnce().finally(() => {
    sessionRequest = undefined;
  });
  return sessionRequest;
}

export function getConversations() {
  return request<{ conversations: ConversationSummary[] }>("/api/conversations");
}

export async function getModelCatalog(signal: AbortSignal) {
  const catalog = await request<ModelCatalog>("/api/workbench/models", { signal, cache: "no-store" });
  if (!Array.isArray(catalog?.models) || !catalog.models.every((model) =>
    typeof model?.id === "string" && model.id && typeof model.label === "string" && model.label)
    || !catalog.models.some((model) => model.id === catalog.defaultModelId)) {
    throw new Error("工作台返回了无效的可用模型列表。");
  }
  return catalog;
}

export function createConversation(id: string) {
  return post<ConversationDetail>("/api/conversations", { id });
}

export function getConversation(id: string, signal?: AbortSignal) {
  return request<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`, { signal });
}

export function sendMessage(conversationId: string, requestId: string, question: string, modelId?: string) {
  const base = `/api/conversations/${encodeURIComponent(conversationId)}`;
  return post<AcceptedMessage>(`${base}/messages`, { requestId, question, modelId });
}

export function getRun(id: string) {
  return request<Run>(`/api/runs/${encodeURIComponent(id)}`);
}

export function retryRun(id: string) {
  return post<AcceptedMessage>(`/api/runs/${encodeURIComponent(id)}/retry`);
}

export function getCitationPreview(citation: Pick<ServerCitation, "documentId" | "version" | "passageId">, signal: AbortSignal) {
  const query = new URLSearchParams({ version: String(citation.version), passageId: citation.passageId });
  return request<CitationPreview>(`/api/knowledge/${encodeURIComponent(citation.documentId)}/preview?${query}`, { signal, cache: "no-store" });
}

export function sendFeedback(messageId: string, reason: string) {
  return post<{ feedbackId: string }>(`/api/messages/${encodeURIComponent(messageId)}/feedback`, { reason });
}

export function errorMessage(error: unknown): string {
  if (error instanceof TypeError || error instanceof SyntaxError) {
    return "暂时无法连接工作台服务，请检查连接后重试。";
  }
  return error instanceof Error ? error.message : "操作失败，请重试。";
}

export function subscribeRun(
  id: string,
  onUpdate: (run: Run) => void,
  onDelta: (delta: Delta) => void,
  onDisconnect: () => void,
): () => void {
  const events = new EventSource(`/api/runs/${encodeURIComponent(id)}/events`);
  let closed = false;

  function close() {
    closed = true;
    events.close();
  }

  function disconnect() {
    if (closed) return;
    close();
    onDisconnect();
  }

  function readRun(event: MessageEvent<string>) {
    if (closed) return;
    try {
      const run = JSON.parse(event.data) as Run;
      if (run.status !== "running") close();
      onUpdate(run);
    } catch {
      disconnect();
    }
  }

  events.addEventListener("snapshot", readRun);
  events.addEventListener("final", readRun);
  events.addEventListener("failed", readRun);
  events.addEventListener("delta", (event: MessageEvent<string>) => {
    if (closed) return;
    try {
      onDelta(JSON.parse(event.data) as Delta);
    } catch {
      disconnect();
    }
  });
  events.onerror = disconnect;

  return close;
}
