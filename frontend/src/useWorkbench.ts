import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  readConversationModelPreferences,
  readLastModelConversation,
  removeConversationModelPreference,
  saveConversationModelPreference,
  saveLastModelConversation,
} from "./conversationModelPreferences";
import type { ConversationModelPreference } from "./conversationModelPreferences";
import { practiceAnswer, practicePrompt, requestsPractice } from "./demo";
import type { Exchange } from "./demo";
import { readLegacyHistory } from "./legacyHistory";
import {
  createConversation,
  deleteConversation as deleteRemoteConversation,
  ensureSession,
  errorMessage,
  getConversation,
  getConversations,
  getModelCatalog,
  getRun,
  imageAttachmentName,
  mergeRunTrace,
  retryRun,
  sendMessage,
  subscribeRun,
  uploadAttachment,
  WorkbenchRequestError,
} from "./workbenchApi";
import type { AttachmentInfo, CitationReference, ConversationDetail, ConversationSummary, ModelCatalog, Run, RunAnswer } from "./workbenchApi";

export function availableReplyModels(models: ModelCatalog["models"] | undefined) {
  return models?.some(({ id }) => id !== "local-rules") ? models.filter(({ id }) => id !== "local-rules") : models;
}

export function canResendWithModel(
  model: ModelCatalog["models"][number] | undefined,
  originalModelId: string | undefined,
  attachment?: AttachmentInfo,
  file?: File,
) {
  const hasImage = attachment?.mediaType.startsWith("image/")
    || (file && (file.type.startsWith("image/") || imageAttachmentName.test(file.name)));
  return Boolean(model && model.id !== originalModelId && (!hasImage || model.supportsImage));
}

export type DisplayAnswer = {
  id?: string;
  kind?: RunAnswer["kind"];
  conversationMode?: RunAnswer["conversationMode"];
  title: string;
  steps: string[];
  conclusion?: RunAnswer["conclusion"];
  deliverable?: RunAnswer["deliverable"];
  notices?: RunAnswer["notices"];
  webSources?: RunAnswer["webSources"];
  files?: RunAnswer["files"];
  followUp?: string;
  clarifications?: RunAnswer["clarifications"];
  attachmentEvidence?: RunAnswer["attachmentEvidence"];
  usedMemories?: RunAnswer["usedMemories"];
  citations: CitationReference[];
};

export type DisplayExchange = {
  id: string;
  question: string;
  attachment?: AttachmentInfo;
  uploadingFile?: string;
  status: "running" | "completed" | "failed";
  answer?: DisplayAnswer;
  text?: string;
  thinking?: string;
  isLiveCompletion?: boolean;
  runId?: string;
  trace?: Run["trace"];
  replyStream?: ReplyStream;
  error?: string;
  retryable?: boolean;
  retrying?: boolean;
  needsAnotherModel?: boolean;
  canResend?: boolean;
  canDiscard?: boolean;
};

type Selection = { kind: "server" | "legacy" | "practice"; id: string; temporary?: boolean };
type SendFailure = { error?: string; modelUnavailable?: boolean };
type PendingSend = {
  requestId: string; question: string; modelId: string; webSearch: boolean;
  file?: File; attachment?: AttachmentInfo; temporary?: boolean;
} & SendFailure;
type RetryState = { messageId: string } & SendFailure;
type Connection = "connecting" | "ready" | "offline";
type DetailLoad = { id: string; error?: string };
type VisibleRun = Run & { replyStream?: ReplyStream; completedIn?: Selection };
type VisibleConversation = ConversationSummary & {
  exchanges: { id: string; question: string; run: VisibleRun; attachment?: AttachmentInfo }[];
};
type Details = Record<string, VisibleConversation>;

const removedModelMessage = "这条消息使用的模型已不可用。请选择其他模型后重新发送。";

function sendFailure(error: unknown): SendFailure {
  if (error instanceof WorkbenchRequestError && error.code === "MODEL_IMAGE_UNSUPPORTED") {
    return { error: error.message, modelUnavailable: true };
  }
  if (error instanceof WorkbenchRequestError && error.code === "MODEL_UNAVAILABLE") {
    return { error: removedModelMessage, modelUnavailable: true };
  }
  return { error: errorMessage(error) };
}

function draftSelection(temporary = false): Selection {
  return { kind: "server", id: crypto.randomUUID(), temporary };
}

