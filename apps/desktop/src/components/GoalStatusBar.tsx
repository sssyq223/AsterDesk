import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  IconCheck,
  IconChevronDown,
  IconPencil,
  IconStop,
  IconTarget,
  IconTrash,
  IconX,
} from "./icons";
import { useAppStore } from "../stores/app-store";
import { isActivePlanExecution } from "../lib/plan-mode-state";

function elapsedLabel(startedAt: string | undefined, now: number, t: TFunction): string {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(start)) return "";
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return t("chat.turnElapsed", {
    time: t(seconds < 60 ? "chat.turnDurationSeconds" : "chat.turnDurationMinutes", {
      minutes: Math.floor(seconds / 60),
      seconds: seconds % 60,
    }),
  });
}

/** Compact Goal execution status and non-interrupting live target editor. */
export function GoalStatusBar() {
  const { t } = useTranslation();
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const checkpoint = useAppStore((state) =>
    activeSessionId ? state.planCheckpoints[activeSessionId] : undefined,
  );
  const pending = useAppStore((state) =>
    activeSessionId ? state.pendingPlans[activeSessionId] : undefined,
  );
  const mode = useAppStore((state) => activeSessionId
    ? state.sessions.find((session) => session.id === activeSessionId)?.mode
    : state.draftConfiguration?.mode);
  const goalPrompt = useAppStore((state) => {
    if (mode !== "goal") return "";
    const message = state.messages.findLast((item) => item.role === "user");
    return message?.content.trim() ?? "";
  });
  const abort = useAppStore((state) => state.abort);
  const steerPrompt = useAppStore((state) => state.steerPrompt);
  const showToast = useAppStore((state) => state.showToast);
  const [now, setNow] = useState(Date.now);
  const [editing, setEditing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [synced, setSynced] = useState(false);
  const [draft, setDraft] = useState("");
  const [expanded, setExpanded] = useState(false);

  const visible =
    checkpoint?.kind === "goal" &&
    checkpoint.status === "approved" &&
    isActivePlanExecution(checkpoint);

  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [visible, checkpoint?.updatedAt]);

  useEffect(() => {
    if (!checkpoint || editing) return;
    setDraft(checkpoint.markdown || checkpoint.plan || "");
    setSynced(false);
  }, [checkpoint?.id, checkpoint?.markdown, checkpoint?.plan, editing]);

  // Keep the latest durable completion visible after execution ends.
  // A new Goal negotiation/approval supersedes this receipt.
  if (checkpoint?.kind === "goal" && checkpoint.status === "approved"
    && checkpoint.executionState === "completed" && mode !== "goal"
    && pending?.kind !== "goal") {
    const started = Date.parse(checkpoint.resolvedAt ?? checkpoint.createdAt);
    const finished = Date.parse(checkpoint.updatedAt);
    const duration = Number.isFinite(started) && Number.isFinite(finished)
      ? elapsedLabel(checkpoint.resolvedAt ?? checkpoint.createdAt, finished, t) : null;
    return (
      <div className="goal-status-bar" role="status" aria-live="polite" data-goal-phase="completed">
        <span className="goal-status-icon" aria-hidden><IconCheck size={14} /></span>
        <span className="goal-status-copy">
          <strong>{t("goal.completed")}</strong>
          <span className="goal-status-title" title={checkpoint.title}>{checkpoint.title}</span>
        </span>
        {duration !== null ? <time className="goal-status-elapsed">{duration}</time> : null}
      </div>
    );
  }

  // Before approval, show the same compact surface without execution actions.
  // Subscribe to durable session mode/proposals so no navigation is needed.
  if (!visible || !checkpoint) {
    const awaitingApproval = pending?.kind === "goal" && pending.status === "pending";
    if (mode !== "goal" && !awaitingApproval) return null;
    const title = awaitingApproval ? pending.title : goalPrompt;
    return (
      <div className="goal-status-bar" role="status" aria-live="polite" data-goal-phase={awaitingApproval ? "approval" : "negotiating"}>
        <span className="goal-status-icon" aria-hidden><IconTarget size={14} /></span>
        <span className="goal-status-copy">
          <strong>{t(awaitingApproval ? "goal.approvalRegion" : "goal.planning")}</strong>
          {title ? <span className="goal-status-title" title={title}>{title}</span> : null}
        </span>
      </div>
    );
  }
  const elapsed = elapsedLabel(checkpoint.resolvedAt ?? checkpoint.createdAt, now, t);
  const title = checkpoint.title.trim() || t("goal.untitled", { defaultValue: "未命名目标" });
  const details = (checkpoint.markdown || checkpoint.plan || "").trim();

  const beginEdit = () => {
    setDraft(checkpoint.markdown || checkpoint.plan || "");
    setSynced(false);
    setEditing(true);
  };

  const cancelEdit = () => {
    if (syncing) return;
    setDraft(checkpoint.markdown || checkpoint.plan || "");
    setEditing(false);
  };

  const syncGoal = async () => {
    const content = draft.trim();
    if (!content || syncing) return;
    setSyncing(true);
    try {
      const accepted = await steerPrompt(
        [
          "请在不停止、不重启当前工作的前提下，同步更新当前 Goal。",
          "已完成的工作保持不变，后续工作按以下新目标继续：",
          "<goal-update>",
          content,
          "</goal-update>",
        ].join("\n\n"),
      );
      if (!accepted) return;
      setEditing(false);
      setSynced(true);
      showToast(t("goal.synced", { defaultValue: "目标已同步给 Agent" }), { variant: "success" });
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className={`goal-status-bar${editing ? " is-editing" : ""}`} role="status" aria-live="polite">
      <span className="goal-status-icon" aria-hidden><IconTarget size={14} /></span>
      {editing ? (
        <div className="goal-status-editor">
          <div className="goal-status-editor-heading">
            <strong>{title}</strong>
            <span>{t("goal.editing", { defaultValue: "编辑目标内容" })}</span>
          </div>
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                event.preventDefault();
                void syncGoal();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                cancelEdit();
              }
            }}
            disabled={syncing}
            autoFocus
          />
          <div className="goal-status-editor-actions">
            <span>{t("goal.syncHint", { defaultValue: "同步不会中断当前工作" })}</span>
            <button type="button" onClick={cancelEdit} disabled={syncing}><IconX size={13} />取消</button>
            <button type="button" className="primary" onClick={() => void syncGoal()} disabled={syncing || !draft.trim()}>
              <IconCheck size={13} />{syncing ? "同步中…" : "同步给 Agent"}
            </button>
          </div>
        </div>
      ) : (
        <>
          <span className="goal-status-copy">
            <strong>{t("goal.inProgress", { defaultValue: "进行中的目标" })}</strong>
            <span className="goal-status-title" title={title}>{title}</span>
            {synced ? <span className="goal-status-synced">已同步</span> : null}
          </span>
          {elapsed ? <time className="goal-status-elapsed">{elapsed}</time> : null}
          <button type="button" className="goal-status-action" title="编辑目标" aria-label="编辑目标" onClick={beginEdit}>
            <IconPencil size={13} />
          </button>
          <button type="button" className="goal-status-action" title={t("goal.pause", { defaultValue: "暂停目标" })} aria-label={t("goal.pause", { defaultValue: "暂停目标" })} onClick={() => void abort()}>
            <IconStop size={13} />
          </button>
          <button type="button" className="goal-status-action" title={t("goal.close", { defaultValue: "关闭目标状态" })} aria-label={t("goal.close", { defaultValue: "关闭目标状态" })} disabled>
            <IconTrash size={13} />
          </button>
          <button
            type="button"
            className={`goal-status-chevron${expanded ? " is-expanded" : ""}`}
            title={expanded ? "收起目标详情" : "展开目标详情"}
            aria-label={expanded ? "收起目标详情" : "展开目标详情"}
            aria-expanded={expanded}
            aria-controls={details ? "goal-status-details" : undefined}
            onClick={() => setExpanded((value) => !value)}
          >
            <IconChevronDown size={13} />
          </button>
        </>
      )}
      {!editing && expanded && details ? (
        <div id="goal-status-details" className="goal-status-details">
          {details}
        </div>
      ) : null}
    </div>
  );
}
