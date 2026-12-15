import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconActivity, IconChevronRight, IconClose } from "../../../components/icons";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { formatElapsedDuration } from "../../../lib/elapsed-duration";
import type { AssistantTurnEntry, TranscriptEntry } from "../../../lib/assistant-turns";
import { useAppStore } from "../../../stores/app-store";
import { aggregateThinkingItems, runActivityLabel } from "./ActivityGroup";
import { assistantProgress, toolIdentifier, toolOutcome, type AssistantRun } from "./assistant-execution";

export function useAssistantExecution(sessionId: string | undefined, requestId: string | undefined,
  history: readonly TranscriptEntry[], tail: TranscriptEntry | undefined, after: readonly TranscriptEntry[],
  run: AssistantRun | undefined) {
  const [selection, select] = useState<{ sessionId: string; id: string }>();
  const id = selection && sessionId === selection.sessionId ? selection.id : undefined;
  const matches = (item: TranscriptEntry): item is AssistantTurnEntry =>
    item.kind === "assistant-turn" && (item.requestId ?? item.id) === id;
  const entry = id ? (tail && matches(tail) ? tail : history.find(matches) ?? after.find(matches)) : undefined;
  const liveId = run?.entry?.requestId ?? requestId ?? run?.entry?.id;
  const progress = run && assistantProgress(run);
  const quietSince = useMemo(() => Date.now(), [sessionId, liveId, progress?.signal]);
  const status = run && progress && { progress, quietSince, startedAt: run.startedAt, waitingFor: run.waitingFor };
  const active = id && id === liveId ? status : undefined;
  const open = (target: string) => { if (sessionId) select({ sessionId, id: target }); };
  const visible = Boolean(entry || active);
  useEffect(() => { if (!visible && selection) select(undefined); }, [visible, selection]);
  return {
    menuAction(target: EventTarget) {
      const turn = sessionId && target instanceof Element
        ? target.closest<HTMLElement>("[data-assistant-execution]")?.dataset.assistantExecution : undefined;
      return turn ? () => open(turn) : undefined;
    },
    row: status && <div className="message-row assistant assistant-waiting-row" data-row-role="assistant">
      <div className="message-col"><ExecutionStatus key={liveId} run={status} onOpen={liveId ? () => open(liveId) : undefined} /></div>
    </div>,
    dialog: visible && <ExecutionDialog entry={entry} run={active} onClose={() => select(undefined)} />,
  };
}

type Status = Pick<AssistantRun, "startedAt" | "waitingFor"> & {
  progress: ReturnType<typeof assistantProgress>;
  quietSince: number;
};

function ExecutionStatus({ run, onOpen }: { run: Status; onOpen?: () => void }) {
  const { t } = useTranslation();
  const { progress } = run;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const quiet = now - run.quietSince;
  const duration = (ms: number) => formatElapsedDuration(ms / 1000, t);
  const label = progress.activity ? runActivityLabel(progress.activity, t, now) : t(progress.key);
  const status = [label, progress.tool, progress.count && progress.count > 1 ? "+" + (progress.count - 1) : null].filter(Boolean).join(" ");
  return <button type="button" className="assistant-execution-status" disabled={!onOpen}
    aria-haspopup="dialog" title={t("chat.viewExecution")} onClick={onOpen}>
    <IconActivity size={15} />
    <span role="status">{status}</span>
    <span className="assistant-execution-time" aria-live="off">{quiet >= 30000 && !run.waitingFor
      ? t("chat.noProgress", { time: duration(quiet) })
      : run.startedAt !== undefined ? duration(now - run.startedAt) : null}</span>
    <IconChevronRight size={14} />
  </button>;
}

function ExecutionDialog({ entry, run, onClose }: {
  entry?: AssistantTurnEntry; run?: Status; onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const milliseconds = useMemo(() => new Intl.NumberFormat(i18n.language, {
    style: "unit", unit: "millisecond", maximumFractionDigits: 0,
  }), [i18n.language]);
  const showThinking = useAppStore(state => state.settings?.showThinking === true);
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
          return <li key={message.id}>{t(message.status === "aborted" ? "chat.turnStopped" : message.error || message.status === "error" ? "chat.turnFailed" : "chat.replyReady")}</li>;
        }
        const items = aggregateThinkingItems(part.items);
        return items.map(item => {
          const { message } = item;
          const key = index + ":" + item.kind + ":" + message.id;
          if (item.kind === "thinking") {
            const thinking = run && message.status === "streaming" && !message.content.trim() && entry.parts.at(-1) === part && items.at(-1) === item;
            return <li key={key}>{t(thinking ? "chat.thinking" : "chat.thinkingDone")}
              <p>{showThinking ? message.thinking : t("chat.thinkingHidden")}</p></li>;
          }
          if (item.kind === "hostedSearch") return <li key={key + item.round.id}>{t(item.round.status === "failed" ? "chat.webSearchFailed"
            : item.round.status === "searching" && run ? "chat.webSearching" : "chat.webSearch")}</li>;
          const outcome = toolOutcome(message, Boolean(run));
          const ms = message.toolDurationMs;
          return <li key={key}>{toolIdentifier(message) ?? t("chat.toolCall")}
            {outcome && <small>{t(outcome)}</small>}
            {ms !== undefined && Number.isFinite(ms) && ms >= 0 && <small>
              {ms < 1000 ? milliseconds.format(ms) : formatElapsedDuration(ms / 1000, t)}
            </small>}
          </li>;
        });
      })}</ol>
    </section>
  </dialog>;
}
