import { SubagentTranscript } from "./SubagentTranscript";
import { Fingerprint } from "lucide-react";
import { ToolRowView } from "@asterdesk/chat-ui/transcript";
import { memoryToolDisplay } from "../../../lib/memory-tool-display";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { subagentDisplayName } from "../../../lib/subagent-display";
import { subagentFileChanges, subagentProcessStepCount } from "../../../lib/subagent-transcript";
import { getToolSummaryKey } from "../../../lib/tool-display";
import type { UiMessage } from "@asterdesk/shared";
import { useOpenPreviewTarget } from "../../../hooks/use-preview-target";
import { useToolMessageDetail } from "../../../hooks/use-tool-message-detail";
import { ToolDetailSessionContext } from "../../../lib/tool-detail-session-context";
import { useFollowScroll } from "../../../hooks/use-follow-scroll";
import { getToolPreviewTarget } from "../../../lib/chat-links";
import {
  formatToolDuration,
  getToolAction,
  getBrowserToolAction,
  getBrowserToolTitle,
  getSessionTaskAction,
  getProcessToolAction,
  getBashTaskAction,
  getBrowserToolResultSummary,
  getBrowserElementLabel,
  getBrowserToolSite,
  getBrowserToolTarget,
  getToolDisplayName,
  getToolSummary,
  getToolSummaryValue,
} from "../../../lib/tool-display";
import {
  buildToolPresentation,
  hasToolDetails,
  runOutcome,
  toolResultChips,
  toolResultPayload,
} from "../../../lib/tool-presentation";
import {
  subagentRunsEqual,
  type SubagentRun,
} from "../../../lib/assistant-turns";
import {
  delegationIsCreating,
  delegationRoster,
  delegationRosterOutcome,
  delegationRosterSummary,
  hasDelegationHandle,
  lifecycleKindOf,
  subagentOutcome,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../../lib/subagent-topology";
import { useAppStore } from "../../../stores/app-store";
import { changeLineCountsFromMessage, reviewChangeFromMessage } from "../../../lib/workspace-review";
import { ToolChips, ToolDetailBlocks } from "../../../components/ToolDetails";
import {
  IconArrowDown,
  IconBot,
  IconCheck,
  IconCircleAlert,
  IconChevronRight,
  IconStop,
} from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { DisclosureAnchorContext } from "../../../lib/disclosure-anchor-context";
import {
  DisclosureCollapseRail,
  ImageLightbox,
  type ImageLightboxItem,
  LIFECYCLE_LABEL_KEYS,
  LIFECYCLE_RUNNING_KEYS,
  PREVIEWABLE_ACTIONS,
  ToolActionIcon,
  TOOL_ACTION_KEYS,
  TOOL_RUNNING_KEYS,
  useAutomaticDisclosure,
} from "./shared";
import {
  delegateAgentName,
  delegateModelLabel,
} from "./model";

type ToolRowProps = {
  message: UiMessage;
  /** Rows the delegate produced, when this row is a `Task` call (ADR 0062). */
  delegate?: SubagentRun;
  /** Card treatment used when several Task calls form a delegation topology. */
  variant?: "default" | "topology";
  /** Claims the containing activity group when this row is manually used. */
  onUserInteraction?: () => void;
  /** Live delegation statuses read from the turn's lifecycle-tool rows. */
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  /** Runtime timings read from the turn's delegation lifecycle rows. */
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
};

function toolRowDelegationId(message: UiMessage): string | undefined {
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const delegationId = (payload as { delegationId?: unknown }).delegationId;
  return typeof delegationId === "string" ? delegationId : undefined;
}

/**
 * Streaming updates replace one message object at a time. Regular rows only
 * depend on that message and their nested run; topology rows additionally
 * depend on the status/timing for their own delegation, not on Map identity.
 */
function toolRowPropsEqual(
  previous: ToolRowProps,
  next: ToolRowProps,
): boolean {
  if (
    previous.message !== next.message ||
    previous.variant !== next.variant ||
    previous.onUserInteraction !== next.onUserInteraction ||
    !subagentRunsEqual(previous.delegate, next.delegate)
  ) {
    return false;
  }
  if (previous.variant !== "topology") return true;
  const previousId = toolRowDelegationId(previous.message);
  const nextId = toolRowDelegationId(next.message);
  if (previousId !== nextId) return false;
  if (!previousId || !nextId) return true;
  const previousTiming = previous.delegationTimings?.get(previousId);
  const nextTiming = next.delegationTimings?.get(nextId);
  return (
    previous.delegationStatuses?.get(previousId) ===
      next.delegationStatuses?.get(nextId) &&
    previousTiming?.startedAt === nextTiming?.startedAt &&
    previousTiming?.completedAt === nextTiming?.completedAt
  );
}

export const ToolRow = memo(function ToolRow({
  message,
  delegate,
  variant = "default",
  onUserInteraction,
  delegationStatuses,
  delegationTimings,
}: ToolRowProps) {
  const { t } = useTranslation();
  const detailsId = useId();
  const root = useAppStore((s) => s.workspace?.path);
  const openTarget = useOpenPreviewTarget();
  const toggleSubagentPanel = useAppStore((s) => s.toggleSubagentPanel);
  const status = message.toolStatus;
  const action = getToolAction(message.toolName);
  const browserAction = getBrowserToolAction(message.toolName, message.toolArgs);
  // A run row states what the command did, not what the call around it did: an
  // exit code the shell reported outranks a tool call that came back fine
  // (D227). Property reads only, so a streaming row can afford it every tick.
  const run = action === "run" ? runOutcome(message) : null;
  const failed = status === "error" || run === "failed";
  // A `Task` call the runtime rejected never reached a delegate. It is a failed
  // tool call, not a subagent, so the row states the failure in one line instead
  // of presenting an unnamed agent card that never existed.
  const delegateCallFailed =
    action === "delegate" && !lifecycleKindOf(message) &&
    variant !== "topology" && status === "error" &&
    !hasDelegationHandle(message);
  // Tool details are always user-opened. Failure stays visible in the row head
  // through its status icon/label without expanding the payload automatically.
  const disclosure = useAutomaticDisclosure(false);
  const { open, toggle: toggleDisclosure, collapse: collapseDisclosure } = disclosure;
  const paneSessionId = useContext(ToolDetailSessionContext);
  const detailSessionId = useAppStore(s => paneSessionId === null ? s.activeSessionId : paneSessionId);
  const detail = useToolMessageDetail(
    detailSessionId,
    message,
    variant !== "topology" && open,
  );
  const detailMessage = detail.message;
  const titleRef = disclosure.titleRef;
  const toggleRow = useCallback(() => {
    onUserInteraction?.();
    toggleDisclosure();
  }, [onUserInteraction, toggleDisclosure]);
  const collapseRow = useCallback(() => {
    onUserInteraction?.();
    collapseDisclosure();
  }, [collapseDisclosure, onUserInteraction]);
  const memoryDisplay = memoryToolDisplay(message, t);
  const sessionAction = getSessionTaskAction(message.toolName, message.toolArgs);
  const browserTitle = getBrowserToolTitle(message.toolName, message.toolArgs);
  const processAction = getProcessToolAction(message.toolName, message.toolArgs);
  const bashTaskAction = getBashTaskAction(message.toolName, message.toolArgs);
  const bashTaskLabel = run === "yielded" ? t("chat.toolWaitYielded") : bashTaskAction
    ? t(`chat.${status === "running" ? "bashTaskActionRunning" : "bashTaskAction"}.${bashTaskAction}`) : "";
  const processLabel = processAction ? t(`chat.${status === "running" ? "processActionRunning" : "processAction"}.${processAction}`) : "";
  const actionLabel = memoryDisplay?.label ?? (browserTitle || processLabel || bashTaskLabel || (sessionAction
      ? t(`chat.${status === "running" ? "sessionTaskActionRunning" : "sessionTaskAction"}.${sessionAction}`)
      : browserAction
      ? t(
          status === "running"
            ? `chat.browserActionRunning.${browserAction}`
            : `chat.browserAction.${browserAction}`,
        )
      : t(
          action === "run" && run === "running"
            ? TOOL_RUNNING_KEYS[action]
            : status === "running"
              ? TOOL_RUNNING_KEYS[action]
              : TOOL_ACTION_KEYS[action],
        )));
  const rawName = getToolDisplayName(message.toolName) || t("chat.tool");
  // Delegation descriptions are prose, not compact command previews.
  const argSummary = action === "delegate"
    ? getToolSummaryKey(message.toolName, message.toolArgs) === "agent"
      ? subagentDisplayName(getToolSummaryValue(message.toolName, message.toolArgs), t)
      : getToolSummaryValue(message.toolName, message.toolArgs)
    : getToolSummary(message.toolName, message.toolArgs);
  const previewTarget = PREVIEWABLE_ACTIONS.has(action)
    ? getToolPreviewTarget(message.toolArgs, root)
    : null;
  // A run head ellipsizes the command to the prose column. Keep the original
  // for copying and expanded details, including whitespace and long tokens.
  const runHead = (action === "run" || action === "script") && variant !== "topology";
  const resultHead = action === "read" || action === "search" || action === "list" || action === "write" || action === "edit";
  const reviewChange =
    action === "edit" || action === "write"
      ? reviewChangeFromMessage(message)
      : null;
  const changeCounts =
    action === "edit" || action === "write"
      ? (reviewChange ?? changeLineCountsFromMessage(message))
      : null;
  const command = runHead
    ? getToolSummaryValue(detailMessage.toolName, detailMessage.toolArgs)
    : "";
  // While the model is still emitting this call's arguments, the row renders
  // the progressively parsed args with a caret; once execution starts the
  // caret is gone and streamed output replaces it with a live ticker. Only
  // running rows animate; a completed row is the static summary again.
  const argsStreaming = message.toolArgsStreaming === true;
  const liveOutput =
    runHead && status === "running" && !argsStreaming
      ? streamingToolOutput(message)
      : "";
  const liveTicker = liveOutput
    ? t("chat.toolOutputLive", {
        chars: liveOutput.length.toLocaleString(),
        line: lastOutputLine(liveOutput),
      })
    : "";
  // A delegation is always expandable: its brief, report and the delegate's
  // own rows all live in the body.
  const hasDetails = message.displayTruncated || hasToolDetails(message) || Boolean(delegate);
  const chips = toolResultChips(message);
  // A lifecycle row (ADR 0089) is about subagents, so it is presented as one:
  // the agent names it reports on replace the bare delegation ids it was
  // called with, and its badge rolls up their statuses (D268).
  const lifecycle = action === "delegate" ? lifecycleKindOf(message) : null;
  const roster = lifecycle ? delegationRoster(message) : [];
  const rosterSummary = lifecycle ? delegationRosterSummary(roster, (name) => subagentDisplayName(name, t)) : "";
  const rosterOutcome = lifecycle ? delegationRosterOutcome(roster) : null;
  const queryWithRoster = lifecycle === "list" && roster.length > 0;
  const queryLabel = queryWithRoster ? t(
    status === "running" ? "chat.subagentProgressSummaryRunning" : "chat.subagentProgressSummary",
    { countLabel: t("chat.subagentCount", { count: roster.length }), agents: rosterSummary },
  ) : "";
  const agentName =
    action === "delegate" && !lifecycle
      ? subagentDisplayName(delegateAgentName(message, delegate), t)
      : "";
  const providers = useAppStore((s) => s.providers);
  const providerModels = useAppStore((s) => s.providerModels);
  const workspacePath = useAppStore((s) => s.workspace?.path);
  const modelLabel = variant === "topology"
    ? delegateModelLabel(message, providers, providerModels, t, delegate) : "";
  // The delegate's last answer row is its report, so the body must not print
  // the same text a second time.
  const nestedReport = delegate?.items.some((item) => item.kind === "answer");
  // Streaming updates replace the message object each tick; only pay the
  // full payload walk once the row is actually expanded.
  const blocks =
    variant !== "topology" && open && hasDetails
      ? buildToolPresentation(detailMessage, {
          hideSummaryArg: true,
          ...(nestedReport ? { hideDelegateReport: true } : {}),
        })
      : null;
  const generatedImages = useMemo(() => generatedToolImages(detailMessage), [detailMessage.toolResult]);
  const outcome =
    variant === "topology" ? subagentOutcome(message, delegationStatuses) : null;
  const showThinking = useAppStore(state => state.settings?.showThinking === true);
  const delegateFiles = useMemo(() => delegate && variant === "topology"
    ? subagentFileChanges(delegate, workspacePath) : null,
  [delegate, variant, workspacePath]);
  const delegateSteps = useMemo(() => delegate
    ? subagentProcessStepCount(delegate, outcome === "running", showThinking) : 0,
  [delegate, outcome, showThinking]);
  // A settled delegate always answers "did it touch any file?", including when
  // the answer is "no records". A live one stays quiet until its first edit
  // lands, so a card does not grow an empty metric line while it waits.
  const delegateFileLabel = !delegateFiles
    ? ""
    : delegateFiles.fileCount > 0
      ? t("chat.composerChanges.files", { fileCount: delegateFiles.fileCount })
      : outcome !== null && outcome !== "running"
        ? t("chat.subagentNoFileChanges")
        : "";
  // A bare `running` Task row (no delegation result yet) is still being
  // created: the delegate runtime is spawning and no structured snapshot
  // exists. Show it as starting rather than a generic running state.
  const creating =
    variant === "topology" &&
    outcome === "running" &&
    delegationIsCreating(message);
  const runLabel =
    run === "running"
      ? t("chat.running")
      : run === "failed"
        ? t("chat.toolFailed")
        : run === "denied"
          ? t("chat.toolDenied")
          : run === "ok"
            ? t(TOOL_ACTION_KEYS[action])
            : "";
  // A lifecycle row never falls back to its arguments: while it is still
  // running it has no roster yet, and `delegationIds` would otherwise reach the
  // head as a JSON blob of UUIDs (D268).
  const elementLabel = browserAction
    ? getBrowserElementLabel(message.toolResult)
    : "";
  // "which element on which site" is the whole question a browser row has to
  // answer, so the two are joined rather than picking one.
  const browserSite = browserAction
    ? getBrowserToolSite(message.toolArgs, message.toolResult)
    : "";
  const browserSummary = elementLabel
    ? browserSite
      ? `${elementLabel} · ${browserSite}`
      : elementLabel
    : "";
  // A row always names the page it acted on. Without this, an action with no
  // element (evaluate, snapshot, console) would show a bare "当前页面".
  const browserTarget = browserAction ? getBrowserToolTarget(message.toolArgs) : "";
  const browserTargetSummary = browserTarget
    ? browserSite && browserTarget !== browserSite
      ? `${browserTarget} · ${browserSite}`
      : browserTarget
    : browserSite;
  const summary = browserTitle ? "" : memoryDisplay ? memoryDisplay.summary : lifecycle
    ? rosterSummary
    : browserAction
      ? browserSummary ||
        getBrowserToolResultSummary(browserAction, message.toolResult) ||
        browserTargetSummary
      : runHead
        ? command
        : argSummary;
  const statusLabel = creating
    ? t("chat.subagentCreating")
    : outcome
      ? t(`chat.subagentStatus.${outcome}`)
      : rosterOutcome
        ? t(`chat.subagentStatus.${rosterOutcome}`)
        : run
          ? runLabel
          : status === "running"
            ? t("chat.running")
            : status === "error"
              ? t("chat.toolFailed")
              : status === "denied"
                ? t("chat.toolDenied")
                : t("chat.toolCompleted");
  const delegationPayload =
    variant === "topology" ? toolResultPayload(message) : undefined;
  const delegationId =
    delegationPayload && typeof delegationPayload === "object"
      ? (delegationPayload as { delegationId?: unknown }).delegationId
      : undefined;
  const panelSelectionId =
    typeof delegationId === "string" && delegationId
      ? delegationId
      : message.toolCallId || message.id;
  const panelOpen = useAppStore(s => variant === "topology" && s.subagentPanel?.delegationId === panelSelectionId);
  const renderedOpen = variant === "topology" ? panelOpen : open;
  const inlineOpen = variant !== "topology" && open;
  const delegationTiming =
    typeof delegationId === "string"
      ? delegationTimings?.get(delegationId)
      : undefined;
  const [now, setNow] = useState(Date.now);
  // While a delegation is still being created it has no `startedAt` in the
  // result, so the elapsed clock ticks from the call's own timestamp instead
  // of waiting for the Task handle — the node never reads as stalled.
  const nodeStartedAt =
    delegationTiming?.startedAt !== undefined
      ? delegationTiming.startedAt
      : creating && message.createdAt
        ? Date.parse(message.createdAt) || undefined
        : undefined;
  const runStartedAt =
    runHead && message.createdAt
      ? Date.parse(message.createdAt) || undefined
      : undefined;
  const durationMs =
    nodeStartedAt !== undefined
      ? Math.max(
          0,
          (delegationTiming?.completedAt ??
            (outcome === "running" ? now : nodeStartedAt)) -
            nodeStartedAt,
        )
      : runStartedAt !== undefined && run === "running"
        ? Math.max(0, now - runStartedAt)
        : message.toolDurationMs;
  const duration =
    typeof durationMs === "number" && (runHead || durationMs > 0)
      ? formatToolDuration(durationMs / 1000)
      : "";

  useEffect(() => {
    if (outcome !== "running" && !(runHead && run === "running")) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [outcome, run, runHead]);

  const statusTone =
    run === "running" || (!run && status === "running")
      ? "is-running"
      : failed
        ? "is-error"
        : run === "denied" || (!run && status === "denied")
          ? "is-denied"
          : "is-done";
  const statusDisplayLabel = duration || statusLabel;
  const caret = hasDetails ? <IconChevronRight size={12} /> : null;

  return <ToolRowView
      className={`tool-row${statusTone === "is-running" ? " is-tool-running" : ""} ${variant === "topology" ? "subagent-topology-node" : ""} ${
        renderedOpen ? "open" : ""
      } status-${run === "failed" ? "error" : status || "success"}${outcome ? ` outcome-${outcome.replaceAll("_", "-")}` : ""}${creating ? " outcome-creating" : ""}${argsStreaming ? " is-generating" : ""}`}
      role={variant === "topology" ? "listitem" : "region"}
      data-message-id={message.id}
      aria-label={`${t("chat.toolCall")}: ${rawName}${agentName ? `, ${agentName}` : ""}${modelLabel ? `, ${modelLabel}` : ""}${statusDisplayLabel ? `, ${statusDisplayLabel}` : ""}`}

    header={<>{variant === "topology" ? (
        <button
          className="subagent-topology-node-header"
          aria-expanded={panelOpen}
          aria-controls={hasDetails ? "subagent-panel" : undefined}
          disabled={!hasDetails}
          title={[agentName || rawName, modelLabel, summary].filter(Boolean).join(" · ")}
          onClick={() => {
            if (!hasDetails) return;
            onUserInteraction?.();
            toggleSubagentPanel(panelSelectionId);
          }}
        >
          <span className="subagent-topology-avatar" aria-hidden>
            <IconBot size={15} />
            <span className="subagent-topology-status-icon">
              {outcome === "completed" ? (
                <IconCheck size={8} />
              ) : outcome === "aborted" ? (
                <IconStop size={7} />
              ) : outcome === "running" ? (
                <span />
              ) : (
                <IconCircleAlert size={8} />
              )}
            </span>
          </span>
          <span className="subagent-topology-node-copy">
            <span className="subagent-topology-node-title-row">
              <span className="subagent-topology-node-title">
                {agentName || t("chat.subagentUnnamed")}
              </span>
              {modelLabel ? (
                <span
                  className="subagent-topology-node-model"
                  title={modelLabel}
                  aria-label={modelLabel}
                >
                  {modelLabel}
                </span>
              ) : null}
              <span className="subagent-topology-node-status">
                {duration || statusLabel}
              </span>
            </span>
            {summary ? (
              <span className="subagent-topology-node-summary">{summary}</span>
            ) : null}
            {delegateFileLabel || delegateSteps > 0 ? (
              <span className="subagent-topology-node-metrics">
                {delegateSteps > 0 ? (
                  <span className="subagent-topology-node-steps">
                    {t("chat.processingSteps", { count: delegateSteps })}
                  </span>
                ) : null}
                {delegateFileLabel ? (
                  <span className="subagent-topology-node-files">
                    <span className="subagent-topology-node-files-label">{delegateFileLabel}</span>
                    {delegateFiles?.hasTextChanges ? (
                      <span className="diff-counts">
                        <span className="diff-count-add">{`+${delegateFiles.additions}`}</span>
                        <span className="diff-count-del">{`−${delegateFiles.deletions}`}</span>
                      </span>
                    ) : null}
                    {delegateFiles?.countsIncomplete ? (
                      <span className="subagent-topology-node-files-incomplete">
                        {t("chat.composerChanges.incomplete")}
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>
          {outcome === "running" ? (
            <span className="tool-spinner" aria-label={t("chat.running")} />
          ) : null}
        </button>
      ) : (
        <div className={`tool-row-head${runHead ? " is-run" : ""}${resultHead ? " is-result" : ""}${lifecycle ? " is-lifecycle" : action === "delegate" ? " is-delegation" : ""}`}>
          <button
            ref={titleRef}
            className="tool-row-header"
            aria-expanded={open}
            aria-controls={hasDetails ? detailsId : undefined}
            aria-describedby={runHead && (chips.length > 0 || statusLabel) ? `${detailsId}-outcome` : undefined}
            disabled={!hasDetails}
            title={browserTitle || summary || rawName}
            onClick={() => hasDetails && toggleRow()}
          >
            <span
              className={`tool-row-icon${lifecycle ? " is-subagent" : ""}`}
            >
              {memoryDisplay ? <Fingerprint size={15} aria-hidden /> : <ToolActionIcon tool={message} />}
            </span>
            <span
              className={`tool-row-name${browserTitle ? " has-purpose" : ""} ${status === "running" && action !== "run" ? "running" : ""}`}
            >
              {delegateCallFailed ? t("chat.subagentCallFailed") : queryWithRoster ? queryLabel : lifecycle
                ? t(
                    (status === "running"
                      ? LIFECYCLE_RUNNING_KEYS
                      : LIFECYCLE_LABEL_KEYS)[lifecycle],
                  )
                : actionLabel}
            </span>
            {lifecycle && !queryWithRoster && roster.length > 0 ? (
              <span className="tool-row-agent is-count">
                {t("chat.subagentCount", { count: roster.length })}
              </span>
            ) : null}
            {agentName ? (
              <span className="tool-row-agent" title={t("chat.subagentAgent")}>
                {agentName}
              </span>
            ) : null}
            {summary && !queryWithRoster ? (
              <span
                className={`tool-row-summary${previewTarget ? " linked" : ""}`}
                title={
                  previewTarget
                    ? previewTarget.kind === "file"
                      ? t("chat.previewFile")
                      : t("chat.previewUrl")
                    : undefined
                }
                onClick={
                  previewTarget
                    ? (e) => {
                        // Open the preview target instead of toggling details.
                        e.stopPropagation();
                        openTarget(previewTarget);
                      }
                    : undefined
                }
              >
                {summary}
              </span>
            ) : null}
            {argsStreaming ? (
              <span className="tool-row-stream-caret" aria-hidden />
            ) : null}
            {liveTicker ? (
              <span className="tool-row-ticker live" aria-hidden="true">
                {liveTicker}
              </span>
            ) : null}
            {!runHead && caret ? (
              <span className="tool-row-caret" aria-hidden>
                {caret}
              </span>
            ) : null}
            {runHead ? null : status === "running" ? (
              <span className="tool-spinner" aria-label={t("chat.running")} />
            ) : status === "error" ? (
              <span
                className="tool-row-status error"
                aria-label={t("chat.toolFailed")}
              >
                <IconCircleAlert size={13} />
                {t("chat.toolFailed")}
              </span>
            ) : status === "denied" ? (
              <span className="tool-row-status">{t("chat.toolDenied")}</span>
            ) : null}
            {runHead && statusLabel ? null : (
              <span className="sr-only" role="status" aria-live="polite">
                {statusLabel}
              </span>
            )}
            {/* Results own the content-column edge; the disclosure now stays
                directly after the textual summary and before right-side stats. */}
            {resultHead ? <ToolChips chips={chips} /> : null}
            {changeCounts && (changeCounts.additions > 0 || changeCounts.deletions > 0) ? (
              <span
                className="tool-row-diff-counts diff-counts"
                aria-label={t("chat.reviewChangeCounts", changeCounts)}
                title={t("chat.reviewChangeCounts", changeCounts)}
              >
                <span className="diff-count-add">+{changeCounts.additions}</span>
                <span className="diff-count-del">−{changeCounts.deletions}</span>
              </span>
            ) : null}
          </button>
          {runHead && caret ? (
            // Redundant for the keyboard — the header itself is the disclosure —
            // so it is a pointer target only and stays out of the reading order.
            <button
              className="tool-row-caret is-toggle"
              aria-hidden="true"
              tabIndex={-1}
              onClick={toggleRow}
            >
              {caret}
            </button>
          ) : null}
          {runHead && (chips.length > 0 || statusLabel) ? (
            <span className="tool-row-outcome" id={`${detailsId}-outcome`}>
              <ToolChips chips={chips} />
              {statusLabel ? (
                <span className={`tool-row-state ${statusTone}`} role="status" aria-live="polite">
                  {!(runHead && duration) ? (
                    <span className="tool-row-state-dot" aria-hidden>·</span>
                  ) : null}
                  {statusDisplayLabel}
                </span>
              ) : null}
            </span>
          ) : null}
        </div>
      )}
      {variant === "topology" ? (
        <span className="sr-only" role="status" aria-live="polite">
          {statusLabel}
        </span>
      ) : null}</>}
    detailsId={detailsId}
    details={inlineOpen && (message.displayTruncated || (runHead && command) || (blocks && blocks.length > 0)) ? <>
          <DisclosureCollapseRail
            label={t("chat.collapseDetails")}
            onCollapse={collapseRow}
          />
          {detail.busy ? <p role="status" aria-busy="true">{t("common.loading")}</p> : null}
          {detail.error ? <div role="alert">
            <p>{detail.error}</p>
            <button type="button" onClick={detail.retry}>{t("search.retry")}</button>
          </div> : null}
          {runHead && command ? (
            <ToolDetailBlocks blocks={[{
              kind: "code", role: action === "script" ? "input" : "command", text: command, lang: action === "script" ? "javascript" : "bash", highlight: false,
            }]} />
          ) : null}
          {blocks ? <ToolDetailBlocks blocks={blocks} plain={runHead && action !== "script"} streaming={status === "running" && !failed} /> : null}
    </> : undefined}>
      {generatedImages.length > 0 ? (
        <div className="message-attachments tool-generated-images" role="list" aria-label="Generated images">
          {generatedImages.map((image, index) => (
            <GeneratedToolImage
              key={`${message.id}-${index}`}
              image={image}
              images={generatedImages}
              index={index}
            />
          ))}
        </div>
      ) : null}
      {inlineOpen && delegate ? (
        <SubagentRunRows
          run={delegate}
          isActive={outcome === "running"}
          agentName={agentName}
          onCollapse={collapseRow}
        />
      ) : null}
  </ToolRowView>;
}, toolRowPropsEqual);

/** Plain output text a still-running tool has streamed so far. */
function streamingToolOutput(message: UiMessage): string {
  const raw = message.toolResult;
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object") return "";
  const details = (raw as { details?: unknown }).details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const { stdout, output } = details as { stdout?: unknown; output?: unknown };
    if (typeof stdout === "string" && stdout) return stdout;
    if (typeof output === "string" && output) return output;
  }
  const content = (raw as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) =>
      item &&
      typeof item === "object" &&
      typeof (item as { text?: unknown }).text === "string"
        ? (item as { text: string }).text
        : "",
    )
    .join("");
}

/** Last non-empty output line, clipped, for the live ticker. */
function lastOutputLine(output: string): string {
  const lines = output.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line) continue;
    return line.length > 80 ? `${line.slice(0, 80)}…` : line;
  }
  return "";
}

function generatedToolImages(message: UiMessage): ImageLightboxItem[] {
  const raw = message.toolResult;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const content = (raw as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((item) => {
    if (
      item && typeof item === "object" && !Array.isArray(item) &&
      (item as { type?: unknown }).type === "image" &&
      typeof (item as { data?: unknown }).data === "string" &&
      typeof (item as { mimeType?: unknown }).mimeType === "string"
    ) {
      return [{
        name: "generated-image.png",
        dataUrl: `data:${(item as { mimeType: string }).mimeType};base64,${(item as { data: string }).data}`,
      }];
    }
    return [];
  });
}

function GeneratedToolImage({ image, images, index }: {
  image: ImageLightboxItem;
  images: ImageLightboxItem[];
  index: number;
}) {
  const [preview, setPreview] = useState(false);
  // The gallery already belongs to this tool result. Do not duplicate large
  // image strings in DOM attributes and read them back on every click.
  return (
    <>
      <button
        type="button"
        className="message-attachment-image"
        role="listitem"
        onClick={() => setPreview(true)}
      >
        <img src={image.dataUrl} alt={image.name} />
      </button>
      {preview ? (
        <ImageLightbox
          images={images}
          initialIndex={index}
          onClose={() => setPreview(false)}
        />
      ) : null}
    </>
  );
}

/**
 * What a delegate did, nested under the `Task` call that spawned it.
 *
 * The rows are the delegate's context, not the parent's, so they are visibly
 * one level in and stay collapsed with the call. Only one level is possible: a
 * delegate has no `Task` tool of its own (ADR 0062).
 */
export const SubagentRunRows = memo(function SubagentRunRows({
  run,
  agentName,
  onCollapse,
  scrollable = true,
  variant = "inline",
  isActive,
}: {
  run: SubagentRun;
  isActive: boolean;
  agentName: string;
  onCollapse?: () => void;
  /** Side-panel mode lets the parent panel own the only scrollbar. */
  scrollable?: boolean;
  /** Dock headings label the region for accessibility; inline headings name the delegate. */
  variant?: "inline" | "dock";
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const showThinking = useAppStore(state => state.settings?.showThinking === true);
  const steps = useMemo(() => subagentProcessStepCount(run, isActive, showThinking), [run, isActive, showThinking]);
  if (run.items.length === 0 && !run.tasks?.length) return null;
  const dock = variant === "dock";
  return (
    <div className={dock ? "subagent-run is-dock" : "subagent-run"}>
      {onCollapse ? (
        <DisclosureCollapseRail
          label={t("chat.collapseDetails")}
          onCollapse={onCollapse}
        />
      ) : null}
      <div
        className={dock ? "sr-only" : "subagent-run-heading"}
        id={headingId}
      >
        {dock ? null : <IconBot size={13} aria-hidden />}
        <span>
          {dock
            ? t("chat.subagentProcess")
            : agentName
              ? t("chat.subagentWork", { agent: agentName })
              : t("chat.subagentWorkUnnamed")}
        </span>
        <span className="subagent-run-count">
          {t("chat.processingSteps", { count: steps })}
        </span>
      </div>
      <SubagentRunFollow
        headingId={headingId}
        run={run}
        isActive={isActive}
        scrollable={scrollable}
      />
    </div>
  );
});

/**
 * Nested follow-scroll for one expanded delegate (D302). Mounted only once
 * the run has rows, so the first layout pins to the latest output instead of
 * to an empty scroller.
 */
function SubagentRunFollow({
  headingId,
  run,
  scrollable = true,
  isActive,
}: {
  headingId: string;
  isActive: boolean;
  run: SubagentRun;
  scrollable?: boolean;
}) {
  const { t } = useTranslation();
  const parentDisclosureAnchor = useContext(DisclosureAnchorContext);
  const {
    scrollRef,
    contentRef,
    showJump,
    handleScroll,
    jumpToLatest,
    scheduleFollowScroll,
    disclosureAnchorNotifier,
  } = useFollowScroll();

  useLayoutEffect(() => {
    if (!scrollable) return;
    scheduleFollowScroll();
  }, [run, scheduleFollowScroll, scrollable]);

  return (
    <DisclosureAnchorContext.Provider value={scrollable ? disclosureAnchorNotifier : parentDisclosureAnchor}>
      <div className="subagent-run-follow">
        {/* The rows scroll inside the run rather than growing the transcript
          * (D271). Follow sticks to the latest output while pinned (D302).
          * Labelled and focusable so a keyboard reader can reach the scroll
          * area the pointer can already use. */}
        <div
          ref={scrollRef}
          data-scroll-owner="follow"
          className={`subagent-run-rows${scrollable ? "" : " is-panel-flow"}`}
          role="group"
          tabIndex={scrollable ? 0 : undefined}
          aria-labelledby={headingId}
          onScroll={scrollable ? handleScroll : undefined}
        >
          <div ref={contentRef}>
            <SubagentTranscript run={run} isActive={isActive} />
          </div>
        </div>
        {scrollable && showJump ? (
          <TooltipButton
            type="button"
            className="jump-latest-btn"
            ariaLabel={t("chat.scrollToBottom")}
            tooltip={t("chat.scrollToBottom")}
            onClick={jumpToLatest}
          >
            <IconArrowDown size={14} />
          </TooltipButton>
        ) : null}
      </div>
    </DisclosureAnchorContext.Provider>
  );
}

/** The task text sent to the delegate, shown as the conversation-like body. */
