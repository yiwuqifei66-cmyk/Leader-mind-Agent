import type { Citation } from "./demo";

export type AccountUser = { id: string; username: string; role: "leader" | "member" };
export type KnowledgeCategory = "policy" | "leader_script";
export type KnowledgeTopic = "consultation" | "enrollment" | "finance" | "communication" | "supervision" | "forms" | "other";

export const knowledgeTopicLabels: Record<KnowledgeTopic, string> = {
  consultation: "招生咨询与试听",
  enrollment: "报名排课与开班",
  finance: "收费退费与转课",
  communication: "家长沟通与话术",
  supervision: "督导考核与带教",
  forms: "常用协议与表格",
  other: "其他资料",
};

export type AttachedFileMeta = { fileName: string; mediaType: string; size: number; updatedAt: string };

export type DownloadableFile = Omit<AttachedFileMeta, "updatedAt"> & {
  documentId: string;
  source: "attachment" | "markdown";
  title: string;
  status: string;
  visibility: "personal" | "team";
  downloadUrl: string;
};

export type ServerCitation = Omit<Citation, "excerpt"> & {
  documentId: string;
  version: string | number;
  passageId: string;
  highlights?: string[];
  downloadable?: boolean;
  fileName?: string;
  visibility?: "personal" | "team";
  category?: KnowledgeCategory;
  canonicalDocumentId?: string;
  canonicalTitle?: string;
  canonicalTopic?: KnowledgeTopic;
  canonicalSection?: string;
  canonicalDownloadable?: boolean;
  canonicalFileName?: string;
};

export type CitationReference = Citation | ServerCitation;

export type CanonicalSection = { heading: string; text: string };

export type CanonicalPreview = {
  id: string;
  title: string;
  topic: KnowledgeTopic;
  summary: string;
  version: string;
  status: "sample" | "reviewed";
  sections: CanonicalSection[];
  matchedSection?: string;
  downloadable: true;
  attachedFile?: AttachedFileMeta;
};

export function citationKey(citation: CitationReference): string {
  return "documentId" in citation
    ? JSON.stringify([citation.documentId, citation.version, citation.passageId])
    : JSON.stringify([citation.title, citation.section]);
}

export type CitationPreview = ServerCitation & {
  source: string;
  text: string;
  isCurrent?: boolean;
  scope?: {
    campus?: { kind: "all" | "unknown" } | { kind: "specific"; names: string[] };
    format?: "online" | "offline" | "any" | "unknown";
  };
  canonical?: CanonicalPreview;
};

export type Clarification = { id: string; label: string; fill: string };

export const traceLabels = {
  searching_web: "检索外部网络参考",
  retrieving: "检索候选资料",
  checking_scope: "核对资料适用范围",
  composing: "组织答复步骤",
  verifying_citations: "核验原文引用",
} as const;

export type RunTraceStep = { stepIndex: number; phase: keyof typeof traceLabels; at: string };

function isTraceStep(value: unknown): value is RunTraceStep {
  if (typeof value !== "object" || value === null) return false;
  const step = value as Partial<RunTraceStep>;
  return typeof step.stepIndex === "number" && Number.isSafeInteger(step.stepIndex) && step.stepIndex > 0
    && typeof step.phase === "string" && Object.hasOwn(traceLabels, step.phase)
    && typeof step.at === "string" && Number.isFinite(Date.parse(step.at));
}

export function mergeRunTrace(previous: RunTraceStep[] = [], incoming: unknown): RunTraceStep[] {
  if (!Array.isArray(incoming) || incoming.length === 0) return previous;
  const merged = new Map(previous.map((step) => [step.stepIndex, step]));
  for (const step of incoming) {
    if (isTraceStep(step) && !merged.has(step.stepIndex)) merged.set(step.stepIndex, step);
  }
  return merged.size === previous.length ? previous : [...merged.values()].sort((a, b) => a.stepIndex - b.stepIndex);
}

export type UsedMemory = { id: string; text: string; kind: "preference" | "fact"; scope: string };

export type WebSource = { id: string; title: string; url: string; siteName?: string; snippet?: string };

