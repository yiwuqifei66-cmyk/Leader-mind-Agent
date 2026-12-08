import { X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, PointerEvent, ReactNode, RefObject } from "react";

interface WorkbenchDialogProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  initialFocus?: RefObject<HTMLElement | null>;
}

export function WorkbenchDialog({
  title,
  onClose,
  children,
  initialFocus,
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
    if (event.button !== 0 || event.target !== event.currentTarget) return;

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
        onClose();
      }}
      onPointerDown={closeFromBackdrop}
    >
      <header className="dialog-header">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="button-secondary" aria-label="关闭对话框" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>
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
