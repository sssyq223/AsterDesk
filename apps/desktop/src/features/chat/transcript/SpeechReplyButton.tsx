import type { MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { TooltipButton, cx } from "../../../components/ui";
import {
  IconPlay,
  IconSquare,
  IconVoiceChat,
} from "../../../components/icons";
import {
  speechReplyController,
  useSpeechReply,
} from "../../../lib/speech-reply";
import { useAppStore } from "../../../stores/app-store";
import "./speech-reply.css";

/**
 * Play/stop control for one assistant reply. Hidden until a synthesize
 * binding exists in settings, so users without voice replies configured do
 * not see a dead button. `icon` sits in the message meta row; `chip` is the
 * assistant bubble's own action row.
 */
export function SpeechReplyButton({
  messageId,
  sessionId,
  text,
  variant = "icon",
}: {
  messageId: string;
  sessionId?: string | null;
  text: string;
  variant?: "icon" | "chip";
}) {
  const { t } = useTranslation();
  const configured = useAppStore((state) =>
    Boolean(state.settings?.speech?.synthesize),
  );
  const snapshot = useSpeechReply();
  if (!configured) return null;
  const speechText = text.trim();
  if (!speechText) return null;

  const active = snapshot.messageId === messageId;
  const phase = active ? snapshot.phase : "idle";
  const label =
    phase === "loading"
      ? t("chat.speakReplyLoading")
      : phase === "playing"
        ? t("chat.speakReplyStop")
        : phase === "error"
          ? t("chat.speakReplyFailed")
          : t("chat.speakReply");
  const detail =
    phase === "error" && active && snapshot.error
      ? `${label}: ${snapshot.error}`
      : label;
  const icon =
    phase === "loading" ? (
      <IconVoiceChat
        size={13}
        className="speech-reply-icon is-loading"
        aria-hidden
      />
    ) : phase === "playing" ? (
      <IconSquare size={12} aria-hidden />
    ) : (
      <IconPlay size={13} aria-hidden />
    );
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    void speechReplyController.toggle({ messageId, sessionId, text: speechText });
  };

  if (variant === "chip") {
    return (
      <div className="assistant-speech-reply-row">
        <button
          type="button"
          className={cx(
            "assistant-quick-reply-chip",
            "assistant-speech-reply-chip",
            phase === "playing" && "is-playing",
            phase === "error" && "is-error",
          )}
          aria-label={detail}
          aria-busy={phase === "loading"}
          title={detail}
          onClick={handleClick}
        >
          {icon}
          <span>{label}</span>
        </button>
      </div>
    );
  }
  return (
    <TooltipButton
      type="button"
      className={cx(
        "copy-btn icon",
        "speech-reply-btn",
        phase === "playing" && "is-playing",
        phase === "error" && "is-error",
      )}
      tooltip={detail}
      ariaLabel={detail}
      aria-busy={phase === "loading"}
      onClick={handleClick}
    >
      {icon}
    </TooltipButton>
  );
}
