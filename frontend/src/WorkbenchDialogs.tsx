import { X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, PointerEvent, ReactNode, RefObject } from "react";
import { errorMessage } from "./workbenchApi";

interface WorkbenchDialogProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  initialFocus?: RefObject<HTMLElement | null>;
  busy?: boolean;
}

export function WorkbenchDialog({
  title,
  onClose,
  children,
  initialFocus,
  busy = false,
}: WorkbenchDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const modal = dialog.current;
    if (!modal) return;

    const previousFocus = document.activeElement;
    if (!modal.open) modal.showModal();
    initialFocus?.current?.focus({ preventScroll: true });

    return () => {
      modal.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [initialFocus]);

  function closeFromBackdrop(event: PointerEvent<HTMLDialogElement>) {
    if (busy || event.button !== 0 || event.target !== event.currentTarget) return;

    const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
    if (
      event.clientX < left || event.clientX > right ||
      event.clientY < top || event.clientY > bottom
    ) {
      onClose();
    }
  }

  return (
    <dialog
      ref={dialog}
      className="workbench-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onPointerDown={closeFromBackdrop}
    >
      <header className="dialog-header">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="button-secondary" aria-label="关闭对话框" onClick={onClose} disabled={busy}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>
  );
}

interface DeleteConversationDialogProps {
  title: string;
  onClose: () => void;
  onDelete: () => Promise<void>;
}

export function DeleteConversationDialog({ title, onClose, onDelete }: DeleteConversationDialogProps) {
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  async function confirmDeletion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (deleting) return;
    setDeleting(true);
    setError("");
    try {
      await onDelete();
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
      setDeleting(false);
    }
  }

  return (
    <WorkbenchDialog title="删除对话" onClose={onClose} initialFocus={cancelButton} busy={deleting}>
      <form onSubmit={(event) => void confirmDeletion(event)}>
        <p className="dialog-copy delete-conversation-copy">确定删除「{title}」吗？删除后该对话的记录与附件将无法恢复。已提交的反馈仍保留，可在试用反馈中查看。</p>
        {error && <p className="dialog-copy" role="alert">{error}</p>}
        {deleting && <span className="sr-only" role="status">正在删除对话</span>}
        <div className="dialog-actions">
          <button ref={cancelButton} type="button" className="button-secondary" disabled={deleting} onClick={onClose}>取消</button>
          <button type="submit" className="button-secondary delete-conversation-confirm" disabled={deleting}>
            {deleting ? "正在删除" : "确认删除"}
          </button>
        </div>
      </form>
    </WorkbenchDialog>
  );
}

interface FeedbackDialogProps {
  onClose: () => void;
  onSubmit: (reason: string) => Promise<boolean>;
}

export function FeedbackDialog({ onClose, onSubmit }: FeedbackDialogProps) {
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const reasonId = useId();
  const errorId = useId();
  const [reason, setReason] = useState("");
  const [showError, setShowError] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  async function submitFeedback(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const trimmedReason = reason.trim();

    if (!trimmedReason) {
      setShowError(true);
      reasonField.current?.focus();
      return;
    }

    setSaveFailed(false);
    setSaving(true);
    try {
      setSaveFailed(!await onSubmit(trimmedReason));
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <WorkbenchDialog title="反馈问题" onClose={onClose} initialFocus={reasonField}>
      <form noValidate onSubmit={(event) => void submitFeedback(event)}>
        <label htmlFor={reasonId} className="dialog-field">
          <span>反馈原因</span>
          <textarea
            id={reasonId}
            ref={reasonField}
            value={reason}
            required
            maxLength={2000}
            rows={4}
            aria-invalid={showError}
            aria-describedby={showError ? errorId : undefined}
            onChange={(event) => {
              setReason(event.target.value);
              setShowError(false);
              setSaveFailed(false);
            }}
          />
        </label>
        {showError && <p id={errorId} className="dialog-copy" role="alert">请输入反馈原因。</p>}
        {saveFailed && <p className="dialog-copy" role="alert">反馈暂时无法提交。你的内容已保留，可以重试。</p>}
        <div className="dialog-actions">
          <button type="button" className="button-secondary" onClick={onClose}>取消</button>
          <button type="submit" className="button-primary" disabled={saving}>{saving ? "正在提交" : "提交反馈"}</button>
        </div>
      </form>
    </WorkbenchDialog>
  );
}
