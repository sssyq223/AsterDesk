import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  IconActivity, IconCheck, IconClose, IconLightbulb, IconSearch, IconWrench,
} from "../../../components/icons";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { formatElapsedDuration } from "../../../lib/elapsed-duration";
import type { AssistantActivityItem, AssistantTurnEntry, TranscriptEntry } from "../../../lib/assistant-turns";
import { aggregateThinkingItems, runActivityLabel } from "./ActivityGroup";
import { assistantProgress, toolIdentifier, toolOutcome, type AssistantRun } from "./assistant-execution";
import { AssistantWaitingBubble } from "./AssistantWaitingBubble";
import type { AssistantReadReceiptState } from "./AssistantReadReceipt";

export function useAssistantExecution(sessionId: string | undefined, requestId: string | undefined,
  history: readonly TranscriptEntry[], tail: TranscriptEntry | undefined, after: readonly TranscriptEntry[],
  run: AssistantRun | undefined) {
  const [selection, select] = useState<{ sessionId: string; id: string }>();
  const id = selection && sessionId === selection.sessionId ? selection.id : undefined;
  const matches = (item: TranscriptEntry): item is AssistantTurnEntry =>
    item.kind === "assistant-turn" && (item.requestId ?? item.id) === id;
  const entry = id ? (tail && matches(tail) ? tail : history.find(matches) ?? after.find(matches)) : undefined;
  const liveId = run?.entry?.requestId ?? requestId ?? run?.entry?.id;
  const receiptStartedAt = run?.turnStartedAt ?? run?.startedAt;
  const firstEvent = useRef<{ sessionId?: string; id?: string; turnId?: string; startedAt?: number; seen: boolean; readAt?: number } | undefined>(undefined);
  if (run) {
    if (!firstEvent.current || firstEvent.current.sessionId !== sessionId || firstEvent.current?.id !== liveId ||
      firstEvent.current?.startedAt !== receiptStartedAt ||
      (run.turnId && firstEvent.current.turnId && run.turnId !== firstEvent.current.turnId)) {
      firstEvent.current = { sessionId, id: liveId, turnId: run.turnId, startedAt: receiptStartedAt, seen: false };
    }
    if (run.turnId) firstEvent.current.turnId = run.turnId;
    if (run.entry && !firstEvent.current.seen) {
      firstEvent.current.seen = true;
      firstEvent.current.readAt = Date.now();
    }
  }
  const connected = Boolean(run && firstEvent.current?.seen);
  const readAt = connected ? firstEvent.current?.readAt : undefined;
  const receipt = useMemo<AssistantReadReceiptState | undefined>(() => connected && requestId && readAt !== undefined
    ? { messageId: requestId, readAt } : undefined,
  [connected, requestId, readAt]);
  const progress = run && assistantProgress(run);
  const quietSince = useMemo(() => Date.now(), [sessionId, liveId, progress?.signal]);
  const status = run && progress && { progress, quietSince, startedAt: run.startedAt, waitingFor: run.waitingFor };
  const active = id && id === liveId ? status : undefined;
  const open = (target: string) => { if (sessionId) select({ sessionId, id: target }); };
  const visible = Boolean(entry || active);
  useEffect(() => { if (!visible && selection) select(undefined); }, [visible, selection]);
  return {
    receipt,
    progressKey: progress?.key,
    menuAction(target: EventTarget) {
      const turn = sessionId && target instanceof Element
        ? target.closest<HTMLElement>("[data-assistant-execution]")?.dataset.assistantExecution : undefined;
      return turn ? () => open(turn) : undefined;
    },
    waiting: connected && !run?.entry && <div className="message-row assistant" data-row-role="assistant">
      <div className="message-col"><AssistantWaitingBubble /></div>
    </div>,
    dialog: visible && <ExecutionDialog entry={entry} run={active} onClose={() => select(undefined)} />,
  };
}

type Status = Pick<AssistantRun, "startedAt" | "waitingFor"> & {
  progress: ReturnType<typeof assistantProgress>;
  quietSince: number;
};

