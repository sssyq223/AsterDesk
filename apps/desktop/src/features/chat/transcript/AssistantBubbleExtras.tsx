import { useMemo, useState, type ReactNode } from "react";
import {
  ASSISTANT_REACTION_EMOJIS,
  extractAssistantQuickReplies,
  useAssistantReaction,
} from "../../../lib/assistant-reactions";
import { useAppStore } from "../../../stores/app-store";
import "./assistant-bubble-extras.css";

export function AssistantReactionWrap({
  messageId,
  disabled = false,
  children,
}: {
  messageId: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const [selected, toggle] = useAssistantReaction(messageId);
  return (
    <div className="assistant-bubble-reaction-wrap" data-has-reaction={selected ? "true" : undefined}>
      <div className="assistant-bubble-reaction-row">
        {children}
        {!disabled ? (
          <div className="assistant-reaction-picker" role="group" aria-label="快捷回应">
            {ASSISTANT_REACTION_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                className="assistant-reaction-btn"
                data-selected={selected === emoji ? "true" : undefined}
                aria-pressed={selected === emoji}
                aria-label={`回应 ${emoji}`}
                onClick={(event) => {
                  event.stopPropagation();
                  toggle(emoji);
                }}
              >
                {emoji}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {selected ? (
        <button
          type="button"
          className="assistant-reaction-badge"
          aria-label={`已回应 ${selected}，点击取消`}
          title="点击取消回应"
          onClick={(event) => {
            event.stopPropagation();
            toggle(selected);
          }}
        >
          {selected}
        </button>
      ) : null}
    </div>
  );
}

export function AssistantQuickReplyBar({
  messageId,
  content,
}: {
  messageId: string;
  content: string;
}) {
  const [sentForId, setSentForId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const suggestions = useMemo(() => extractAssistantQuickReplies(content), [content]);

  if (!suggestions.length || sentForId === messageId) return null;

  const handleSelect = async (label: string) => {
    if (sending) return;
    setSending(true);
    try {
      const accepted = await useAppStore.getState().sendPrompt(label);
      if (accepted) setSentForId(messageId);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="assistant-quick-replies" role="group" aria-label="快捷回复">
      {suggestions.map((label) => (
        <button
          key={label}
          type="button"
          className="assistant-quick-reply-chip"
          disabled={sending}
          onClick={() => void handleSelect(label)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
