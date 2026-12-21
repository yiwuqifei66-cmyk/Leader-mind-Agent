import { Clock3, MoreHorizontal, Search, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

type HistoryEntry = { id: string; title: string; temporary?: boolean; localOnly?: boolean };

type ConversationHistoryProps = {
  conversations: HistoryEntry[];
  legacyHistory: HistoryEntry[];
  activeId: string;
  activeKind: "server" | "legacy" | "practice";
  onOpen: (id: string, kind: "server" | "legacy") => void;
  onDelete: (entry: { id: string; title: string }) => void;
};

export function ConversationHistory({ conversations, legacyHistory, activeId, activeKind, onOpen, onDelete }: ConversationHistoryProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const openRow = useRef<HTMLLIElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const deleteAction = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const keyword = query.trim().toLowerCase();
  const visibleConversations = keyword
    ? conversations.filter((item) => item.title.toLowerCase().includes(keyword))
    : conversations;
  const visibleLegacy = keyword
    ? legacyHistory.filter((item) => item.title.toLowerCase().includes(keyword))
    : legacyHistory;

  useEffect(() => {
    if (!openId) return;
    deleteAction.current?.focus();
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !openRow.current?.contains(event.target)) setOpenId(null);
    }
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, [openId]);

  function dismissAndRestoreFocus() {
    trigger.current?.focus({ preventScroll: true });
    setOpenId(null);
  }

  function renderHistory(entries: HistoryEntry[], kind: "server" | "legacy") {
    return (
      <ul className="history-list">
        {entries.map(({ id, title, temporary, localOnly }) => {
          const canDelete = kind === "server" && !localOnly;
          const expanded = canDelete && openId === id;
          return (
            <li key={id} ref={expanded ? openRow : undefined}
              onBlur={expanded ? (event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setOpenId(null);
              } : undefined}
              onKeyDown={expanded ? (event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                dismissAndRestoreFocus();
              } : undefined}>
              <div className={canDelete ? "history-row history-row-with-actions" : "history-row"}>
                <button
                  type="button"
                  className="history-entry"
                  aria-current={id === activeId && kind === activeKind ? "true" : undefined}
                  onClick={() => { setOpenId(null); onOpen(id, kind); }}
                >
                  <span>{temporary ? `临时 · ${title}` : title}</span>
                </button>
                {canDelete && <button type="button" className="history-more" ref={expanded ? trigger : undefined}
                  aria-label={`更多操作：${title}`} aria-expanded={expanded} aria-controls={expanded ? menuId : undefined}
                  onClick={() => setOpenId(expanded ? null : id)}>
                  <MoreHorizontal size={18} aria-hidden="true" />
                </button>}
              </div>
              {expanded && <div className="history-menu" id={menuId}>
                <button type="button" ref={deleteAction} onClick={() => {
                  dismissAndRestoreFocus();
                  onDelete({ id, title });
                }}>
                  <Trash2 size={16} aria-hidden="true" /> 删除对话
                </button>
              </div>}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section className="conversation-history" aria-labelledby="history-title">
      <label className="history-search">
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索历史对话"
          aria-label="搜索历史对话"
        />
      </label>
      <h2 className="history-heading" id="history-title">
        <Clock3 size={14} aria-hidden="true" />
        <span>历史记录</span>
      </h2>
      <div className="history-groups">
        {visibleConversations.length > 0 ? renderHistory(visibleConversations, "server")
          : <p className="history-empty">{keyword ? "没有匹配的对话" : "暂无历史对话"}</p>}
        {visibleLegacy.length > 0 && (
          <section className="history-legacy" aria-labelledby="legacy-history-title">
            <h3 id="legacy-history-title">旧版浏览器记录</h3>
            {renderHistory(visibleLegacy, "legacy")}
          </section>
        )}
      </div>
    </section>
  );
}