function useRecordedDuration() {
  const { t, i18n } = useTranslation();
  const milliseconds = useMemo(() => new Intl.NumberFormat(i18n.language, {
    style: "unit", unit: "millisecond", maximumFractionDigits: 0,
  }), [i18n.language]);
  return (ms: number | undefined) => {
    if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
    return ms < 1000 ? milliseconds.format(ms) : formatElapsedDuration(ms / 1000, t);
  };
}

function searchLabel(item: Extract<AssistantActivityItem, { kind: "hostedSearch" }>, live: boolean) {
  if (item.round.status === "failed") return "chat.webSearchFailed";
  return item.round.status === "searching" && live ? "chat.webSearching" : "chat.webSearch";
}

function ExecutionStatus({ run }: { run: Status }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const { progress } = run;
  const label = progress.activity ? runActivityLabel(progress.activity, t, now) : t(progress.key);
  const quiet = now - run.quietSince;
  return <div className="assistant-execution-current" role="status">
    <IconActivity size={15} />
    <span>{[label, progress.tool].filter(Boolean).join(" ")}</span>
    <small>{quiet >= 30000 && !run.waitingFor
      ? t("chat.noProgress", { time: formatElapsedDuration(quiet / 1000, t) })
      : run.startedAt !== undefined ? formatElapsedDuration((now - run.startedAt) / 1000, t) : null}</small>
  </div>;
}

function ExecutionDialog({ entry, run, onClose }: {
  entry?: AssistantTurnEntry; run?: Status; onClose: () => void;
}) {
  const { t } = useTranslation();
  const recorded = useRecordedDuration();
  const ref = useRef<HTMLDialogElement>(null);
  useBlockingOverlay();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className="assistant-execution-dialog" aria-label={t("chat.viewExecution")} ref={ref}
    onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section>
      <header><h2>{t("chat.viewExecution")}</h2>
        <button type="button" aria-label={t("common.close")} onClick={onClose}><IconClose size={16} /></button>
      </header>
      {run && <ExecutionStatus run={run} />}
      <ol>{entry?.parts.map((part, index) => {
        if (part.kind === "compaction") return null;
        if (part.kind === "message") {
          const { message } = part;
          if (message.role !== "assistant" || (run && message.status === "streaming")) return null;
          if (!message.content.trim() && !message.error && message.status !== "aborted" && message.status !== "error") return null;
          return <li key={message.id} className="assistant-execution-reply"><div className="assistant-execution-heading"><IconCheck size={15} /><span>{t(message.status === "aborted" ? "chat.turnStopped" : message.error || message.status === "error" ? "chat.turnFailed" : "chat.replyReady")}</span></div></li>;
        }
        const items = aggregateThinkingItems(part.items);
        return items.map(item => {
          const { message } = item;
          const key = index + ":" + item.kind + ":" + message.id;
          if (item.kind === "thinking") {
            const thinking = run && message.status === "streaming" && !message.content.trim() && entry.parts.at(-1) === part && items.at(-1) === item;
            return <li key={key} className="assistant-execution-thinking">
              <div className="assistant-execution-heading"><IconLightbulb size={15} />
                <span>{t(thinking ? "chat.thinking" : "chat.thinkingDone")}</span>
                <small>{recorded(message.responseDurationMs)}</small>
              </div><p>{message.thinking}</p></li>;
          }
          if (item.kind === "hostedSearch") return <li key={key + item.round.id} className="assistant-execution-tool">
            <div className="assistant-execution-heading"><IconSearch size={15} /><span>{t(searchLabel(item, Boolean(run)))}</span></div></li>;
          const outcome = toolOutcome(message, Boolean(run));
          const time = recorded(message.toolDurationMs);
          return <li key={key} className="assistant-execution-tool">
            <div className="assistant-execution-heading"><IconWrench size={15} />
              <span className="assistant-execution-kind">{t("chat.toolCall")}</span>
              <span>{toolIdentifier(message) ?? t("chat.toolCall")}</span>
              {outcome && <small>{t(outcome)}</small>}
              {time && <small>{time}</small>}
            </div></li>;
        });
      })}</ol>
    </section>
  </dialog>;
}