function withoutConversation<T>(entries: Record<string, T>, id: string): Record<string, T> {
  const remaining = { ...entries };
  delete remaining[id];
  return remaining;
}

function localDisplay({ id, question, answer }: Exchange): DisplayExchange {
  return {
    id,
    question,
    status: "completed",
    answer: {
      title: answer.title,
      steps: answer.steps,
      followUp: answer.followUp,
      citations: answer.citation ? [answer.citation] : [],
    },
  };
}

export function updateRun(
  details: Details,
  conversationId: string,
  runId: string,
  update: (run: VisibleRun) => VisibleRun,
): Details {
  const current = details[conversationId];
  if (!current) return details;
  return {
    ...details,
    [conversationId]: {
      ...current,
      exchanges: current.exchanges.map((exchange) =>
        exchange.run.id === runId ? { ...exchange, run: update(exchange.run) } : exchange),
    },
  };
}

type ReplyStream = ReturnType<typeof createReplyStream>;

type ReplySnapshot = Pick<Run, "sequence" | "text" | "thinking" | "thinkingSequence"> & { restoredLength: number };

export function createReplyStream(sequence: number, text: string, thinking?: string, thinkingSequence?: number) {
  let snapshot: ReplySnapshot = { sequence, text, restoredLength: text.length,
    ...(thinking ? { thinking, thinkingSequence: thinkingSequence ?? 0 } : {}) };
  const listeners = new Set<() => void>();

  function update(next: typeof snapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    append(sequence: number, text: string) {
      if (sequence > snapshot.sequence) update({ ...snapshot, sequence, text: snapshot.text + text });
    },
    appendThinking(sequence: number, text: string) {
      if (sequence > (snapshot.thinkingSequence ?? 0)) {
        update({ ...snapshot, thinkingSequence: sequence, thinking: (snapshot.thinking ?? "") + text });
      }
    },
    restore(sequence: number, text: string, thinking?: string, thinkingSequence = 0) {
      const bodyAdvanced = sequence > snapshot.sequence;
      const thinkingAdvanced = Boolean(thinking && thinkingSequence > (snapshot.thinkingSequence ?? 0));
      if (bodyAdvanced || thinkingAdvanced) update({
        ...snapshot,
        ...(bodyAdvanced ? { sequence, text, restoredLength: text.length } : {}),
        ...(thinkingAdvanced ? { thinking, thinkingSequence } : {}),
      });
    },
  };
}

function restoreRun(run: Run): VisibleRun {
  const trace = mergeRunTrace([], run.trace);
  return run.status === "running"
    ? { ...run, trace, replyStream: createReplyStream(run.sequence, run.text, run.thinking, run.thinkingSequence) }
    : { ...run, trace };
}

function restoreConversation(conversation: ConversationDetail): VisibleConversation {
  return {
    ...conversation,
    exchanges: conversation.exchanges.map((exchange) => ({ ...exchange, run: restoreRun(exchange.run) })),
  };
}

function acknowledgedRun(conversationId: string, messageId: string, runId: string, modelId?: string): VisibleRun {
  return restoreRun({ id: runId, conversationId, messageId, modelId, status: "running", sequence: -1, text: "" });
}