export type AnswerAudience = "internal" | "parent" | "student" | "public_moments" | "general";
export type AnswerSourceKind = "internal_policy" | "web_reference" | "general_reference" | "conversation" | "verification";
export type AnswerSegment = {
  id: string;
  taskId?: string;
  audience: AnswerAudience;
  sourceKind: AnswerSourceKind;
  text: string;
  referenceIds?: string[];
  citations?: { documentId: string; version: string; passageId: string }[];
  webSourceIds?: string[];
  verified?: boolean;
};

export type RunAnswer = {
  id: string;
  kind: "answered" | "needs_more_info" | "insufficient" | "needs_verification" | "attachment_read" | "conversation";
  conversationMode?: "social" | "general" | "draft";
  title: string;
  steps: string[];
  conclusion?: string;
  deliverable?: { kind: "checklist" | "parent_message" | "steps"; text: string };
  segments?: AnswerSegment[];
  notices?: string[];
  followUp?: string;
  clarifications?: Clarification[];
  citations: ServerCitation[];
  webSources?: WebSource[];
  files?: DownloadableFile[];
  usedMemories?: UsedMemory[];
  attachmentEvidence?: AttachmentInfo & {
    excerpts: { text: string; startLine?: number; endLine?: number }[];
    fields?: { campus?: string; format?: "online" | "offline"; reviewStatus?: string };
    effectiveConditions?: { campus?: string; format?: "online" | "offline" };
    description?: string;
  };
};

export type Run = {
  id: string;
  conversationId: string;
  messageId: string;
  status: "running" | "completed" | "failed";
  sequence: number;
  text: string;
  thinking?: string;
  thinkingSequence?: number;
  modelId?: string;
  trace?: RunTraceStep[];
  answer?: RunAnswer;
  error?: { code: string; message: string };
};

export type ConversationSummary = { id: string; title: string; updatedAt: string; temporary?: boolean };
export type FeedbackCategory = "wrong_answer" | "missing_knowledge" | "bad_copy" | "want_file" | "other";
type FeedbackInput = {
  content: string;
  category?: FeedbackCategory;
  conversationId?: string;
  messageId?: string;
  answerId?: string;
};
export type FeedbackItem = Omit<FeedbackInput, "category"> & {
  sourceDeleted?: boolean
  id: string;
  category: FeedbackCategory;
  authorUsername: string;
  authorAccountId?: string;
  createdAt: string;
  updatedAt: string;
};
export type AttachmentInfo = { attachmentId: string; name: string; mediaType: string; size: number };
export type ConversationDetail = ConversationSummary & {
  exchanges: { id: string; question: string; run: Run; attachment?: AttachmentInfo }[];
};

export type ModelCatalog = {
  models: { id: string; label: string; supportsImage?: boolean }[];
  defaultModelId: string;
  webSearchAvailable?: boolean;
};

type AcceptedMessage = { messageId: string; runId: string };
type Delta = { sequence: number; text: string };

const jsonHeaders = { Accept: "application/json", "Content-Type": "application/json" };
export const authenticationRequiredEvent = "leader-workbench-authentication-required";
let requestAccount: string | undefined;

export function setRequestAccount(accountId: string | undefined) {
  requestAccount = accountId;
}

export class WorkbenchRequestError extends Error {
  constructor(readonly code: string | undefined, message: string) {
    super(message);
  }
}

async function checkedResponse(path: string, init?: RequestInit): Promise<Response> {
  const publicAuth = path.startsWith("/api/auth/") && !["/api/auth/password", "/api/auth/logout-all"].includes(path);
  const account = publicAuth ? undefined : requestAccount;
  const headers = new Headers(init?.headers);
  if (account) headers.set("X-Workbench-Account", account);
  const response = await fetch(path, { credentials: "same-origin", ...init, headers });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    if (account && account === requestAccount && body?.error?.code === "AUTH_REQUIRED") {
      window.dispatchEvent(new Event(authenticationRequiredEvent));
    }
    throw new WorkbenchRequestError(body?.error?.code, body?.error?.message || "工作台服务暂时无法响应，请稍后重试。");
  }
  return response;
}

