import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  IconActivity, IconCheck, IconChevronRight, IconClose, IconLightbulb, IconSearch, IconWrench,
} from "../../../components/icons";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { formatElapsedDuration } from "../../../lib/elapsed-duration";
import type { AssistantActivityItem, AssistantTurnEntry, TranscriptEntry } from "../../../lib/assistant-turns";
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
    // The turn acquires its anchor with the first non-blank assistant text.
    // Runtime completion, later activities and steering can all arrive after it.
    row: status && !run?.entry?.anchorId && <div className="message-row assistant assistant-waiting-row" data-row-role="assistant">
      <div className="message-col">
        <ExecutionStatus key={liveId} run={status} entry={run?.entry} onOpen={liveId ? () => open(liveId) : undefined} />
      </div>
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

function ExecutionStatus({ run, entry, onOpen }: {
  run: Status; entry?: AssistantTurnEntry; onOpen?: () => void;
}) {
  const { t } = useTranslation();
  const { progress } = run;
  const showThinking = useAppStore(state => state.settings?.showThinking === true);
  const recorded = useRecordedDuration();
  const steps = useMemo(() => entry?.parts.flatMap(part =>
    part.kind === "activity" ? aggregateThinkingItems(part.items) : [],
  ) ?? [], [entry]);
  // Aggregation keeps the first ID but carries the latest delta's timestamp.
  const thinkingStarts = useMemo(() => new Map(entry?.parts.flatMap(part =>
    part.kind === "activity" ? part.items.flatMap(item => item.kind === "thinking"
      ? [[item.message.id, Date.parse(item.message.createdAt)] as const] : []) : [],
  )), [entry]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = (start: number | undefined) => start !== undefined && Number.isFinite(start)
    ? formatElapsedDuration((now - start) / 1000, t) : null;
  const quietLabel = now - run.quietSince >= 30000 && !run.waitingFor
    ? t("chat.noProgress", { time: elapsed(run.quietSince) }) : null;
  const hasActiveStep = steps.length > 0 && (progress.key === "chat.thinking" ||
    progress.key === "chat.toolBatchRunning" || progress.key === "chat.webSearching");
  const label = progress.activity ? runActivityLabel(progress.activity, t, now) : t(progress.key);
  const status = [label, progress.tool, progress.count && progress.count > 1 ? "+" + (progress.count - 1) : null].filter(Boolean).join(" ");
  const action = { disabled: !onOpen, onClick: onOpen, title: t("chat.viewExecution"), "aria-haspopup": "dialog" as const };
  return <>
    {steps.map((item, index) => {
      const { message } = item;
      const key = item.kind + ":" + message.id;
      if (item.kind === "thinking") {
        const thinking = progress.key === "chat.thinking" && index === steps.length - 1;
        const time = thinking ? elapsed(thinkingStarts.get(message.id)) : recorded(message.responseDurationMs);
        const heading = <>
          <IconLightbulb size={15} />
          <span role="status">{t(thinking ? "chat.thinking" : "chat.thinkingDone")}</span>
          {time && <span className="assistant-execution-time" aria-live="off">{time}</span>}
        </>;
        return showThinking ? (
          <details key={key} className="assistant-execution-thought" open>
            <summary className="assistant-execution-step">{heading}<IconChevronRight size={13} /></summary>
            <p>{message.thinking}</p>
          </details>
        ) : <button type="button" key={key} className="assistant-execution-step" {...action}>{heading}</button>;
      }
      const search = item.kind === "hostedSearch" ? searchLabel(item, true) : undefined;
      const outcome = search ?? toolOutcome(message, true);
      const running = outcome === "chat.execCallRunning" || outcome === "chat.webSearching";
      const success = outcome === "chat.toolCompleted" || outcome === "chat.webSearch";
      const phase = running ? "chat.toolBatchRunning" : success ? "chat.toolBatchCompleted" : outcome;
      const text = search ? t(search) : [phase && t(phase), toolIdentifier(message) ?? t("chat.toolCall")].filter(Boolean).join(" ");
      const time = search ? null : running ? elapsed(Date.parse(message.createdAt)) : recorded(message.toolDurationMs);
      return <button key={item.kind === "hostedSearch" ? key + ":" + item.round.id : key} type="button" {...action}
        className="assistant-execution-step" data-running={running || undefined}>
        {search ? <IconSearch size={15} /> : <IconWrench size={15} />}
        <span role="status">{text}</span>
        {time && <span className="assistant-execution-time" aria-live="off">{time}</span>}
        {running && <span className="tool-spinner" aria-hidden="true" />}
        {success && <IconCheck className="assistant-execution-done" size={13} />}
      </button>;
    })}
    {hasActiveStep ? quietLabel && <span role="status" className="assistant-execution-time">{quietLabel}</span> : (
      <button type="button" className="assistant-execution-status" {...action}>
        {progress.key === "chat.waitingForModel" ? <span className="tool-spinner" aria-hidden="true" /> : <IconActivity size={15} />}
        <span role="status">{status}</span>
        <span className="assistant-execution-time" aria-live="off">{quietLabel ?? elapsed(run.startedAt)}</span>
        <IconChevronRight size={14} />
      </button>
    )}
  </>;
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
          return <li key={message.id}>{t(message.status === "aborted" ? "chat.turnStopped" : message.error || message.status === "error" ? "chat.turnFailed" : "chat.replyReady")}</li>;
        }
        const items = aggregateThinkingItems(part.items);
        return items.map(item => {
          const { message } = item;
          const key = index + ":" + item.kind + ":" + message.id;
          if (item.kind === "thinking") {
            const thinking = run && message.status === "streaming" && !message.content.trim() && entry.parts.at(-1) === part && items.at(-1) === item;
            return <li key={key}>{t(thinking ? "chat.thinking" : "chat.thinkingDone")}
              <p>{message.thinking}</p></li>;
          }
          if (item.kind === "hostedSearch") return <li key={key + item.round.id}>{t(searchLabel(item, Boolean(run)))}</li>;
          const outcome = toolOutcome(message, Boolean(run));
          const time = recorded(message.toolDurationMs);
          return <li key={key}>{toolIdentifier(message) ?? t("chat.toolCall")}
            {outcome && <small>{t(outcome)}</small>}
            {time && <small>{time}</small>}
          </li>;
        });
      })}</ol>
    </section>
  </dialog>;
}
