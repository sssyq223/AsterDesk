import { useEffect, useState } from "react";
import type { VoiceMessageResult } from "@asterdesk/shared";
import { SpeechReplyButton } from "./SpeechReplyButton";
import { speechReplyController } from "../../../lib/speech-reply";

export function VoiceMessageBubble({ sessionId, messageId, voice }: {
  sessionId?: string | null; messageId: string; voice: VoiceMessageResult;
}) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => () => {
    if (speechReplyController.getSnapshot().messageId === messageId) speechReplyController.stop();
  }, [sessionId, messageId]);
  return <div className="assistant-chat-bubble speech-reply-content" data-message-id={messageId}>
    <SpeechReplyButton messageId={messageId} sessionId={sessionId} text={voice.text} pending={!sessionId}
      expanded={expanded} onToggleText={() => setExpanded(value => !value)} />
    {expanded && <div className="speech-reply-transcript">{voice.text}</div>}
  </div>;
}