export function useWorkbench(accountId?: string) {
  const [legacyHistory] = useState(() => accountId ? [] : readLegacyHistory());
  const [selection, setSelection] = useState(draftSelection);
  const [history, setHistory] = useState<ConversationSummary[]>([]);
  const [details, setDetails] = useState<Details>({});
  const [connection, setConnection] = useState<Connection>("connecting");
  const [connectionError, setConnectionError] = useState("");
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog | null>(null);
  const webSearchKey = `workbench.webSearch:${accountId ?? "anonymous"}`;
  const [webSearchPreferred, setWebSearchPreferred] = useState(() => {
    try {
      return localStorage.getItem(webSearchKey) !== "false";
    } catch {
      return true;
    }
  });
  const webSearchAvailable = modelCatalog?.webSearchAvailable === true;
  const webSearchEnabled = webSearchAvailable && webSearchPreferred;
  const [modelCatalogError, setModelCatalogError] = useState("");
  const [modelCatalogAttempt, setModelCatalogAttempt] = useState(0);
  const [modelPreferences, setModelPreferences] = useState(() => readConversationModelPreferences(accountId));
  const latestModelPreferences = useRef(modelPreferences);
  const [detailLoad, setDetailLoad] = useState<DetailLoad | null>(null);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [pendingSends, setPendingSends] = useState<Record<string, PendingSend | undefined>>({});
  const [retryStates, setRetryStates] = useState<Record<string, RetryState | undefined>>({});
  const [practice, setPractice] = useState<Exchange[]>([]);
  const [interruptedRun, setInterruptedRun] = useState<{ conversationId: string; runId: string } | null>(null);
  const [streamAttempt, setStreamAttempt] = useState(0);
  const automaticInitialSelection = useRef(true);
  const pendingOperations = useRef(new Set<string>());
  const deletingConversations = useRef(new Set<string>());
  const deletedConversations = useRef(new Set<string>());
  const activeStream = useRef<{ conversationId: string; close: () => void } | null>(null);
  const latestSelection = useRef(selection);

  useLayoutEffect(() => { latestSelection.current = selection; }, [selection]);

  const serverId = selection.kind === "server" ? selection.id : undefined;
  const currentDetail = serverId ? details[serverId] : undefined;
  const currentSend = serverId ? pendingSends[serverId] : undefined;
  const currentRetry = serverId ? retryStates[serverId] : undefined;
  const historyEntry = history.find((entry) => entry.id === serverId);
  const knownConversation = Boolean(historyEntry);
  const modelPreference = serverId ? modelPreferences.get(serverId) : undefined;
  const temporary = Boolean(serverId && (selection.temporary || currentSend?.temporary || currentDetail?.temporary
    || historyEntry?.temporary || modelPreference?.temporary));
  const availableModels = useMemo(() => availableReplyModels(modelCatalog?.models), [modelCatalog]);
  const preferredModelId = modelPreference?.modelId ?? modelCatalog?.defaultModelId;
  // Existing runs keep their model ID. A saved local choice only affects the composer.
  const selectedModelId = preferredModelId === "local-rules" && !availableModels?.some(({ id }) => id === "local-rules")
    ? modelCatalog?.defaultModelId : preferredModelId;
  const selectedModel = availableModels?.find(({ id }) => id === selectedModelId);
  const needsDetail = knownConversation && !currentDetail && !currentSend;
  const runningRun = currentDetail?.exchanges.find((exchange) => exchange.run.status === "running")?.run;
  const runningRunId = runningRun?.id;
  const replyStream = runningRun?.replyStream;

  useEffect(() => {
    let current = true;
    void ensureSession().then(getConversations).then(({ conversations }) => {
      if (!current) return;
      const remaining = conversations.filter(({ id }) => !deletedConversations.current.has(id));
      setHistory(remaining);
      setConnection("ready");
      if (automaticInitialSelection.current) {
        const lastId = readLastModelConversation(accountId);
        const canRestore = lastId && (latestModelPreferences.current.get(lastId)?.draft
          || remaining.some(({ id }) => id === lastId));
        const initialId = canRestore ? lastId : remaining[0]?.id;
        if (initialId) setSelection({ kind: "server", id: initialId });
      }
      automaticInitialSelection.current = false;
    }).catch((error: unknown) => {
      if (!current) return;
      setConnectionError(errorMessage(error));
      setConnection("offline");
    });
    return () => { current = false; };
  }, [accountId, connectionAttempt]);

  useEffect(() => {
    if (connection !== "ready") return;
    const request = new AbortController();
    void getModelCatalog(request.signal).then((catalog) => {
      if (!request.signal.aborted) setModelCatalog(catalog);
    }).catch(() => {
      if (!request.signal.aborted) setModelCatalogError("暂时无法读取可用模型。");
    });
    return () => request.abort();
  }, [connection, modelCatalogAttempt]);

  useEffect(() => {
    if (serverId && connection === "ready" && (knownConversation || modelPreference?.draft)) {
      saveLastModelConversation(serverId, accountId);
    }
  }, [accountId, serverId, connection, knownConversation, modelPreference]);

  useEffect(() => {
    if (!serverId || !needsDetail || connection !== "ready") return;
    let current = true;
    void getConversation(serverId).then((conversation) => {
      if (!current || deletedConversations.current.has(serverId)) return;
      setDetails((value) => ({ ...value, [serverId]: restoreConversation(conversation) }));
      setDetailLoad(null);
    }).catch((error: unknown) => {
      if (current && !deletedConversations.current.has(serverId)) setDetailLoad({ id: serverId, error: errorMessage(error) });
    });
    return () => { current = false; };
  }, [serverId, needsDetail, connection, detailAttempt]);

  useEffect(() => {
    if (!serverId || !runningRunId || !replyStream) return;

    const conversationId = serverId;
    const runId = runningRunId;
    const stream = replyStream;
    let cancelled = false;
    let connected = false;
    let failures = 0;
    let closeStream: (() => void) | undefined;
    let timeout: number | undefined;

    function confirmConnection() {
      if (connected) return;
      connected = true;
      setInterruptedRun(null);
    }

    function applySnapshot(incoming: Run, isFinal = false) {
      if (cancelled || incoming.id !== runId || incoming.conversationId !== conversationId) return;
      confirmConnection();
      const current = incoming.sequence >= stream.getSnapshot().sequence;
      const liveCompletion = isFinal && incoming.status === "completed";
      if (incoming.status === "running") {
        stream.restore(incoming.sequence, incoming.text, incoming.thinking, incoming.thinkingSequence);
      }
      const nextStream = incoming.status === "running" || liveCompletion ? stream : undefined;
      setDetails((value) => updateRun(value, conversationId, runId, (run) => {
        const trace = mergeRunTrace(run.trace, incoming.trace);
        return current
          ? { ...incoming, trace, replyStream: nextStream, completedIn: liveCompletion ? selection : undefined,
            modelId: incoming.modelId ?? run.modelId }
          : { ...run, trace };
      }));
    }

    function connect() {
      try {
        closeStream = subscribeRun(runId, applySnapshot, ({ sequence, text }) => {
          if (cancelled) return;
          confirmConnection();
          stream.append(sequence, text);
        }, recover, (step) => {
          if (!cancelled) setDetails((value) => updateRun(value, conversationId, runId, (run) => ({
            ...run, trace: mergeRunTrace(run.trace, [step]),
          })));
        }, ({ sequence, text }) => {
          if (cancelled) return;
          confirmConnection();
          stream.appendThinking(sequence, text);
        });
      } catch {
        recover();
      }
    }

    function recover() {
      if (cancelled) return;
      connected = false;
      setInterruptedRun({ conversationId, runId });
      failures += 1;
      if (failures > 3) return;
      timeout = window.setTimeout(() => {
        void getRun(runId).then((run) => {
          if (cancelled) return;
          applySnapshot(run);
          if (run.status === "running") connect();
        }).catch(recover);
      }, failures * 700);
    }

    function close() {
      cancelled = true;
      closeStream?.();
      window.clearTimeout(timeout);
    }

    const subscription = { conversationId, close };
    activeStream.current = subscription;
    connect();
    return () => {
      close();
      if (activeStream.current === subscription) activeStream.current = null;
    };
  }, [serverId, runningRunId, replyStream, selection, streamAttempt]);

  function reconnect() {
    setConnection("connecting");
    setConnectionError("");
    setModelCatalog(null);
    setModelCatalogError("");
    setConnectionAttempt((attempt) => attempt + 1);
  }

  function reloadModels() {
    setModelCatalog(null);
    setModelCatalogError("");
    setModelCatalogAttempt((attempt) => attempt + 1);
  }

  function reloadDetail() {
    setDetailLoad(null);
    setDetailAttempt((attempt) => attempt + 1);
  }

  function newConversation(temporary = false) {
    automaticInitialSelection.current = false;
    setDetailLoad(null);
    setSelection(draftSelection(temporary));
  }

  function selectConversation(id: string, kind: "server" | "legacy") {
    automaticInitialSelection.current = false;
    setDetailLoad(null);
    setSelection((current) => current.kind === kind && current.id === id ? current : { kind, id });
  }

  async function deleteConversation(id: string): Promise<boolean> {
    deletingConversations.current.add(id);
    try {
      await deleteRemoteConversation(id);
      deletedConversations.current.add(id);
      if (activeStream.current?.conversationId === id) activeStream.current.close();
      setHistory((current) => current.filter((entry) => entry.id !== id));
      setDetails((current) => withoutConversation(current, id));
      setPendingSends((current) => withoutConversation(current, id));
      setRetryStates((current) => withoutConversation(current, id));
      setDetailLoad((current) => current?.id === id ? null : current);
      setInterruptedRun((current) => current?.conversationId === id ? null : current);
      const preferences = new Map(latestModelPreferences.current);
      preferences.delete(id);
      latestModelPreferences.current = preferences;
      setModelPreferences(preferences);
      removeConversationModelPreference(id, accountId);
      const active = latestSelection.current;
      if (active.kind !== "server" || active.id !== id) return false;
      newConversation();
      return true;
    } finally {
      deletingConversations.current.delete(id);
    }
  }

  function rememberModelPreference(id: string, preference: ConversationModelPreference) {
    const updated = new Map(latestModelPreferences.current);
    updated.set(id, preference);
    latestModelPreferences.current = updated;
    setModelPreferences(updated);
    saveConversationModelPreference(id, preference, accountId);
  }

  function toggleWebSearch() {
    if (!webSearchAvailable) return;
    setWebSearchPreferred(!webSearchPreferred);
    try {
      localStorage.setItem(webSearchKey, String(!webSearchPreferred));
    } catch {
      // Storage may be blocked. The toggle still works for this session.
    }
  }

  function selectModel(modelId: string) {
    if (!serverId || !availableModels?.some(({ id }) => id === modelId)) return;
    rememberModelPreference(serverId, { modelId, draft: !knownConversation, temporary });
  }

  async function submitRemote(id: string, submission: PendingSend) {
    pendingOperations.current.add(id);
    setPendingSends((value) => ({ ...value, [id]: { ...submission, error: undefined, modelUnavailable: undefined } }));
    try {
      const conversation = details[id] ?? await createConversation(id, submission.temporary);
      if (deletedConversations.current.has(id)) return;
      if (submission.temporary && conversation.temporary !== true) {
        throw new Error("后端尚未确认临时对话，消息没有发送。请重新开始临时对话。");
      }
      if (submission.file && !submission.attachment) {
        const attachment = await uploadAttachment(id, submission.file);
        if (deletedConversations.current.has(id)) return;
        submission = { ...submission, attachment, file: undefined };
        setPendingSends((value) => ({ ...value, [id]: { ...submission, error: undefined, modelUnavailable: undefined } }));
      }
      const { messageId, runId } = await sendMessage(id, submission.requestId, submission.question, submission.modelId,
        submission.attachment?.attachmentId, submission.webSearch);
      // Reload the canonical transcript because another tab can write to this conversation.
      const synced = await getConversation(id, AbortSignal.timeout(1250)).catch(() => undefined);
      if (deletedConversations.current.has(id)) return;
      const fallbackTitle = conversation.exchanges.length === 0
        ? Array.from((submission.question || submission.attachment?.name || "新对话").replace(/\s+/gu, " ")).slice(0, 60).join("")
        : conversation.title;
      const title = synced?.title ?? fallbackTitle;
      const updatedAt = synced?.updatedAt ?? new Date().toISOString();
      const summary = { id, title, updatedAt, temporary: synced?.temporary ?? conversation.temporary };

      setDetails((value) => {
        if (synced) return { ...value, [id]: restoreConversation(synced) };
        const latest = value[id] ?? conversation;
        const previous = latest.exchanges.find((exchange) => exchange.id === messageId);
        const exchanges = previous ? latest.exchanges : [...latest.exchanges, {
          id: messageId,
          question: submission.question,
          attachment: submission.attachment,
          run: acknowledgedRun(id, messageId, runId, submission.modelId),
        }];
        return { ...value, [id]: { ...summary, exchanges } };
      });
      setHistory((value) => [summary, ...value.filter((entry) => entry.id !== id)]);
      setPendingSends((value) => ({ ...value, [id]: undefined }));
      const preference = latestModelPreferences.current.get(id);
      if (preference?.draft) rememberModelPreference(id, { ...preference, draft: false });
    } catch (error) {
      if (deletedConversations.current.has(id)) return;
      const failure = sendFailure(error);
      setPendingSends((value) => ({ ...value, [id]: { ...submission, ...failure } }));
      if (failure.modelUnavailable) reloadModels();
      if (error instanceof WorkbenchRequestError && error.code === "RUN_ACTIVE") {
        const synced = await getConversation(id, AbortSignal.timeout(1250)).catch(() => undefined);
        if (synced && !deletedConversations.current.has(id)) setDetails((value) => ({ ...value, [id]: restoreConversation(synced) }));
      }
    } finally {
      pendingOperations.current.delete(id);
    }
  }

  function sendQuestion(rawQuestion: string, file?: File): boolean {
    const question = rawQuestion.trim();
    if ((!question && !file) || selection.kind === "legacy") return false;
    automaticInitialSelection.current = false;

    if (!file && !temporary && (requestsPractice(question) || selection.kind === "practice")) {
      const previous = selection.kind === "practice" ? practice : [];
      const entry: Exchange = {
        id: crypto.randomUUID(),
        question,
        answer: requestsPractice(question) ? practicePrompt : practiceAnswer,
      };
      setPractice([...previous, entry]);
      setSelection({ kind: "practice", id: "current-page-practice" });
      return true;
    }

    if (!serverId || connection !== "ready" || !selectedModel || runningRunId || needsDetail
      || currentSend || pendingOperations.current.has(serverId) || deletingConversations.current.has(serverId)) return false;
    void submitRemote(serverId, { requestId: crypto.randomUUID(), question, modelId: selectedModel.id,
      webSearch: webSearchEnabled, file, temporary });
    return true;
  }

  async function retryExchange(id: string) {
    if (!serverId || connection !== "ready" || pendingOperations.current.has(serverId)
      || deletingConversations.current.has(serverId)) return;

    if (currentSend?.requestId === id && currentSend.error && !currentSend.modelUnavailable) {
      await submitRemote(serverId, currentSend);
      return;
    }

    const exchange = currentDetail?.exchanges.find((item) => item.id === id);
    if (!exchange || exchange.run.status !== "failed" || runningRunId || currentSend) return;
    if ((currentRetry?.messageId === id && currentRetry.modelUnavailable)
      || exchange.run.error?.code === "MODEL_UNAVAILABLE") return;

    pendingOperations.current.add(serverId);
    setRetryStates((value) => ({ ...value, [serverId]: { messageId: id } }));
    try {
      const { messageId, runId } = await retryRun(exchange.run.id);
      if (deletedConversations.current.has(serverId)) return;
      setDetails((value) => updateRun(value, serverId, exchange.run.id, () =>
        acknowledgedRun(serverId, messageId, runId, exchange.run.modelId)));
      setRetryStates((value) => ({ ...value, [serverId]: undefined }));
    } catch (error) {
      if (deletedConversations.current.has(serverId)) return;
      const failure = sendFailure(error);
      if (failure.modelUnavailable) {
        setRetryStates((value) => ({ ...value, [serverId]: { messageId: id, ...failure } }));
        reloadModels();
        return;
      }
      // The server may have accepted a retry before its response disconnected.
      const latest = await getConversation(serverId, AbortSignal.timeout(1250)).catch(() => undefined);
      if (deletedConversations.current.has(serverId)) return;
      const latestExchange = latest?.exchanges.find((item) => item.id === id);
      if (latest && latestExchange && latestExchange.run.id !== exchange.run.id) {
        setDetails((value) => ({ ...value, [serverId]: restoreConversation(latest) }));
        setRetryStates((value) => ({ ...value, [serverId]: undefined }));
      } else {
        setRetryStates((value) => ({ ...value, [serverId]: { messageId: id, ...failure } }));
      }
    } finally {
      pendingOperations.current.delete(serverId);
    }
  }

  const latestMessageId = currentDetail?.exchanges.at(-1)?.id;
  const exchanges: DisplayExchange[] = (currentDetail?.exchanges ?? []).map(({ id, question, run, attachment }) => {
    const retry = currentRetry?.messageId === id ? currentRetry : undefined;
    const modelUnavailable = Boolean(retry?.modelUnavailable || run.error?.code === "MODEL_UNAVAILABLE"
      || (run.modelId && modelCatalog && !modelCatalog.models.some((model) => model.id === run.modelId)));
    const canRecover = run.status === "failed" && !currentSend;
    return {
      id,
      question,
      attachment,
      status: run.status,
      answer: run.answer,
      text: run.text,
      thinking: run.thinking,
      isLiveCompletion: run.completedIn === selection,
      runId: run.id,
      trace: run.trace,
      replyStream: run.status === "running" || run.completedIn === selection ? run.replyStream : undefined,
      error: run.status === "failed" && modelUnavailable ? removedModelMessage : retry?.error ?? run.error?.message,
      retryable: canRecover && !modelUnavailable,
      retrying: Boolean(retry && !retry.error),
      needsAnotherModel: canRecover && id === latestMessageId && modelUnavailable,
      canResend: canResendWithModel(selectedModel, run.modelId, attachment),
    };
  });

  if (currentSend) {
    exchanges.push({
      id: currentSend.requestId,
      question: currentSend.question,
      attachment: currentSend.attachment,
      uploadingFile: currentSend.file?.name,
      status: currentSend.error ? "failed" : "running",
      error: currentSend.error,
      retryable: Boolean(currentSend.error && !currentSend.modelUnavailable),
      canDiscard: Boolean(currentSend.error),
      needsAnotherModel: currentSend.modelUnavailable,
      canResend: canResendWithModel(selectedModel, currentSend.modelId, currentSend.attachment, currentSend.file),
    });
  }

  function resendExchange(id: string) {
    if (!serverId || connection !== "ready" || !selectedModel || runningRunId
      || pendingOperations.current.has(serverId) || deletingConversations.current.has(serverId)) return false;
    const exchange = exchanges.at(-1);
    if (!exchange || exchange.id !== id || !exchange.needsAnotherModel || !exchange.canResend) return false;
    void submitRemote(serverId, { requestId: crypto.randomUUID(), question: exchange.question, modelId: selectedModel.id,
      webSearch: webSearchEnabled, attachment: exchange.attachment, file: currentSend?.file, temporary });
    return true;
  }

  function discardUnacceptedSend(id: string): boolean {
    if (!serverId || currentSend?.requestId !== id || !currentSend.error) return false;
    setPendingSends((value) => ({ ...value, [serverId]: undefined }));
    return true;
  }

  function invalidateMemory(id: string) {
    setDetails((current) => Object.fromEntries(Object.entries(current).map(([conversationId, conversation]) => [
      conversationId, {
        ...conversation,
        exchanges: conversation.exchanges.map((exchange) => {
          const answer = exchange.run.answer;
          if (!answer?.usedMemories?.some((memory) => memory.id === id)) return exchange;
          return { ...exchange, run: { ...exchange.run, answer: {
            ...answer, usedMemories: answer.usedMemories.filter((memory) => memory.id !== id),
          } } };
        }),
      },
    ])));
  }

  const legacy = selection.kind === "legacy"
    ? legacyHistory.find((entry) => entry.id === selection.id) : undefined;
  const pendingHistory = Object.entries(pendingSends).flatMap(([id, pending]) =>
    pending && !history.some((entry) => entry.id === id)
      ? [{ id, localOnly: true, temporary: pending.temporary, title: pending.question || pending.attachment?.name || pending.file?.name || "新对话" }]
      : []);
  const drafts = Array.from(modelPreferences).flatMap(([id, preference]) =>
    preference.draft && !pendingSends[id] && !history.some((entry) => entry.id === id)
      ? [{ id, localOnly: true, title: "未发送的对话", temporary: preference.temporary }] : []);

  return {
    activeId: selection.id,
    view: selection.kind,
    temporary,
    exchanges: legacy ? legacy.exchanges.map(localDisplay)
      : selection.kind === "practice" ? practice.map(localDisplay) : exchanges,
    conversations: [...pendingHistory, ...drafts, ...history],
    memoryConversations: history.filter((entry) => !entry.temporary),
    legacyHistory,
    connection,
    connectionError,
    modelCatalog,
    webSearchAvailable,
    webSearchEnabled,
    toggleWebSearch,
    availableModels,
    modelCatalogError,
    selectedModel,
    modelChoiceUnavailable: Boolean(modelCatalog && modelPreference && !selectedModel),
    detailLoading: needsDetail && detailLoad?.id !== serverId,
    detailError: detailLoad?.id === serverId ? detailLoad?.error : undefined,
    isSending: Boolean(runningRunId || (currentSend && !currentSend.error) || (currentRetry && !currentRetry.error)),
    hasUnacceptedQuestion: Boolean(currentSend?.error),
    streamInterrupted: Boolean(runningRunId && interruptedRun?.runId === runningRunId),
    reconnect,
    reloadModels,
    selectModel,
    reloadDetail,
    resumeStream: () => setStreamAttempt((attempt) => attempt + 1),
    newConversation,
    selectConversation,
    deleteConversation,
    sendQuestion,
    retryExchange,
    resendExchange,
    discardUnacceptedSend,
    invalidateMemory,
  };
}
