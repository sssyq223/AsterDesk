import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconPlay } from "../../../components/icons";
import { speechReplyController, useSpeechReply } from "../../../lib/speech-reply";
import { useAppStore } from "../../../stores/app-store";
import { useChatTextActions, useTranscriptMenu } from "./TranscriptMenu";
import "./speech-reply.css";

/** Voice presentation owns only its transcript disclosure, never message data. */
export function SpeechReplyContent({
  messageId, sessionId, text, enabled, pending, children,
}: {
  messageId: string;
  sessionId?: string | null;
  text: string;
  enabled: boolean;
  pending: boolean;
  children: ReactNode;
}) {
  const binding = useAppStore((state) => state.settings?.speech?.synthesize);
  const voice = enabled && Boolean(binding) && Boolean(text.trim());
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setExpanded(false);
    return () => {
      if (speechReplyController.getSnapshot().messageId === messageId) {
        speechReplyController.stop();
      }
    };
  }, [messageId, sessionId, binding, voice, text, pending]);
  if (!voice) return children;
  return (
    <div className="speech-reply-content">
      <SpeechReplyButton messageId={messageId} sessionId={sessionId} text={text}
        pending={pending} expanded={expanded} onToggleText={() => setExpanded((value) => !value)} />
      {expanded ? <div className="speech-reply-transcript">{children}</div> : null}
    </div>
  );
}

export function SpeechReplyButton({
  messageId, sessionId, text, pending, expanded, onToggleText,
}: {
  messageId: string;
  sessionId?: string | null;
  text: string;
  pending: boolean;
  expanded: boolean;
  onToggleText: () => void;
}) {
  const { t } = useTranslation();
  const openMenu = useTranscriptMenu();
  const { copyText } = useChatTextActions();
  const snapshot = useSpeechReply();
  const active = snapshot.messageId === messageId;
  const phase = active ? snapshot.phase : "idle";
  const label = pending || phase === "loading" ? t("chat.speakReplyLoading")
    : phase === "playing" ? t("chat.speakReplyPause")
    : phase === "paused" ? t("chat.speakReplyResume")
    : phase === "error" ? t("chat.speakReplyFailed") : t("chat.speakReply");
  const detail = phase === "error" && snapshot.error ? `${label}: ${snapshot.error}` : label;
  const duration = active ? snapshot.duration : undefined;
  const seconds = duration && Number.isFinite(duration) ? Math.ceil(duration) : null;
  return (
    <>
      <button type="button" className={`speech-reply-bar is-${phase}`}
        aria-label={detail} title={detail} aria-busy={pending || phase === "loading"}
        disabled={pending}
        onClick={(event) => {
          event.stopPropagation();
          void speechReplyController.toggle({ messageId, sessionId, text });
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          openMenu(event, { label: t("chat.assistantMessage"), items: [
            { id: "speech-text", label: t(expanded ? "chat.speakReplyHideText" : "chat.speakReplyShowText"), onSelect: onToggleText },
            { id: "copy", label: t("chat.copy"), onSelect: () => { void copyText(text); } },
          ] });
        }}>
        <span className="speech-reply-control" aria-hidden="true">
          {phase === "playing" ? <svg width="14" height="14" viewBox="0 0 14 14"><path d="M3 2h3v10H3zm5 0h3v10H8z" fill="currentColor" /></svg> : <IconPlay size={14} />}
        </span>
        <span className="speech-reply-wave" aria-hidden="true">
          {[7, 12, 18, 10, 15, 21, 12, 17, 8, 14, 19, 10].map((height, index) =>
            <i key={index} style={{ height, animationDelay: `${index * 70}ms` }} />)}
        </span>
        <span className="speech-reply-duration" aria-hidden="true">{seconds === null ? "–:––" : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}</span>
      </button>
      {phase === "error" ? <div className="speech-reply-error" role="status">{detail}</div> : null}
    </>
  );
}
