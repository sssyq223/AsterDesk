import { memo, useContext } from "react";
import type { UiMessage } from "@asterdesk/shared";
import { Markdown } from "../../../components/Markdown";
import { StreamingRevealContext, useStreamingText } from "../../../lib/streaming-text";

export const StreamingAssistantMessage = memo(function StreamingAssistantMessage({
  message,
  isActive,
  sourceStart,
}: {
  message: UiMessage;
  isActive: boolean;
  sourceStart?: number;
}) {
  const animate = useContext(StreamingRevealContext) === message.id;
  const displayed = useStreamingText(
    message.content || "",
    isActive && message.status === "streaming",
    animate,
  );
  const revealing =
    animate && ((isActive && message.status === "streaming") ||
    displayed !== (message.content || ""));
  return (
    <div className="message-line assistant-turn-line" key={message.id}>
      <div
        className={`message-bubble assistant-turn-fragment${
          animate && isActive && message.status === "streaming" ? " streaming" : ""
        }`}
        data-message-id={message.id}
        data-message-part-start={sourceStart}
        data-message-part-end={sourceStart === undefined ? undefined : sourceStart + message.content.length}
      >
          {displayed ? (
            <div className={`prose-chat${revealing ? " prose-chat-streaming" : ""}`}>
              <Markdown source={displayed} animateStreaming={revealing} />
            </div>
          ) : null}
      </div>
    </div>
  );
});