export async function downloadKnowledgeFile(
  documentId: string, options?: { format?: "markdown"; fallbackName?: string },
) {
  const query = options?.format ? `?${new URLSearchParams({ format: options.format })}` : "";
  const account = requestAccount;
  const response = await checkedResponse(`/api/knowledge/${encodeURIComponent(documentId)}/download${query}`, { cache: "no-store" });
  const disposition = response.headers.get("Content-Disposition");
  const encoded = disposition?.match(/filename\*=UTF-8''([^;]+)/iu)?.[1];
  let fileName = disposition?.match(/filename="([^"]+)"/iu)?.[1] ?? options?.fallbackName ?? "document.md";
  if (encoded) {
    try {
      fileName = decodeURIComponent(encoded);
    } catch {
      // Keep the attachment's fallback filename.
    }
  }
  const blob = await response.blob();
  if (account !== requestAccount) throw new WorkbenchRequestError("AUTH_REQUIRED", "工作台账号已切换，请重新下载。");
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await checkedResponse(path, init);
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

export function post<T>(path: string, body?: object): Promise<T> {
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

export function createConversation(id: string, temporary?: boolean) {
  return post<ConversationDetail>("/api/conversations", temporary ? { id, temporary: true } : { id });
}

export function getConversation(id: string, signal?: AbortSignal) {
  return request<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`, { signal });
}

export function deleteConversation(id: string) {
  return request<{ deleted: true; id: string }>(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function attachmentUrl(conversationId: string, attachmentId: string) {
  return `/api/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export const imageAttachmentName = /\.(?:png|jpe?g|webp)$/iu;

export function uploadAttachment(conversationId: string, file: File) {
  const query = new URLSearchParams({ fileName: file.name });
  return request<AttachmentInfo>(`/api/conversations/${encodeURIComponent(conversationId)}/attachments?${query}`, {
    method: "POST", headers: { "Content-Type": "application/octet-stream", Accept: "application/json" }, body: file,
  });
}

export function sendMessage(conversationId: string, requestId: string, question: string, modelId?: string,
  attachmentId?: string, webSearch?: boolean) {
  const base = `/api/conversations/${encodeURIComponent(conversationId)}`;
  return post<AcceptedMessage>(`${base}/messages`, { requestId, question, modelId, attachmentId, webSearch });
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

export function getFeedback(signal?: AbortSignal) {
  return request<{ items: FeedbackItem[] }>("/api/feedback", { signal, cache: "no-store" });
}

export function createFeedback(payload: FeedbackInput) {
  return post<{ item: FeedbackItem }>("/api/feedback", payload);
}

export async function downloadFeedback(format: "markdown" | "csv") {
  const account = requestAccount;
  const response = await checkedResponse(`/api/feedback/export?format=${format}`, { cache: "no-store" });
  const blob = await response.blob();
  if (account !== requestAccount) return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = format === "csv" ? "trial-feedback.csv" : "trial-feedback.md";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function errorMessage(error: unknown): string {
  if (error instanceof TypeError || error instanceof SyntaxError) {
    return "暂时无法连接工作台服务，请检查连接后重试。";
  }
  return error instanceof Error ? error.message : "操作失败，请重试。";
}

export function subscribeRun(
  id: string,
  onUpdate: (run: Run, isFinal: boolean) => void,
  onDelta: (delta: Delta) => void,
  onDisconnect: () => void,
  onTrace: (step: RunTraceStep) => void,
  onThinking?: (delta: Delta) => void,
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
      onUpdate(run, event.type === "final");
    } catch {
      disconnect();
    }
  }

  events.addEventListener("snapshot", readRun);
  events.addEventListener("final", readRun);
  events.addEventListener("failed", readRun);
  events.addEventListener("trace", (event: MessageEvent<string>) => {
    if (closed) return;
    let payload: unknown;
    try { payload = JSON.parse(event.data); } catch { return; }
    if (isTraceStep(payload) && (payload as RunTraceStep & { runId?: string }).runId === id) {
      onTrace({ stepIndex: payload.stepIndex, phase: payload.phase, at: payload.at });
    }
  });
  function listenForDelta(type: "delta" | "thinking", onText: (delta: Delta) => void) {
    events.addEventListener(type, (event: MessageEvent<string>) => {
      if (closed) return;
      try {
        const delta = JSON.parse(event.data) as Delta;
        if (Number.isSafeInteger(delta.sequence) && typeof delta.text === "string") onText(delta);
      } catch {
        disconnect();
      }
    });
  }
  listenForDelta("delta", onDelta);
  if (onThinking) listenForDelta("thinking", onThinking);
  events.onerror = disconnect;

  return close;
}
