import { useTranslation } from "react-i18next";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Volume2, Square } from "lucide-react";
import { api } from "../../../lib/api";
import {
  extractTurnMemoryTags,
  type AssistantMemoryTag,
} from "../../../lib/assistant-memory-tags";
import { openMemoryViewer } from "../../../lib/memory-notification";
import {
  ASSISTANT_REACTION_EMOJIS,
  extractAssistantQuickReplies,
  useAssistantReaction,
} from "../../../lib/assistant-reactions";
import {
  parseDeliveredReminderMessage,
  SNOOZE_PRESETS,
  snoozeAssistantReminder,
  useReminderCheckIn,
} from "../../../lib/assistant-reminder-actions";
import { ReminderFollowUpActions } from "../../../components/ReminderFollowUpActions";
import type { AssistantTurnPart } from "../../../lib/assistant-turns";
import { useAppStore } from "../../../stores/app-store";
import "./assistant-bubble-extras.css";

export function AssistantReactionWrap({
  messageId,
  sessionId,
  content,
  disabled = false,
  children,
}: {
  messageId: string;
  sessionId?: string;
  content?: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const [selected, toggle] = useAssistantReaction(messageId);
  const [copied, setCopied] = useState(false);
  const [speaking, setSpeaking] = useState<"idle" | "loading" | "playing">("idle");
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      audioRef.current?.pause();
      audioRef.current = null;
    };
  }, []);
  const trimmed = (content ?? "").trim();
  const handleCopy = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!trimmed) return;
    void navigator.clipboard?.writeText(trimmed).then(() => {
      if (!activeRef.current) return;
      setCopied(true);
      window.setTimeout(() => { if (activeRef.current) setCopied(false); }, 1500);
    }).catch(() => {});
  };
  const handleSpeak = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!trimmed) return;
    if (speaking === "playing") {
      audioRef.current?.pause();
      audioRef.current = null;
      setSpeaking("idle");
      return;
    }
    if (speaking === "loading") return;
    setSpeaking("loading");
    try {
      const result = await api.speechSynthesize({ sessionId: sessionId ?? null, text: trimmed.slice(0, 2000) });
      if (!activeRef.current) return;
      if (!result.dataUrl) throw new Error("Audio playback unavailable");
      const player = new Audio(result.dataUrl);
      audioRef.current = player;
      player.onended = () => { if (activeRef.current) setSpeaking("idle"); };
      player.onerror = () => { if (activeRef.current) setSpeaking("idle"); };
      await player.play();
      if (activeRef.current) setSpeaking("playing");
      else player.pause();
    } catch (cause) {
      if (activeRef.current) {
        setSpeaking("idle");
        useAppStore.getState().showToast(cause instanceof Error ? cause.message : String(cause), { variant: "warning" });
      }
    }
  };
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
            {trimmed ? (
              <>
                <button
                  type="button"
                  className="assistant-reaction-btn"
                  aria-label={copied ? "已复制" : "复制消息"}
                  title={copied ? "已复制" : "复制消息"}
                  onClick={handleCopy}
                >
                  {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  className="assistant-reaction-btn"
                  aria-label={speaking === "playing" ? "停止朗读" : "朗读消息"}
                  title={speaking === "playing" ? "停止朗读" : "朗读消息"}
                  disabled={speaking === "loading"}
                  onClick={(event) => void handleSpeak(event)}
                >
                  {speaking === "playing" ? <Square size={12} aria-hidden="true" /> : <Volume2 size={13} aria-hidden="true" />}
                </button>
              </>
            ) : null}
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

export function AssistantReminderBubbleActions({
  messageId,
  content,
}: {
  messageId: string;
  content: string;
}) {
  const parsed = useMemo(() => parseDeliveredReminderMessage(content), [content]);
  const { t: checkInText } = useTranslation();
  const feedback = useReminderCheckIn(messageId, parsed?.text ?? "", content);
  const { checked, count, toggle, checkInDisabled, checkInFailed, retryRead } = feedback;
  const [busy, setBusy] = useState(false);
  const [statusNote, setStatusNote] = useState("");
  const [errorNote, setErrorNote] = useState("");

  if (!parsed) return null;

  const handleSnooze = async (delayMs: number) => {
    if (busy) return;
    setBusy(true);
    setErrorNote("");
    try {
      const { timeLabel } = await snoozeAssistantReminder(parsed.text, delayMs);
      setStatusNote(`已延后至 ${timeLabel}`);
    } catch (cause) {
      setErrorNote(cause instanceof Error ? cause.message : "延后失败");
    } finally {
      setBusy(false);
    }
  };

  const checkInLabel = checked
    ? (parsed.isRecurring || count > 1) && count > 0
      ? `✓ 已打卡 · 累计 ${count} 次`
      : "✓ 已打卡"
    : "已完成打卡";

  return (
    <div className="assistant-reminder-bubble-actions" role="group" aria-label="提醒快捷操作">
      {feedback.allowOrdinarySnooze && SNOOZE_PRESETS.map((preset) => (
        <button
          key={preset.delayMs}
          type="button"
          className="assistant-quick-reply-chip"
          disabled={busy}
          onClick={() => void handleSnooze(preset.delayMs)}
        >
          {preset.label}
        </button>
      ))}
      <button
        type="button"
        className={`assistant-quick-reply-chip${checked ? " is-checked" : ""}`}
        aria-pressed={checked}
        disabled={checkInDisabled}
        onClick={toggle}
      >
        {retryRead ? checkInText("reminderFeedback.retry") : checkInLabel}
      </button>
      <ReminderFollowUpActions key={feedback.entry?.messageId} feedback={feedback}
        disabled={busy} className="assistant-quick-reply-chip" />
      {checkInFailed && !retryRead && <span role="alert">{checkInText("reminderFeedback.failed")}</span>}
      {statusNote ? <span className="assistant-reminder-bubble-note">{statusNote}</span> : null}
      {errorNote ? <span className="assistant-reminder-bubble-error" role="alert">{errorNote}</span> : null}
    </div>
  );
}

function MemoryTagRow({
  sessionId,
  tag,
}: {
  sessionId: string;
  tag: AssistantMemoryTag;
}) {
  const [undone, setUndone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const prefix = undone
    ? "已撤销记忆"
    : tag.operation === "pending"
      ? "待确认记忆"
      : tag.operation === "updated"
        ? "已更新记忆"
        : "已记住";

  const handleView = () => {
    openMemoryViewer(sessionId, {
      candidateId: tag.candidateId,
      initialQuery: tag.candidateId ? undefined : tag.title.replace(/…$/, ""),
    });
  };

  const handleToggleUndo = async () => {
    if (!tag.id || busy) return;
    setBusy(true);
    setError("");
    try {
      if (undone) {
        await api.restoreMemory(sessionId, tag.scope, tag.id, tag.date);
        setUndone(false);
      } else {
        await api.forgetMemory(sessionId, tag.scope, tag.id, tag.date);
        setUndone(true);
      }
    } catch {
      setError(undone ? "恢复失败" : "撤销失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="assistant-memory-tag" data-undone={undone ? "true" : undefined}>
      <span className="assistant-memory-tag-text">
        {prefix}：{tag.title}
      </span>
      <span className="assistant-memory-tag-sep" aria-hidden="true">·</span>
      <button type="button" className="assistant-memory-tag-link" onClick={handleView}>
        查看
      </button>
      {tag.id && tag.operation !== "pending" ? (
        <>
          <span className="assistant-memory-tag-sep" aria-hidden="true">/</span>
          <button
            type="button"
            className="assistant-memory-tag-link"
            disabled={busy}
            onClick={() => void handleToggleUndo()}
          >
            {undone ? "恢复" : "撤销"}
          </button>
        </>
      ) : null}
      {error ? <span className="assistant-memory-tag-error">{error}</span> : null}
    </div>
  );
}

export function AssistantMemorySavedTags({
  sessionId,
  parts,
}: {
  sessionId?: string | null;
  parts: readonly AssistantTurnPart[];
}) {
  const tags = useMemo(() => extractTurnMemoryTags(parts), [parts]);
  if (!sessionId || !tags.length) return null;
  return (
    <div className="assistant-memory-tags" role="status" aria-label="本轮记忆写入">
      {tags.map((tag) => (
        <MemoryTagRow key={tag.key} sessionId={sessionId} tag={tag} />
      ))}
    </div>
  );
}
