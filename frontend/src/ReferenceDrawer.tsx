import { Download, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { usePersonalTask } from "./usePersonalResource";
import {
  citationKey,
  downloadKnowledgeFile,
  errorMessage,
  formatFileSize,
  getCitationPreview,
  knowledgeTopicLabels,
} from "./workbenchApi";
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

function PassageText({ text, highlights, highlightFallback = true }: {
  text: string; highlights?: string[]; highlightFallback?: boolean;
}) {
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
      {ranges.length === 0 ? (
        highlightFallback ? <mark className={highlightClass}>{text}</mark> : text
      ) : ranges.map(({ start, end }, index) => (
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

function displayCitationTitle(citation: CitationReference): string {
  return "canonicalTitle" in citation && citation.canonicalTitle ? citation.canonicalTitle : citation.title;
}

function displayCitationSection(citation: CitationReference): string {
  if ("canonicalSection" in citation && citation.canonicalSection) return citation.canonicalSection;
  return "category" in citation && citation.category === "leader_script"
    ? `Leader 经验话术 · ${citation.section}` : citation.section;
}

function ReferenceDocument({ source }: { source: CitationReference }) {
  const serverCitation = "documentId" in source ? source : undefined;
  const documentId = serverCitation?.documentId;
  const version = serverCitation?.version;
  const passageId = serverCitation?.passageId;
  const [load, setLoad] = useState<{ data?: CitationPreview; error?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const download = usePersonalTask();
  const matchedSectionRef = useRef<HTMLElement>(null);
  const metadata = load?.data;
  const canonical = metadata?.canonical;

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

  useLayoutEffect(() => {
    const target = matchedSectionRef.current;
    const scroller = target?.closest(".reference-body");
    if (!target || !scroller) return;
    const frame = scroller.getBoundingClientRect();
    const targetTop = target.getBoundingClientRect().top;
    if (targetTop < frame.top || targetTop + 40 > frame.bottom) {
      scroller.scrollTop += targetTop - frame.top - 16;
    }
  }, [canonical?.id, canonical?.matchedSection]);

  if (canonical && metadata) {
    const original = canonical.attachedFile;
    const matchedQuotes = [
      ...(serverCitation?.highlights ?? []),
      ...(metadata.text.trim().length >= 8 && metadata.text.trim().length <= 400 ? [metadata.text.trim()] : []),
    ];
    const hasExactHighlight = canonical.sections.some(({ text }) => matchingRanges(text, matchedQuotes).length > 0);
    return (
      <section className="reference-document">
        <h3>{canonical.title}</h3>
        <div className="reference-meta">
          {canonical.matchedSection && <span>{canonical.matchedSection}</span>}
          <div className="flex flex-wrap gap-1.5" aria-label="权威资料元信息">
            <span className="rounded bg-[var(--accent-wash)] px-1.5 py-0.5 text-xs text-[var(--accent-strong)]">
              {knowledgeTopicLabels[canonical.topic]}
            </span>
            <span className="rounded bg-[var(--sidebar)] px-1.5 py-0.5 text-xs">版本 {canonical.version}</span>
            <span className="rounded bg-[var(--sidebar)] px-1.5 py-0.5 text-xs">
              {canonical.status === "sample" ? "待核样例" : "已审核"}
            </span>
            <span className="rounded bg-[var(--sidebar)] px-1.5 py-0.5 text-xs">团队权威资料</span>
          </div>
          {canonical.summary && <p className="m-0 text-xs text-[var(--subtle)]">{canonical.summary}</p>}
          <div className="mt-1 flex flex-wrap gap-1.5">
            <button
              type="button"
              className="button-secondary personal-action"
              disabled={download.pending}
              onClick={() => void download.run(() => downloadKnowledgeFile(canonical.id, {
                format: original ? undefined : "markdown",
                fallbackName: original?.fileName ?? `${canonical.title}.md`,
              }))}
            >
              <Download size={14} aria-hidden="true" />
              {original ? `下载原件（${original.fileName} · ${formatFileSize(original.size)}）` : "下载完整手册 (.md)"}
            </button>
            {original && (
              <button
                type="button"
                className="button-secondary personal-action"
                disabled={download.pending}
                onClick={() => void download.run(() => downloadKnowledgeFile(canonical.id, {
                  format: "markdown",
                  fallbackName: `${canonical.title}.md`,
                }))}
              >
                下载 Markdown
              </button>
            )}
          </div>
          {download.error && <p className="m-0 text-xs text-[var(--warning)]" role="alert">{download.error}</p>}
        </div>

        <div className="reference-excerpt grid gap-3">
          {canonical.sections.map((section, index) => {
            const selected = section.heading === canonical.matchedSection;
            return (
              <section
                key={`${section.heading}-${index}`}
                ref={selected ? matchedSectionRef : undefined}
                className={selected
                  ? "rounded-lg border border-solid border-[var(--line)] bg-[var(--accent-wash)] p-2.5"
                  : "border-0 border-t border-solid border-[var(--line)] pt-2.5 first:border-t-0 first:pt-0"}
              >
                <h4 className="m-0 mb-1.5 text-sm font-semibold">{section.heading}</h4>
                <PassageText
                  text={section.text}
                  highlights={selected || hasExactHighlight ? matchedQuotes : undefined}
                  highlightFallback={false}
                />
              </section>
            );
          })}
          {!hasExactHighlight && (
            <details className="rounded-lg border border-solid border-[var(--line)] bg-[var(--wash)] p-2 text-xs">
              <summary className="cursor-pointer text-[var(--subtle)]">查看本次检索核验摘录</summary>
              <div className="mt-2">
                <PassageText text={metadata.text} highlights={serverCitation?.highlights} highlightFallback={false} />
              </div>
            </details>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="reference-document">
      <h3>{displayCitationTitle(source)}</h3>
      <div className="reference-meta">
        <span>{displayCitationSection(source)}</span>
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
        {serverCitation?.downloadable && (
          <div className="mt-1 flex flex-wrap gap-1.5">
            <button
              type="button"
              className="button-secondary personal-action"
              disabled={download.pending}
              onClick={() => void download.run(() => downloadKnowledgeFile(serverCitation.documentId, {
                fallbackName: serverCitation.fileName ?? `${serverCitation.title}.md`,
              }))}
            >
              <Download size={14} aria-hidden="true" />
              {serverCitation.fileName ? `下载 ${serverCitation.fileName}` : "下载资料"}
            </button>
          </div>
        )}
        {download.error && <p className="m-0 text-xs text-[var(--warning)]" role="alert">{download.error}</p>}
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
                  <strong>{displayCitationTitle(citation)}</strong>
                  <span>{displayCitationSection(citation)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
