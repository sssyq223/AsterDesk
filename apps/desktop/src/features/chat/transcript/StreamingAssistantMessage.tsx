import { memo, useContext } from "react";
import { SpeechReplyContent } from "./SpeechReplyButton";
import type { UiMessage } from "@asterdesk/shared";
import { Markdown } from "../../../components/Markdown";
import { StreamingRevealContext, useStreamingText } from "../../../lib/streaming-text";

export const StreamingAssistantMessage = memo(function StreamingAssistantMessage({
  message,
  isActive,
  sessionId,
  speechId,
  voiceReply = false,
}: {
  message: UiMessage;
  isActive: boolean;
  sessionId?: string | null;
  speechId?: string;
  voiceReply?: boolean;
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
      >
        <SpeechReplyContent
          messageId={speechId ?? message.id}
          sessionId={sessionId}
          text={message.content || ""}
          enabled={voiceReply && !message.error}
          pending={isActive || message.status === "streaming"}
        >
          {displayed ? (
            <div className={`prose-chat${revealing ? " prose-chat-streaming" : ""}`}>
              <Markdown source={displayed} animateStreaming={revealing} />
            </div>
          ) : null}
        </SpeechReplyContent>
      </div>
    </div>
  );
});
