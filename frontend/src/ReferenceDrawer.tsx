import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { citationKey, errorMessage, getCitationPreview } from "./workbenchApi";
import type { CitationPreview, CitationReference } from "./workbenchApi";

interface ReferenceDrawerProps {
  id: string;
  panelRef: RefObject<HTMLElement | null>;
  open: boolean;
  citations: CitationReference[];
  selectedCitation: CitationReference | null;
  requestKey: number;
  onSelect: (citation: CitationReference) => void;
  onClose: () => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}

function matchingRanges(text: string, highlights: string[] = []) {
  const ranges: { start: number; end: number }[] = [];
  for (const quote of highlights) {
    if (typeof quote !== "string" || !quote.trim()) continue;
    let start = text.indexOf(quote);
    while (start !== -1) {
      const end = start + quote.length;
      ranges.push({ start, end });
      start = text.indexOf(quote, end);
    }
  }
  ranges.sort((left, right) => left.start - right.start);
  const merged: typeof ranges = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }
  return merged;
}

const highlightClass = "rounded-sm bg-[var(--accent-selected)] px-0.5 text-[var(--ink)] box-decoration-clone";

function PassageText({ text, highlights }: { text: string; highlights?: string[] }) {
  const firstMark = useRef<HTMLElement>(null);
  const ranges = matchingRanges(text, highlights);

  useLayoutEffect(() => {
    const mark = firstMark.current;
    const scroller = mark?.closest(".reference-body");
    if (!mark || !scroller) return;
    const frame = scroller.getBoundingClientRect();
    const targetTop = mark.getBoundingClientRect().top;
    if (targetTop + 32 > frame.bottom) scroller.scrollTop += targetTop - frame.top - 16;
  }, [text, highlights]);

  return (
    <blockquote className="whitespace-pre-wrap">
      {ranges.length === 0 ? <mark className={highlightClass}>{text}</mark> : ranges.map(({ start, end }, index) => (
        <span key={start}>
          {text.slice(ranges[index - 1]?.end ?? 0, start)}<mark ref={index === 0 ? firstMark : undefined} className={highlightClass}>{text.slice(start, end)}</mark>
          {index === ranges.length - 1 && text.slice(end)}
        </span>
      ))}
    </blockquote>
  );
}

function scopeLabels(scope?: CitationPreview["scope"]) {
  const labels: string[] = [];
  if (scope?.campus?.kind === "all") labels.push("所有校区");
  if (scope?.campus?.kind === "specific") labels.push(...scope.campus.names);
  if (scope?.format === "online") labels.push("线上试听");
  if (scope?.format === "offline") labels.push("线下试听");
  if (scope?.format === "any") labels.push("不限试听形式");
  return labels.length > 0 ? labels : ["范围未标注"];
}

function ReferenceDocument({ source }: { source: CitationReference }) {
  const serverCitation = "documentId" in source ? source : undefined;
  const documentId = serverCitation?.documentId;
  const version = serverCitation?.version;
  const passageId = serverCitation?.passageId;
  const [load, setLoad] = useState<{ data?: CitationPreview; error?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const metadata = load?.data;

  useEffect(() => {
    if (documentId === undefined || version === undefined || passageId === undefined) return;

    const request = new AbortController();
    void getCitationPreview({ documentId, version, passageId }, request.signal).then((data) => {
      if (!request.signal.aborted) setLoad({ data });
    }).catch((error: unknown) => {
      if (!request.signal.aborted) setLoad({ error: errorMessage(error) });
    });
    return () => request.abort();
  }, [documentId, version, passageId, attempt]);

  return (
    <section className="reference-document">
      <h3>{source.title}</h3>
      <div className="reference-meta">
        <span>{source.section}</span>
        <div className="flex flex-wrap gap-1.5" aria-label="引用版本与适用范围">
          {serverCitation && <span className="rounded bg-[var(--accent-wash)] px-1.5 py-0.5 text-xs text-[var(--accent-strong)]">版本 {serverCitation.version}</span>}
          {(metadata?.isCurrent === true || metadata?.isCurrent === false) && <span className="rounded bg-[var(--sidebar)] px-1.5 py-0.5 text-xs">{metadata.isCurrent ? "当前版本" : "历史版本"}</span>}
          <span className="rounded bg-[var(--sidebar)] px-1.5 py-0.5 text-xs">
            {(metadata?.category ?? serverCitation?.category) === "leader_script" ? "Leader 经验话术"
              : source.status === "sample" ? "演示样例" : source.status === "reviewed" ? "已审核" : source.status}
          </span>
          {(metadata?.visibility ?? serverCitation?.visibility) === "personal" && <span className="rounded bg-[var(--sidebar)] px-1.5 py-0.5 text-xs">个人资料</span>}
          {(metadata?.visibility ?? serverCitation?.visibility) === "team" && <span className="rounded bg-[var(--sidebar)] px-1.5 py-0.5 text-xs">团队资料</span>}
          {metadata && scopeLabels(metadata.scope).map((label) => <span key={label} className="rounded bg-[var(--sidebar)] px-1.5 py-0.5 text-xs">{label}</span>)}
        </div>
        {metadata && <span>{metadata.source}</span>}
      </div>
      <div className="reference-excerpt">
        {"excerpt" in source ? (
          <>
            <h4>演示资料摘录</h4>
            <PassageText text={source.excerpt} />
          </>
        ) : load?.data ? (
          <>
            <h4>引用段落</h4>
            <PassageText text={load.data.text} highlights={serverCitation?.highlights} />
          </>
        ) : load?.error ? (
          <div className="answer-error" role="status">
            <p>{load.error}</p>
            <button type="button" className="button-secondary" onClick={() => {
              setLoad(null);
              setAttempt((value) => value + 1);
            }}>重新加载资料</button>
          </div>
        ) : <p className="view-label" role="status">正在加载资料…</p>}
      </div>
    </section>
  );
}

export function ReferenceDrawer({
  id,
  panelRef,
  open,
  citations,
  selectedCitation,
  requestKey,
  onSelect,
  onClose,
  headingRef,
}: ReferenceDrawerProps) {
  const source = selectedCitation ?? citations[0];
  const selectedKey = source ? citationKey(source) : null;
  const body = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => { if (body.current) body.current.scrollTop = 0; }, [selectedKey, requestKey, open]);

  return (
    <aside id={id} ref={panelRef} className="reference-panel motion-safe:animate-[reference-reveal_160ms_ease-out]" hidden={!open} aria-labelledby="reference-title">
      <header className="reference-header">
        <h2 id="reference-title" ref={headingRef} tabIndex={-1}>引用资料</h2>
        <button type="button" className="reference-close" aria-label="关闭资料栏" onClick={() => onClose()}>
          <X size={20} aria-hidden="true" />
        </button>
      </header>
      <div className="reference-body" ref={body}>
        {open && (source
          ? <ReferenceDocument key={`${selectedKey}-${requestKey}`} source={source} />
          : <p>这段对话还没有引用资料。</p>)}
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
                  <span>{"category" in citation && citation.category === "leader_script" ? `Leader 经验话术 · ${citation.section}` : citation.section}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
