import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { subagentDisplayName } from "../../../lib/subagent-display";
import { SubagentTopologyView } from "@asterdesk/chat-ui/transcript";
import type { UiMessage } from "@asterdesk/shared";
import { formatToolDuration } from "../../../lib/tool-display";
import { useToolMessageDetail } from "../../../hooks/use-tool-message-detail";
import { ToolDetailSessionContext } from "../../../lib/tool-detail-session-context";
import { toolResultPayload } from "../../../lib/tool-presentation";
import {
  delegationIsCreating,
  subagentOutcome,
  summarizeSubagentActivity,
  type DelegationActivityItem,
  type DelegationFailure,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../../lib/subagent-topology";
import type { SubagentRun } from "../../../lib/assistant-turns";
import { subagentFileChanges } from "../../../lib/subagent-transcript";
import { useAppStore } from "../../../stores/app-store";
import {
  IconBot,
  IconCheck,
  IconChevronRight,
  IconCircleAlert,
  IconStop,
} from "../../../components/icons";
import { CopyButton } from "./shared";
import {
  delegateAgentName,
  delegateModelLabel,
} from "./model";
import {
  SubagentRunRows,
  ToolRow,
} from "./ToolRow";

/**
 * Why a settled delegate failed, at the foot of its detail panel (issue #161).
 *
 * The step stream ends on `Failed` / `Timed out` / `Aborted` without saying
 * why: a delegate that dies before emitting a message row has no other carrier
 * for its reason, and the badge plus a duration is all a reader gets. The
 * runtime already reports `error: { code, message }` on the delegation roster
 * entry, so it is rendered here with the same visual language as the parent
 * reply's error card instead of being reachable only by reading the raw tool
 * result.
 */
function SubagentFailureCard({
  outcome,
  failure,
}: {
  outcome: SubagentOutcome;
  failure: DelegationFailure;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const headingId = useId();
  // A known runtime code already has a localized sentence; otherwise the
  // outcome's own label is the summary, which stays truthful and localized.
  const localizedKey = `errors.${failure.code}`;
  const localized = failure.code ? t(localizedKey) : localizedKey;
  const summary =
    failure.code && localized !== localizedKey
      ? localized
      : t(`chat.subagentStatus.${outcome}`);
  // A code-only error carries no detail to disclose, so it stays a one-line
  // card rather than opening onto an empty box.
  const hasMessage = failure.message.length > 0;

  return (
    <section
      className="message-error subagent-failure"
      aria-labelledby={headingId}
      data-testid="subagent-failure"
    >
      <div className="message-error-heading">
        <span className="message-error-icon" aria-hidden>
          <IconCircleAlert size={16} />
        </span>
        <div className="message-error-copy">
          <strong id={headingId}>{summary}</strong>
          {failure.code ? <code>{failure.code}</code> : null}
        </div>
        <div className="message-error-actions">
          {/* The toggle stays outside the collapsed region, otherwise hiding
            * the details would take away the control that brings them back. */}
          {hasMessage ? (
            <button
              type="button"
              className="message-error-toggle"
              aria-expanded={open}
              aria-controls={detailsId}
              onClick={() => setOpen((value) => !value)}
            >
              <IconChevronRight size={12} aria-hidden />
              {open ? t("chat.hideErrorDetails") : t("chat.showErrorDetails")}
            </button>
          ) : null}
        </div>
      </div>
      {hasMessage ? (
        <div
          id={detailsId}
          className={`message-error-details ${open ? "open" : ""}`}
          hidden={!open}
        >
          <div className="message-error-raw">
            <pre className="selectable">{failure.message}</pre>
            <CopyButton text={failure.message} label={t("chat.copyErrorDetails")} />
          </div>
        </div>
      ) : null}
    </section>
  );
}

/**
 * The side-sheet view for a selected delegate. It shows a sticky identity
 * header and the same user bubble, tool groups and prose as the main chat.
 * Reports and counters remain omitted from this compact surface.
 */
export function SubagentDetail({
  message: preview,
  delegate,
  delegationStatuses,
  delegationFailures,
  delegationTimings,
}: {
  message: UiMessage;
  delegate?: SubagentRun;
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  delegationFailures?: ReadonlyMap<string, DelegationFailure>;
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
}) {
  const { t } = useTranslation();
  const sessionId = useContext(ToolDetailSessionContext);
  const detail = useToolMessageDetail(sessionId ?? undefined, preview, true);
  const message = detail.message;
  const agentName = subagentDisplayName(delegateAgentName(message, delegate), t);
  const providers = useAppStore((s) => s.providers);
  const providerModels = useAppStore((s) => s.providerModels);
  const modelLabel = delegateModelLabel(message, providers, providerModels, t, delegate);
  const outcome = subagentOutcome(message, delegationStatuses);
  const workspacePath = useAppStore((s) => s.workspace?.path);
  // The dock answers the same question the card does: what did this delegate
  // actually write? Live, it stays absent until the first edit; settled, an
  // empty record set is the answer and is stated as such.
  const fileChanges = useMemo(() => {
    if (!delegate) return null;
    const changes = subagentFileChanges(delegate, workspacePath);
    return changes.fileCount > 0 || outcome !== "running" ? changes : null;
  }, [delegate, workspacePath, outcome]);
  const fileLabel = !fileChanges
    ? ""
    : fileChanges.fileCount > 0
      ? t("chat.composerChanges.files", { fileCount: fileChanges.fileCount })
      : t("chat.subagentNoFileChanges");
  // A bare `running` Task row (no delegation handle yet) is still being
  // created: the delegate runtime is spawning. Name that phase explicitly
  // instead of a generic running state, and keep the badge class distinct.
  const creating = outcome === "running" && delegationIsCreating(message);
  const statusKey = creating
    ? "chat.subagentCreating"
    : `chat.subagentStatus.${outcome}`;
  const payload = toolResultPayload(message);
  const payloadRecord =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as { delegationId?: unknown; startedAt?: unknown; completedAt?: unknown })
      : undefined;
  const delegationId =
    typeof payloadRecord?.delegationId === "string"
      ? payloadRecord.delegationId
      : message.toolCallId || message.id;
  const timing = delegationTimings?.get(delegationId);
  const failure = delegationFailures?.get(delegationId);
  const startedAt =
    timing?.startedAt ??
    (typeof payloadRecord?.startedAt === "number"
      ? payloadRecord.startedAt
      : creating && message.createdAt
        ? Date.parse(message.createdAt) || undefined
        : undefined);
  const completedAt =
    timing?.completedAt ??
    (typeof payloadRecord?.completedAt === "number" ? payloadRecord.completedAt : undefined);
  const [now, setNow] = useState(Date.now);
  const durationMs =
    startedAt !== undefined
      ? Math.max(0, (completedAt ?? (outcome === "running" ? now : startedAt)) - startedAt)
      : message.toolDurationMs;
  const duration =
    typeof durationMs === "number" && durationMs > 0
      ? formatToolDuration(durationMs / 1000)
      : "";
  const statusClass = creating
    ? "outcome-creating"
    : outcome.replaceAll("_", "-");
  useEffect(() => {
    if (outcome !== "running") return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [outcome]);

  return (
    <div className="subagent-detail" data-testid="subagent-detail">
      <header className="subagent-detail-hero">
        <div className="subagent-detail-heading">
          <span className="subagent-detail-avatar" aria-hidden>
            <IconBot size={18} />
            <span className={`subagent-detail-status outcome-${statusClass}`} />
          </span>
          <div className="subagent-detail-heading-copy">
            <strong className="subagent-detail-name">
              {agentName || t("chat.subagentUnnamed")}
            </strong>
            {modelLabel ? (
              <span
                className="subagent-detail-model"
                title={modelLabel}
                aria-label={modelLabel}
              >
                {modelLabel}
              </span>
            ) : null}
          </div>
        </div>
        <div
          className="subagent-detail-summary"
          role="list"
          aria-label={t("panel.subagent")}
        >
          {fileLabel ? (
            <span className="subagent-detail-files">
              <span>{fileLabel}</span>
              {fileChanges?.hasTextChanges ? (
                <span className="diff-counts">
                  <span className="diff-count-add">{`+${fileChanges.additions}`}</span>
                  <span className="diff-count-del">{`−${fileChanges.deletions}`}</span>
                </span>
              ) : null}
              {fileChanges?.countsIncomplete ? (
                <span className="subagent-detail-files-incomplete">
                  {t("chat.composerChanges.incomplete")}
                </span>
              ) : null}
            </span>
          ) : null}
          <span
            className={`subagent-detail-badge outcome-${statusClass}`}
            role="listitem"
          >
            {t(statusKey)}
          </span>
          {duration ? (
            <span className="subagent-detail-meta" role="listitem">
              {duration}
            </span>
          ) : null}
        </div>
      </header>
      {detail.busy ? (
        <p className="subagent-detail-loading" role="status" aria-busy="true">
          {t("common.loading")}
        </p>
      ) : null}
      {detail.error ? <div role="alert"><p>{detail.error}</p>
        <button type="button" onClick={detail.retry}>{t("search.retry")}</button>
      </div> : null}
      <SubagentRunRows
        run={{ ...delegate, items: delegate?.items ?? [], tasks: delegate?.tasks?.length
          ? delegate.tasks.map(task => task.id === message.id ? message : task)
          : [message] }}
        isActive={outcome === "running"}
        agentName={agentName}
        scrollable={false}
        variant="dock"
      />
      {/* A completed delegate has nothing to explain, so the card is tied to a
        * non-success terminal outcome rather than to the error field alone. */}
      {failure && outcome !== "completed" && outcome !== "running" ? (
        <SubagentFailureCard outcome={outcome} failure={failure} />
      ) : null}
    </div>
  );
}

/**
 * A truthful one-level graph of one parent fan-out (ADR 0062).
 *
 * The runtime has no delegate-to-delegate edges, so this deliberately stops at
 * main agent -> Task nodes instead of implying dependencies that do not exist.
 */
export function SubagentTopology({
  items,
  delegationStatuses,
  delegationTimings,
  onUserInteraction,
}: {
  items: DelegationActivityItem[];
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
  onUserInteraction?: () => void;
}) {
  const { t } = useTranslation();
  const summary = summarizeSubagentActivity(items, delegationStatuses);

  return (
    <SubagentTopologyView
      coordinator={t("chat.subagentCoordinator")}
      summary={t("chat.subagentCoordinating", { count: summary.total })}
      label={t("chat.subagentTopology")}
    >
        {items.map((item) => (
          <ToolRow
            key={item.message.id}
            message={item.message}
            {...(item.delegate ? { delegate: item.delegate } : {})}
            variant="topology"
            onUserInteraction={onUserInteraction}
            {...(delegationStatuses ? { delegationStatuses } : {})}
            {...(delegationTimings ? { delegationTimings } : {})}
          />
        ))}
    </SubagentTopologyView>
  );
}

/**
 * One item on the activity timeline between two answers: either a thinking
 * segment (an assistant message's reasoning) or a tool call. Grouping both
 * into a single disclosure keeps long agent loops from stacking alternating
 * "Thinking" / "Processed" rows down the transcript.
 */
