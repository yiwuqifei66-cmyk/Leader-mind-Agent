import { X } from "lucide-react";
import { useEffect, useState } from "react";
import type { RefObject } from "react";
import { citationKey, errorMessage, getCitationPreview } from "./workbenchApi";
import type { CitationPreview, CitationReference } from "./workbenchApi";

interface ReferencePanelProps {
  id: string;
  panelRef: RefObject<HTMLElement | null>;
  open: boolean;
  citations: CitationReference[];
  selectedCitation: CitationReference | null;
  onSelect: (citation: CitationReference) => void;
  onClose: () => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}

export function ReferencePanel({
  id,
  panelRef,
  open,
  citations,
  selectedCitation,
  onSelect,
  onClose,
  headingRef,
}: ReferencePanelProps) {
  const source = selectedCitation ?? citations[0];
  const serverCitation = source && "documentId" in source ? source : undefined;
  const selectedKey = source ? citationKey(source) : null;
  const [load, setLoad] = useState<{ key: string; data?: CitationPreview; error?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const matchingLoad = load?.key === selectedKey ? load : null;

  useEffect(() => {
    if (!open || !serverCitation || !selectedKey) return;

    const request = new AbortController();
    void getCitationPreview(serverCitation, request.signal).then((data) => {
      if (!request.signal.aborted) setLoad({ key: selectedKey, data });
    }).catch((error: unknown) => {
      if (!request.signal.aborted) setLoad({ key: selectedKey, error: errorMessage(error) });
    });
    return () => request.abort();
  }, [open, serverCitation, selectedKey, attempt]);

  return (
    <aside id={id} ref={panelRef} className="reference-panel" hidden={!open} aria-labelledby="reference-title">
      <header className="reference-header">
        <h2 id="reference-title" ref={headingRef} tabIndex={-1}>引用资料</h2>
        <button type="button" className="reference-close" aria-label="关闭资料栏" onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </button>
      </header>
      <div className="reference-body">
        {citations.length > 1 && (
          <ul className="reference-list" aria-label="本段对话的引用">
            {citations.map((citation) => (
              <li key={citationKey(citation)}>
                <button
                  type="button"
                  className="reference-item"
                  aria-pressed={citationKey(citation) === selectedKey}
                  onClick={() => onSelect(citation)}
                >
                  <strong>{citation.title}</strong>
                  <span>{citation.section}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {source ? (
          <section className="reference-document">
            <h3>{source.title}</h3>
            <div className="reference-meta">
              <span>{source.section}</span>
              <span>{source.status === "sample" ? "演示样例" : source.status === "reviewed" ? "已审核" : source.status}</span>
              {serverCitation && <span>版本 {serverCitation.version}</span>}
              {matchingLoad?.data && <span>{matchingLoad.data.source}</span>}
            </div>
            <div className="reference-excerpt">
              {"excerpt" in source ? (
                <>
                  <h4>演示资料摘录</h4>
                  <blockquote>{source.excerpt}</blockquote>
                </>
              ) : matchingLoad?.data ? (
                <>
                  <h4>资料摘录</h4>
                  <blockquote>{matchingLoad.data.text}</blockquote>
                </>
              ) : matchingLoad?.error ? (
                <div className="answer-error" role="status">
                  <p>{matchingLoad.error}</p>
                  <button type="button" className="button-secondary" onClick={() => {
                    setLoad(null);
                    setAttempt((value) => value + 1);
                  }}>重新加载资料</button>
                </div>
              ) : <p className="view-label" role="status">正在加载资料…</p>}
            </div>
          </section>
        ) : <p>这段对话还没有引用资料。</p>}
      </div>
    </aside>
  );
}
