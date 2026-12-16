import { CornerUpLeft, X } from "lucide-react";
import {
  clearAssistantReplyQuote,
  useAssistantReplyQuote,
} from "../../../lib/assistant-reply-quote";
import "./assistant-reply-quote.css";

export function AssistantReplyQuoteBanner({ sessionId }: { sessionId?: string | null }) {
  const quote = useAssistantReplyQuote(sessionId);
  if (!quote) return null;

  return (
    <div className="assistant-reply-quote-banner" role="region" aria-label="引用消息">
      <span className="assistant-reply-quote-bar" aria-hidden="true" />
      <CornerUpLeft size={13} className="assistant-reply-quote-icon" aria-hidden="true" />
      <div className="assistant-reply-quote-body">
        <span className="assistant-reply-quote-speaker">
          回复 {quote.role === "user" ? "我" : "个人助手"}
        </span>
        <span className="assistant-reply-quote-text" title={quote.excerpt}>
          {quote.excerpt}
        </span>
      </div>
      <button
        type="button"
        className="assistant-reply-quote-clear"
        aria-label="取消引用"
        title="取消引用 (Esc)"
        onClick={() => clearAssistantReplyQuote(sessionId)}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
