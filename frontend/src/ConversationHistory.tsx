import { Clock3 } from "lucide-react";

type HistoryEntry = { id: string; title: string };

type ConversationHistoryProps = {
  conversations: HistoryEntry[];
  legacyHistory: HistoryEntry[];
  activeId: string;
  activeKind: "server" | "legacy" | "practice";
  onOpen: (id: string, kind: "server" | "legacy") => void;
};

export function ConversationHistory({ conversations, legacyHistory, activeId, activeKind, onOpen }: ConversationHistoryProps) {
  function renderHistory(entries: HistoryEntry[], kind: "server" | "legacy") {
    return (
      <ul className="history-list">
        {entries.map(({ id, title }) => (
          <li key={id}>
            <button
              type="button"
              className="history-entry"
              aria-current={id === activeId && kind === activeKind ? "true" : undefined}
              onClick={() => onOpen(id, kind)}
            >
              <span>{title}</span>
            </button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section className="conversation-history" aria-labelledby="history-title">
      <h2 className="history-heading" id="history-title">
        <Clock3 size={18} aria-hidden="true" />
        <span>历史记录</span>
      </h2>
      <div className="history-groups">
        {conversations.length > 0 ? renderHistory(conversations, "server")
          : <p className="history-empty">暂无服务端对话。</p>}
        {legacyHistory.length > 0 && (
          <section className="history-legacy" aria-labelledby="legacy-history-title">
            <h3 id="legacy-history-title">旧版浏览器记录</h3>
            {renderHistory(legacyHistory, "legacy")}
          </section>
        )}
      </div>
    </section>
  );
}
