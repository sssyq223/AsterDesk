import { useTranslation } from "react-i18next";
import { IconPlay } from "../../../components/icons";
import { speechReplyController, useSpeechReply } from "../../../lib/speech-reply";
import { useVoiceMessageDuration } from "../../../lib/use-voice-message-duration";
import { useChatTextActions, useTranscriptMenu } from "./TranscriptMenu";
import "./speech-reply.css";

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
  const metadata = useVoiceMessageDuration(sessionId, messageId, active ? snapshot.duration : undefined);
  const phase = active ? snapshot.phase : "idle";
  const label = pending || phase === "loading" ? t("chat.speakReplyLoading")
    : phase === "playing" ? t("chat.speakReplyPause")
    : phase === "paused" ? t("chat.speakReplyResume")
    : phase === "error" ? t("chat.speakReplyFailed") : t("chat.speakReply");
  const detail = phase === "error" && snapshot.error ? `${label}: ${snapshot.error}` : label;
  const duration = active && (phase === "playing" || phase === "paused")
    ? snapshot.remaining ?? snapshot.duration ?? metadata?.duration : metadata?.duration;
  const seconds = duration !== undefined && Number.isFinite(duration) ? Math.ceil(Math.max(0, duration)) : null;
  return (
    <>
      <button type="button" className={`speech-reply-bar is-${phase}`}
        aria-label={detail} title={detail} aria-busy={pending || phase === "loading"}
        data-metadata-error={metadata?.error ? true : undefined}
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
          {[5, 9, 14, 7, 11, 16, 8, 12, 5, 10, 14, 7].map((height, index) =>
            <i key={index} style={{ height, animationDelay: `${index * 70}ms` }} />)}
        </span>
        <span className="speech-reply-duration" aria-hidden="true">{seconds === null ? "–:––" : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}</span>
      </button>
      {phase === "error" ? <div className="speech-reply-error" role="status">{detail}</div> : null}
    </>
  );
}
