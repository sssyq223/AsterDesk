import { instructionReviewRequired } from "../../../lib/tool-instruction-review";
import { formatElapsedDuration } from "../../../lib/elapsed-duration";
import { Fingerprint } from "lucide-react";
import { ActivityGroupView, ToolActionIcon, ProviderReconnectView, isToolRunning } from "@asterdesk/chat-ui/transcript";
import { SharedChatView } from "../../../lib/shared-chat-view";
import { memoryToolDisplay } from "../../../lib/memory-tool-display";
import { useDelegationStatuses } from "../../../hooks/use-delegation-statuses";
import {
  Fragment,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { subagentDisplayName } from "../../../lib/subagent-display";
import { transcriptToolSummary } from "../../../lib/tool-presentation";
import { getToolSummaryKey } from "../../../lib/tool-display";
import type {
  AgentActivity,
  AgentActivityAgent,
  ProposalKind,
} from "@asterdesk/shared";
import { PROVIDER_RETRY_MAX_RETRIES, providerReconnectState } from "@asterdesk/shared";
import type {
  AssistantActivityItem,
} from "../../../lib/assistant-turns";
import {
  messageThinking as thinkingText,
  subagentRunsEqual,
} from "../../../lib/assistant-turns";
import { assistantActivityKey } from "../../../lib/assistant-display-parts";
import { isTransientThinkingVisible } from "../../../lib/turn-process";
import {
  delegationRoster,
  delegationRosterOutcome,
  delegationRosterSummary,
  collectDelegationTimings,
  delegationTimingBounds,
  isDelegationActivityItem,
  hasDelegationHandle,
  interruptedWait,
  lifecycleKindOf,
  summarizeSubagentActivity,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../../lib/subagent-topology";
import {
  formatToolDuration,
  getBrowserToolAction,
  getBrowserToolTitle,
  getSessionTaskAction,
  getProcessToolAction,
  getBashTaskAction,
  getBrowserElementLabel,
  isDelegationStartTool,
  getToolAction,
  getToolSummary,
  getToolSummaryValue,
  type ToolAction,
} from "../../../lib/tool-display";
import { ReviewChangeCard } from "../../../components/ReviewChangeCard";
import {
  IconChevronRight,
  IconSearch,
  IconSparkles,
  IconContextCompaction,
  IconWifi,
  IconWorkflow,
} from "../../../components/icons";
import {
  TOOL_ACTION_KEYS,
  TOOL_RUNNING_KEYS,
  LIFECYCLE_LABEL_KEYS,
  LIFECYCLE_RUNNING_KEYS,
  DisclosureCollapseRail,
  useAutomaticDisclosure,
  ThinkingRow,
} from "./shared";
import { SubagentTopology } from "./SubagentDetail";
import { ToolRow } from "./ToolRow";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { useAppStore } from "../../../stores/app-store";
import { HostedSearchRow } from "./HostedSearchRow";
import { ThinkingPreview, latestThinkingPreviewLine } from "./ThinkingPreview";
import { ToolDetailSessionContext } from "../../../lib/tool-detail-session-context";
import {
  isRunningWriteMessage,
  LiveWriteLabel,
  usePendingWrite,
  useWritePreview,
  writeProgressPath,
  WriteProgressLines,
} from "./WriteProgress";

type Translate = (key: string, options?: Record<string, unknown>) => string;

type ActivityItem = AssistantActivityItem;

function mergeThinkingText(previous: string, next: string): string {
  const left = previous.trim();
  const right = next.trim();
  if (!left) return right;
  if (!right || right === left || right.startsWith(left)) return right || left;
  if (left.startsWith(right)) return left;
  return `${left}\n\n${right}`;
}

/** Native providers may emit one thinking message per delta. Render the run as
 * one disclosure while retaining the complete text for the latest-line label. */
export function aggregateThinkingItems(items: readonly ActivityItem[]): ActivityItem[] {
  const aggregated: ActivityItem[] = [];
  for (const item of items) {
    const previous = aggregated.at(-1);
    if (previous?.kind === "thinking" && item.kind === "thinking") {
      aggregated[aggregated.length - 1] = {
        ...item,
        message: {
          ...item.message,
          id: previous.message.id,
          thinking: mergeThinkingText(
            thinkingText(previous.message),
            thinkingText(item.message),
          ),
        },
      };
    } else {
      aggregated.push(item);
    }
  }
  return aggregated;
}

export function activityItemDetail(item: ActivityItem, t?: Translate): string {
  if (item.kind === "hostedSearch") return item.round.query ?? "";
  if (item.kind === "thinking") {
    // Latest thought line, so a collapsed header reads like a live ticker.
    return latestThinkingPreviewLine(thinkingText(item.message));
  }
  if (lifecycleKindOf(item.message)) {
    return delegationRosterSummary(delegationRoster(item.message),
      t ? (name) => subagentDisplayName(name, t) : undefined);
  }
  if (t && getToolAction(item.message.toolName) === "delegate" &&
      getToolSummaryKey(item.message.toolName, item.message.toolArgs) === "agent") {
    return subagentDisplayName(getToolSummaryValue(item.message.toolName, item.message.toolArgs), t);
  }
  if (getBrowserToolAction(item.message.toolName, item.message.toolArgs)) {
    if (getBrowserToolTitle(item.message.toolName, item.message.toolArgs)) return "";
    return getBrowserElementLabel(item.message.toolResult) ||
      getToolSummary(item.message.toolName, item.message.toolArgs);
  }
  return getToolAction(item.message.toolName) === "run"
    ? getToolSummaryValue(item.message.toolName, item.message.toolArgs)
    : transcriptToolSummary(item.message);
}

/** Empty provider thinking deltas should not create a visible disclosure group. */
export function hasRenderableActivity(items: readonly ActivityItem[]): boolean {
  return items.some(
    (item) => item.kind !== "thinking" || Boolean(activityItemDetail(item).trim()),
  );
}

/**
 * A collapsed batch summarizes the distinct tool actions it contains. The
 * first-seen order stays stable, so a mixed batch reads as "edited, ran"
 * instead of falling back to the generic "called tools" label.
 */
function toolBatchActions(items: readonly ActivityItem[]): ToolAction[] {
  const actions: ToolAction[] = [];
  const seen = new Set<ToolAction>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const action = getToolAction(item.message.toolName);
    if (seen.has(action)) continue;
    seen.add(action);
    actions.push(action);
  }
  return actions;
}
/**
 * Pick the action that speaks for a mixed batch.
 *
 * The most common action is the group's centre of gravity, so it leads. When
 * two actions tie after de-duplication of tools, the one that finished last
 * wins, because that is where the group actually ended.
 */
function dominantBatchMessage(items: readonly ActivityItem[]): ActivityItem["message"] | undefined {
  const counts = new Map<ToolAction, number>();
  let lastTool: ActivityItem["message"] | undefined;
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const action = getToolAction(item.message.toolName);
    counts.set(action, (counts.get(action) ?? 0) + 1);
    lastTool = item.message;
  }
  if (counts.size === 0) return lastTool;
  let bestAction: ToolAction | undefined;
  let bestCount = -1;
  for (const [action, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      bestAction = action;
    }
  }
  const tiedOnCount = [...counts.values()].filter((count) => count === bestCount).length > 1;
  // A batch with no clear majority is named by the tool that finished last.
  if (tiedOnCount && lastTool) return lastTool;
  let best: ActivityItem["message"] | undefined;
  for (const item of items) {
    if (item.kind !== "tool") continue;
    if (getToolAction(item.message.toolName) !== bestAction) continue;
    best = item.message;
  }
  return best ?? lastTool;
}
function activityToolLabel(message: ActivityItem["message"], running: boolean, t: Translate, showPurpose = true): string {
  if (instructionReviewRequired(message)) return t("chat.toolReviewRules");
  // A parent's live turn is not evidence that a completed tool is still running.
  running = running && isToolRunning(message);
  const lifecycle = lifecycleKindOf(message);
  if (lifecycle) return t(running ? LIFECYCLE_RUNNING_KEYS[lifecycle] : LIFECYCLE_LABEL_KEYS[lifecycle]);
  const memory = memoryToolDisplay(message, t);
  if (memory) return memory.label;
  const processAction = getProcessToolAction(message.toolName, message.toolArgs);
  if (processAction) return t(`chat.${running ? "processActionRunning" : "processAction"}.${processAction}`);
  const bashTaskAction = getBashTaskAction(message.toolName, message.toolArgs);
  if (bashTaskAction) return t(`chat.${running ? "bashTaskActionRunning" : "bashTaskAction"}.${bashTaskAction}`);
  const sessionAction = getSessionTaskAction(message.toolName, message.toolArgs);
  if (sessionAction) return t(`chat.${running ? "sessionTaskActionRunning" : "sessionTaskAction"}.${sessionAction}`);
  const browser = getBrowserToolAction(message.toolName, message.toolArgs);
  if (browser) return (showPurpose && getBrowserToolTitle(message.toolName, message.toolArgs)) ||
    t(`chat.${running ? "browserActionRunning" : "browserAction"}.${browser}`);
  const action = getToolAction(message.toolName);
  return t(running ? TOOL_RUNNING_KEYS[action] : TOOL_ACTION_KEYS[action]);
}

function toolBatchLabels(items: readonly ActivityItem[], running: boolean, t: Translate): string[] {
  return [...new Set(items.flatMap((item) => item.kind === "tool"
    ? [activityToolLabel(item.message, running, t, false)] : []))];
}

function waitingSubagentActionLabel(
  agent: AgentActivityAgent,
  t: Translate,
): string {
  if (agent.lastPhase === "thinking") return t("chat.thinking");
  if (agent.lastPhase === "waiting-model") return t("chat.waitingForModel");
  if (agent.lastToolName) {
    return t(TOOL_RUNNING_KEYS[getToolAction(agent.lastToolName)]);
  }
  return "";
}

/**
 * How one waiting delegate is doing right now, as a tone the row can paint.
 * `working` means the agent is producing something (thinking, calling a tool);
 * `waiting` means it is idle on the model. The distinction is the whole point of
 * showing a delegate status at all: a stalled agent and a busy one both read as
 * "waiting" in the sentence.
 */
type SubagentTone = "working" | "waiting";

function waitingSubagentTone(agent: AgentActivityAgent): SubagentTone {
  return agent.lastToolName || agent.lastPhase === "thinking" ? "working" : "waiting";
}

/**
 * The delegate list as a structure instead of a sentence.
 *
 * One flat string could only be split by commas and spaces, so the name and its
 * action shared a weight, an ink and a colour: three delegates read as one long
 * phrase and the separator did all the work. Keeping name and action apart lets
 * the row emphasise the name, mute the action and put a tone dot on each entry.
 */
type SubagentStatusEntry = {
  name: string;
  action: string;
  tone: SubagentTone;
};

type SubagentStatusParts = {
  base: string;
  entries: SubagentStatusEntry[];
};

/**
 * The delegate list as a structure, for one delegate as well as for several.
 *
 * A lone delegate used to fold its own name and action into `base` as a finished
 * sentence. That bought a shorter wording, but it also rendered the one shape
 * most turns actually show -- a single delegate -- without the name emphasis, the
 * muted action or the tone dot, so the row changed shape the moment a second
 * delegate arrived and changed back when one finished. The count phrase now
 * prefixes every row and each delegate is always an entry.
 */
function waitingSubagentsParts(
  activity: Extract<AgentActivity, { phase: "waiting-subagents" }>,
  t: Translate,
): SubagentStatusParts {
  const agents = activity.agents ?? [];
  return {
    base: t("chat.waitingForSubagents", {
      count: activity.subagentCount ?? agents.length,
    }),
    entries: agents.map((agent) => ({
      name: subagentDisplayName(agent.name, t),
      action: waitingSubagentActionLabel(agent, t),
      tone: waitingSubagentTone(agent),
    })),
  };
}

/** The same parts flattened for callers that only need accessible text. */
function waitingSubagentsLabel(
  activity: Extract<AgentActivity, { phase: "waiting-subagents" }>,
  t: Translate,
): string {
  const { base, entries } = waitingSubagentsParts(activity, t);
  if (entries.length === 0) return base;
  const details = entries
    .map((entry) => (entry.action ? `${entry.name} ${entry.action}` : entry.name))
    .join(", ");
  return `${base} · ${details}`;
}

const MODEL_RESPONSE_SLOW_AFTER_MS = 30_000;

/** One reconnect wording for both retry phases. The attempt that is waiting to
 * start and the attempt that is already running are one event to the reader,
 * so they must not render as two different sentences. */
function reconnectingLabel(attempt: number, t: Translate): string {
  return t("chat.retryingModel", {
    attempt,
    maxAttempts: PROVIDER_RETRY_MAX_RETRIES,
  });
}

export function runActivityLabel(
  activity: AgentActivity,
  t: Translate,
  now = Date.now(),
): string {
  switch (activity.phase) {
    case "starting":
      return t("chat.waitingForModel");
    case "waiting-model":
      return activity.retryAttempt !== undefined
        ? reconnectingLabel(activity.retryAttempt, t)
        : now - activity.since >= MODEL_RESPONSE_SLOW_AFTER_MS
          ? t("chat.modelResponseSlow")
          : t("chat.waitingForModel");
    case "preparing":
      return t("chat.preparingNextRequest");
    case "compacting": {
      const seconds = Math.max(0, Math.floor((now - activity.since) / 1000));
      // Mirror `chat.turnElapsed` so the checkpoint reads like every other
      // elapsed line instead of introducing a third phrasing.
      return t("chat.compactingContextElapsed", {
        time: formatElapsedDuration(seconds, t),
      });
    }
    case "recovering":
      return t("chat.recoveringTurn");
    case "retrying":
      return reconnectingLabel(activity.attempt, t);
    case "waiting-subagents":
      return waitingSubagentsLabel(activity, t);
  }
}

type ActivityGroupProps = {
  items: ActivityItem[];
  embedded?: boolean;
  isActive: boolean;
  /** Whether this group is the trailing live slot that owns pending write progress. */
  hostLiveWrite?: boolean;
  /** The containing assistant turn is still streaming. */
  turnActive?: boolean;
  /** The visible answer has started, so provider thinking is no longer live. */
  responseStarted?: boolean;
  runtimeActivity?: AgentActivity;
  endedAt?: string;
  /** Delegation statuses from the entire assistant turn (cross-activity-part). */
  turnDelegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  /** Delegation timings from the entire assistant turn (cross-activity-part). */
  turnDelegationTimings?: ReadonlyMap<string, SubagentTiming>;
};

/** Whether two activity items render identically, delegate rows included. */
export function activityItemsEqual(
  previous: ActivityItem,
  next: ActivityItem,
): boolean {
  if (previous.kind !== next.kind || previous.message !== next.message || previous.key !== next.key) {
    return false;
  }
  if (previous.kind === "tool" && next.kind === "tool") {
    return subagentRunsEqual(previous.delegate, next.delegate);
  }
  if (previous.kind === "hostedSearch" && next.kind === "hostedSearch") {
    return previous.round === next.round;
  }
  return true;
}

function activityGroupPropsEqual(
  previous: ActivityGroupProps,
  next: ActivityGroupProps,
) {
  if (
    previous.embedded !== next.embedded ||
    previous.isActive !== next.isActive ||
    previous.hostLiveWrite !== next.hostLiveWrite ||
    previous.turnActive !== next.turnActive ||
    previous.responseStarted !== next.responseStarted ||
    previous.endedAt !== next.endedAt ||
    previous.runtimeActivity !== next.runtimeActivity ||
    previous.items.length !== next.items.length
  ) {
    return false;
  }
  if (
    !previous.items.every((item, index) =>
      activityItemsEqual(item, next.items[index]),
    )
  ) {
    return false;
  }
  // Text updates rebuild the turn's delegation maps. Only Task groups consume
  // those maps; ordinary completed work must retain its render boundary.
  return (
    !previous.items.some(isDelegationActivityItem) ||
    (previous.turnDelegationStatuses === next.turnDelegationStatuses &&
      previous.turnDelegationTimings === next.turnDelegationTimings)
  );
}

export const ActivityGroup = memo(function ActivityGroup({
  items: rawItems,
  embedded = false,
  runtimeActivity,
  isActive,
  hostLiveWrite = isActive,
  turnActive = isActive,
  responseStarted = false,
  endedAt,
  turnDelegationStatuses,
  turnDelegationTimings,
}: ActivityGroupProps) {
  const { t } = useTranslation();
  const showThinking = useAppStore(state => state.settings?.showThinking === true);
  // Reasoning always stays in this group: it is what the live header reads to
  // say what the model is doing, and what the group body interleaves between
  // calls. The toggle only decides whether those rows get their own expandable
  // treatment inside the group -- never whether the reasoning text exists at
  // all. Blank frames are dropped in both modes.
  const items = useMemo(
    // Unsettled and interrupted waits are represented solely by the purple
    // runtime indicator: a Stop ends the wait that was holding the turn open,
    // and a row reporting that abort would read as an inquiry nobody made.
    // Keep settled waits, real Task topology, and unrelated tools in mixed batches.
    () => rawItems.filter(item =>
      !(item.kind === "tool" && lifecycleKindOf(item.message) === "wait" &&
        (interruptedWait(item.message) ||
          item.message.toolStatus === "running" ||
          (!item.message.toolStatus && item.message.status === "streaming" && !item.message.toolCompletedAt))) &&
      (item.kind !== "thinking" || Boolean(thinkingText(item.message).trim()))),
    [rawItems],
  );
  const detailsId = useId();
  const delegateItems = items.filter(isDelegationActivityItem);
  // One delegation reads the same as five: the card is how a delegation is
  // presented, not a treatment reserved for fan-out. A lone `Task` rendered as
  // an ordinary tool row hid the outcome, runtime and step count that the card
  // states outright, and made the same work look like two different features.
  const hasSubagentTopology = delegateItems.length > 0;
  // Refreshed Task snapshots and TaskWait/TaskList/TaskStop rows carry each
  // delegate's status. The turn-level map shares lifecycle evidence across
  // activity parts, independently of whether the parent turn is still live.
  const paneSessionId = useContext(ToolDetailSessionContext);
  const detailSessionId = useAppStore((state) =>
    paneSessionId === null ? state.activeSessionId : paneSessionId,
  );
  const delegationStatuses = useDelegationStatuses(items, detailSessionId, turnDelegationStatuses);
  const delegationTimings =
    turnDelegationTimings ?? collectDelegationTimings(items);
  const subagentSummary = summarizeSubagentActivity(
    delegateItems,
    delegationStatuses,
  );
  // Parent tools after a Task fan-out live in a later activity part (D319), so
  // A live activity keeps its latest status in the header/preview, but must
  // stay folded while new rows arrive. Automatic opening made every appended
  // tool call push the transcript and hid the latest status among details.
  const topologyLive = hasSubagentTopology && subagentSummary.running > 0;
  // The outer turn flag can briefly lag behind the newest activity event. Use
  // the message lifecycle as a second source of truth so a collapsed group
  // shows the current tool/thinking line instead of its completed summary.
  // Once the projected trailing answer has started, the provider may leave the
  // preceding reasoning row in `streaming` until its later message_end frame.
  // That stale flag must stop driving the thinking summary, while a genuinely
  // running tool or delegate in the same group must remain live and continue to
  // receive progress updates.
  const toolIsLive = items.some(
    (item) => item.kind === "tool" && isToolRunning(item.message),
  );
  // A provider can keep the same assistant snapshot in `streaming` while it
  // has already started emitting answer text. `isTransientThinkingVisible`
  // deliberately checks both lifecycle and empty answer content, so the old
  // thinking row stops being a live ticker at the first answer delta instead
  // of waiting for the delayed `message_end` frame.
  const thinkingIsLive = items.some(
    (item) =>
      item.kind === "thinking" &&
      isTransientThinkingVisible(item.message, turnActive, responseStarted),
  );
  const hostedSearchIsLive = items.some(
    (item) =>
      item.kind === "hostedSearch" && item.message.status === "streaming",
  );
  const thinkingHasAnswerText = items.some(
    (item) =>
      item.kind === "thinking" && Boolean(item.message.content.trim()),
  );
  const live =
    topologyLive ||
    toolIsLive ||
    hostedSearchIsLive ||
    thinkingIsLive ||
    (!responseStarted && isActive && !thinkingHasAnswerText &&
      !items.some((item) => item.kind === "tool"));
  // A call can finish before the next one starts and before any answer text:
  // the turn is still working. The header keeps naming the call that just
  // finished instead of collapsing to the settled batch summary, which is only
  // honest once the answer began or the turn ended.
  const awaitingNextStep = isActive && !responseStarted;
  const searchTarget = useContext(TranscriptSearchContext);
  const revealRequest = searchTarget && items.some((item) => item.message.id === searchTarget.messageId)
    ? searchTarget.requestId : undefined;
  const {
    open,
    toggle: toggleDisclosure,
    collapse: collapseDisclosure,
    claim: claimDisclosure,
    titleRef,
  } = useAutomaticDisclosure(false, revealRequest);
  const [now, setNow] = useState(Date.now);
  const [finishedAt, setFinishedAt] = useState<number | null>(null);
  const wasActiveRef = useRef(live);
  const messages = items.map((item) => item.message);
  const renderedItems = useMemo(() => aggregateThinkingItems(items), [items]);
  const hasRenderableContent = hasRenderableActivity(renderedItems);
  const topologyTiming = hasSubagentTopology
    ? delegationTimingBounds(delegateItems, delegationTimings)
    : null;
  const startedAt =
    topologyTiming?.startedAt ??
    (Date.parse(messages[0]?.createdAt || "") || now);
  const fallbackEnd =
    Math.max(
      startedAt,
      ...messages.map(
        (message) =>
          Date.parse(message.toolCompletedAt || "") ||
          (Date.parse(message.createdAt) || startedAt) +
            (message.toolDurationMs || 0),
      ),
    );
  const completedAt =
    topologyTiming?.completedAt ??
    (Date.parse(endedAt || "") ||
      finishedAt ||
      (wasActiveRef.current ? now : fallbackEnd));
  const elapsedSeconds = Math.max(
    0,
    Math.floor(((live ? now : completedAt) - startedAt) / 1000),
  );
  const elapsed = formatToolDuration(elapsedSeconds);
  const lastItem = renderedItems[renderedItems.length - 1];
  const latestTool = [...renderedItems].reverse().find((item) => item.kind === "tool");
  // Completion order can differ from append order. Only pending tools own
  // the live header; completed actions join the summary after the batch ends.
  const runningTools = [...renderedItems].reverse().filter(
    (item) => item.kind === "tool" && isToolRunning(item.message),
  );
  const liveLatestTool = runningTools[0] ?? latestTool;
  // Only the trailing live tool group owns the live write ticker; settled groups
  // above newer assistant prose keep their own completed summary.
  const liveWriteSessionId =
    hostLiveWrite && turnActive && !hasSubagentTopology ? detailSessionId : undefined;
  const pendingWrite = usePendingWrite(liveWriteSessionId);
  const runningWrite = liveWriteSessionId
    ? runningTools.find((item) => isRunningWriteMessage(item.message))
    : undefined;
  const writeCall = pendingWrite ?? runningWrite?.message;
  const liveWritePreview = useWritePreview(liveWriteSessionId, writeCall?.toolCallId);
  const liveWritePath = liveWritePreview?.path ??
    (writeCall ? writeProgressPath(writeCall.toolArgs) : undefined);
  const liveWrite = liveWriteSessionId && writeCall && liveWritePreview
    ? { lines: liveWritePreview.lines, path: liveWritePath, toolName: writeCall.toolName }
    : undefined;
  const onlyThinking = items.every((item) => item.kind === "thinking");
  // Do not use the merged thinking item for the live label. Providers can emit
  // adjacent thinking messages; showing the accumulated text makes two
  // separate thoughts run together on one line. The live row represents only
  // the latest thought, while the completed process remains collapsed.
  const latestThinking = [...items].reverse().find((item) => item.kind === "thinking");
  const thinkingLiveDetail = latestThinking ? activityItemDetail(latestThinking) : "";
  const currentToolRunning = runningTools.length > 0;
  const batchActions = toolBatchActions(renderedItems);
  const hasMixedToolActions = batchActions.length > 1;
  // A `Task` call the runtime rejected never spawned a delegate at all, so this
  // group is not a subagent card: the collapsed row names the failure instead
  // of reading like a delegation that took place.
  const rejectedDelegation = !hasSubagentTopology && renderedItems.some(
    (item) => item.kind === "tool" &&
      isDelegationStartTool(item.message.toolName) &&
      !isToolRunning(item.message) && !hasDelegationHandle(item.message),
  );
  let label: string;
  if (hasSubagentTopology) {
    label = t(
      live
        ? "chat.subagentsWorking"
        : subagentSummary.issues > 0
          ? "chat.subagentsFinishedWithIssues"
          : subagentSummary.warnings > 0
            ? "chat.subagentsFinishedWithWarnings"
            : "chat.subagentsFinished",
      { count: subagentSummary.total },
    );
  } else if (currentToolRunning) {
    label = runningTools.map(item => [
      activityToolLabel(item.message, true, t),
      activityItemDetail(item, t),
    ].filter(Boolean).join(" · ")).join("、");
  } else if (live && lastItem?.kind === "thinking") {
    label = thinkingLiveDetail;
  } else if (!onlyThinking && !hasSubagentTopology) {
    const actionLabels = toolBatchLabels(renderedItems, live, t);
    label = actionLabels.length
      ? actionLabels.join("、")
      : t(live ? "chat.toolBatchRunning" : "chat.toolBatchCompleted");
  } else {
    label = onlyThinking
      ? (isActive ? "正在思考" : "已思考")
      : t("chat.processedFor", { time: elapsed });
  }
  if (!hasSubagentTopology) {
    const currentMemory = runningTools.length === 1 ? memoryToolDisplay(runningTools[0].message, t) : null;
    if (live && currentMemory) {
      label = [currentMemory.label, currentMemory.summary].filter(Boolean).join(" · ");
    } else if (!live && renderedItems.some((item) => item.kind === "tool" && memoryToolDisplay(item.message, t))) {
      label = toolBatchLabels(renderedItems, false, t).join("、");
    }
  }
  // While a batch is live, the collapsed header is a live ticker: show the
  // current thinking/tool operation. Once the batch settles, switch back to
  // the compact completed-action summary.
  const headerLabel = rejectedDelegation
    ? t("chat.subagentCallFailed")
    : !live && !open && !hasSubagentTopology && !onlyThinking && batchActions.length > 0
      && !renderedItems.some((item) => item.kind === "tool" && memoryToolDisplay(item.message, t))
      ? toolBatchLabels(renderedItems, false, t).join("、")
      : label;
  const memoryIcon = live
    ? !!liveLatestTool && !!memoryToolDisplay(liveLatestTool.message, t)
    : renderedItems.some(item => item.kind === "tool") && renderedItems.every(item => item.kind === "tool" && !!memoryToolDisplay(item.message, t));
  const liveLatestIcon = liveLatestTool ? (
    <ToolActionIcon tool={liveLatestTool.message} />
  ) : lastItem?.kind === "hostedSearch" ? (
    <IconSearch size={14} />
  ) : null;
  const headerIcon = liveWrite && writeCall ? (
    <ToolActionIcon tool={writeCall} />
  ) : !hasSubagentTopology && memoryIcon ? (
    <Fingerprint size={15} aria-hidden />
  ) : hasSubagentTopology ? (
    <IconWorkflow size={15} />
  ) : (live || awaitingNextStep) && liveLatestIcon ? (
    liveLatestIcon
  ) : hasMixedToolActions ? (
    <ToolActionIcon tool={dominantBatchMessage(renderedItems)} />
  ) : latestTool ? (
    <ToolActionIcon tool={latestTool.message} />
  ) : lastItem?.kind === "hostedSearch" ? (
    <IconSearch size={14} />
  ) : (
    <IconSparkles size={14} />
  );
  const hideThinkingHeaderIcon = !liveWrite && live && !currentToolRunning && lastItem?.kind === "thinking";

  useEffect(() => {
    if (wasActiveRef.current && !live) setFinishedAt(Date.now());
    wasActiveRef.current = live;
    if (!live || (embedded && !hasSubagentTopology)) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [live, embedded, hasSubagentTopology]);

  if (!hasRenderableContent) return null;
  // A thought-only run is one transcript step, never a disclosure of its own.
  // Rendering it through the group chrome put the live text inside the 34px
  // activity header, so it sat lower than the prose and the reconnect row.
  // Off: it is a transient latest-line ticker that shares the prose baseline and
  // leave no block behind once the answer starts. On: it is a plain thinking
  // row, the same tool-row shape every other call in the turn uses.
  if (onlyThinking) {
    const thoughts = renderedItems.filter(
      (item) => item.kind === "thinking" && Boolean(thinkingText(item.message).trim()),
    );
    if (!thoughts.length) return null;
    if (showThinking) {
      return (
        <>
          {thoughts.map((item) => (
            <ThinkingRow key={assistantActivityKey(item)} message={item.message}
              streaming={isTransientThinkingVisible(item.message, turnActive, responseStarted)}
              // Same live contract as a thought row inside a tool group: print
              // while it streams, fold back into the completed label afterwards.
              autoOpen={isTransientThinkingVisible(item.message, turnActive, responseStarted)}
              onUserInteraction={claimDisclosure} />
          ))}
        </>
      );
    }
    if (liveWrite) {
      return (
        <div className="tool-activity-group active is-tool-running">
          <div className="tool-activity-header" role="status">
            <span className="tool-activity-icon" aria-hidden>
              {headerIcon}
            </span>
            <LiveWriteLabel path={liveWrite.path} toolName={liveWrite.toolName} />
            <WriteProgressLines lines={liveWrite.lines} />
          </div>
        </div>
      );
    }
    const liveThought = thoughts
      .filter((item) =>
        isTransientThinkingVisible(item.message, turnActive, responseStarted),
      )
      .map((item) => thinkingText(item.message).trim())
      .filter(Boolean)
      .join("\n\n");
    return liveThought ? (
      <div className="tool-activity-thinking-inline" role="note"><ThinkingPreview source={latestThinkingPreviewLine(liveThought)} /></div>
    ) : null;
  }
  // Off: reasoning is a live ticker, never a durable row. It is shown only while
  // the model is actually thinking and the answer has not started, so a settled
  // thought is not archived next to completed calls. On: each thought keeps its
  // own expandable row and the toggle never changes whether the text exists.
  const transientThinking = showThinking
    ? ""
    : renderedItems
        .filter(
          (item) =>
            item.kind === "thinking" &&
            isTransientThinkingVisible(item.message, turnActive, responseStarted),
        )
        .map((item) => thinkingText(item.message).trim())
        .filter(Boolean)
        .join("\n\n");
  const renderActivityItems = () => {
    let renderedTopology = false;
    return renderedItems.map((item) => {
      if (item.kind === "thinking") {
        if (!showThinking) return null;
        return <ThinkingRow key={assistantActivityKey(item)} message={item.message}
          streaming={isTransientThinkingVisible(item.message, turnActive, responseStarted)}
          autoOpen={isTransientThinkingVisible(item.message, turnActive, responseStarted)}
          onUserInteraction={claimDisclosure} />;
      }
      if (hasSubagentTopology && isDelegationActivityItem(item)) {
        if (renderedTopology) return null;
        renderedTopology = true;
        return (
          <SubagentTopology
            key="subagent-topology"
            items={delegateItems}
            delegationStatuses={delegationStatuses}
            delegationTimings={delegationTimings}
            onUserInteraction={claimDisclosure}
          />
        );
      }
      return item.kind === "tool" ? (
        <Fragment key={item.message.id}>
          <ToolRow
            message={item.message}
            onUserInteraction={claimDisclosure}
            {...(item.delegate ? { delegate: item.delegate } : {})}
          />
          <ReviewChangeCard message={item.message} />
        </Fragment>
      ) : (
        <HostedSearchRow
          key={`hosted-search-${item.message.id}-${item.round.id}`}
          round={item.round}
          streaming={live && item.message.status === "streaming"}
          onUserInteraction={claimDisclosure}
        />
      );
    });
  };
  return <ActivityGroupView className={`tool-activity-group ${hasSubagentTopology ? "has-subagents" : ""} ${open ? "open" : ""} ${live ? "active" : ""}${currentToolRunning || liveWrite ? " is-tool-running" : ""}${runtimeActivity ? ` phase-${runtimeActivity.phase}` : ""}`}
    open={open} titleRef={titleRef} detailsId={detailsId} onToggle={toggleDisclosure}
    header={<>
            <span className={`tool-activity-icon${hasMixedToolActions ? " mixed" : ""}${
              hideThinkingHeaderIcon ? " is-hidden" : ""
            }`} aria-hidden>
              {headerIcon}
            </span>
            {liveWrite ? (
              <LiveWriteLabel path={liveWrite.path} toolName={liveWrite.toolName} />
            ) : live && !currentToolRunning && lastItem?.kind === "thinking" ? (
              <span className="tool-activity-label running"><ThinkingPreview source={headerLabel} /></span>
            ) : <SharedChatView kind="activity" label={headerLabel} running={currentToolRunning || hostedSearchIsLive || topologyLive} />}
            {hasSubagentTopology ? (
              <span className="subagent-activity-metrics">
                {!live ? <>
                  <span className="transcript-meta-separator" aria-hidden>·</span>
                  {subagentSummary.finished}/{subagentSummary.total}
                </> : null}
                <span className="transcript-meta-separator" aria-hidden>·</span>
                {elapsed}
              </span>
            ) : null}
            <span className="tool-activity-caret" aria-hidden>
              <IconChevronRight size={12} />
            </span>
            {liveWrite ? <WriteProgressLines lines={liveWrite.lines} /> : null}
    </>}>
                {!live ? <DisclosureCollapseRail label={t("chat.collapseDetails")} onCollapse={collapseDisclosure} /> : null}
                {renderActivityItems()}
                {/* The live thinking ticker is the newest activity in the turn, so
                    it belongs after every rendered call, not above them: hoisted
                    here it read as the oldest step and pushed the real tools down
                    as soon as the group was expanded. */}
                {transientThinking ? (
                  <div className="tool-activity-thinking-inline" role="note"><ThinkingPreview source={latestThinkingPreviewLine(transientThinking)} /></div>
                ) : null}
  </ActivityGroupView>;
}, activityGroupPropsEqual);

/** Keep the transcript responsive while the model waits for its first event. */
export function WorkingIndicator({ startedAt }: { startedAt?: number } = {}) {
  const { t } = useTranslation();
  const [elapsed, setElapsed] = useState(0);
  const startedAtRef = useRef(startedAt ?? Date.now());

  useEffect(() => {
    startedAtRef.current = startedAt ?? Date.now();
    const updateElapsed = () => {
      setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  return (
    <div
      className="working-indicator"
      data-testid="working-indicator"
      role="status"
      aria-live="polite"
    >
      <span className="working-indicator-mark" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="working-indicator-label">{t("chat.running")}</span>
      {elapsed > 0 ? (
        <span className="working-elapsed" aria-hidden="true">
          {formatToolDuration(elapsed)}
        </span>
      ) : null}
    </div>
  );
}

/**
 * One waiting delegate: name, then its action, with a tone dot.
 *
 * The dot is inside the label span rather than beside it. As its own flex item
 * it had no text to take a baseline from, so `align-items: baseline` aligned its
 * bottom margin edge instead — which is why the action text sat high against the
 * dot. Inside the span it rides the text baseline like the rest of the line.
 */
function SubagentStatusLabel({
  parts,
  fallback,
}: {
  parts: SubagentStatusParts;
  fallback: string;
}) {
  if (parts.entries.length === 0) {
    return <span className="working-indicator-label">{fallback}</span>;
  }
  return (
    <span className="working-indicator-label subagent-status-label">
      <span className="subagent-status-base">{parts.base}</span>
      {parts.entries.map((entry, index) => (
        <span
          className="subagent-status-entry"
          key={`${entry.name}-${entry.action}-${index}`}
          data-tone={entry.tone}
        >
          <span className="subagent-status-name">{entry.name}</span>
          {entry.action ? (
            <span className="subagent-status-action">{entry.action}</span>
          ) : null}
        </span>
      ))}
    </span>
  );
}

export function RunActivityIndicator({ activity: inputActivity }: { activity: AgentActivity }) {
  const activity = inputActivity.phase === "starting"
    ? { ...inputActivity, phase: "waiting-model" as const }
    : inputActivity;
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  const retryNow = useAppStore((state) => state.retryNow);

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activity.since]);

  const elapsed = formatToolDuration(
    Math.max(0, Math.floor((now - activity.since) / 1000)),
  );
  const label = runActivityLabel(activity, t as Translate, now);
  const retrying = activity.phase === "retrying";
  const retryRequest = providerReconnectState(activity) !== undefined;
  const retryError = activity.phase === "retrying" ? activity.error : undefined;
  const retryErrorSummary = retryError
    ? (() => {
        const key = `errors.${retryError.code}`;
        const localized = t(key);
        return localized === key ? t("chat.responseFailed") : localized;
      })()
    : undefined;
  const retryLabel = retryError
    ? `${label}: ${retryErrorSummary}: ${retryError.message}`
    : label;
  const retryDetails = retryError && [
    retryErrorSummary,
    [retryError.code, retryError.networkCode,
      retryError.providerStatus !== undefined ? `HTTP ${retryError.providerStatus}` : null,
    ].filter(Boolean).join(" · "),
    retryError.message,
  ].join("\n");
  const labelContent = retryError ? (
    <span
      className="run-activity-retry-reason"
      tabIndex={0}
      title={retryDetails}
      aria-label={retryDetails}
    >
      <span className="working-indicator-label">{retryLabel}</span>
    </span>
  ) : activity.phase === "waiting-subagents" ? (
    <SubagentStatusLabel parts={waitingSubagentsParts(activity, t as Translate)} fallback={label} />
  ) : (
    <span className={`working-indicator-label${activity.phase === "compacting" ? " compaction-running-label" : ""}`}>{label}</span>
  );

  if (activity.phase === "waiting-model" && !retryRequest) return <ProviderReconnectView phase="waiting-model" label={labelContent} elapsedLabel={elapsed} retryElapsed={false} />;

  if (retryRequest) return <ProviderReconnectView phase={activity.phase} label={labelContent}
    elapsedLabel={t("chat.retryingElapsed", { elapsed })}
    actions={retrying ? <button type="button" className="run-activity-retry-now copy-btn" onClick={() => void retryNow()}>{t("chat.retryNow")}</button> : undefined} />;

  return (
    <div
      className="working-indicator run-activity-indicator"
      data-phase={activity.phase}
      data-testid="run-activity-indicator"
      role="status"
      aria-live="polite"
    >
      {activity.phase === "compacting" ? (
        <span className="working-indicator-phase-icon" aria-hidden="true">
          <IconContextCompaction size={15} />
        </span>
      ) : activity.phase === "waiting-model" || retrying ? (
        <span className="working-indicator-phase-icon" aria-hidden="true">
          <IconWifi size={14} />
        </span>
      ) : (
        <span className="working-indicator-mark" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
      )}
      {labelContent}
      {retrying ? (
        <button
          type="button"
          className="run-activity-retry-now copy-btn"
          onClick={() => void retryNow()}
        >
          {t("chat.retryNow")}
        </button>
      ) : retryRequest ? null : (
        <span className="working-elapsed" aria-hidden="true">
          {elapsed}
        </span>
      )}
      {retryRequest ? (
        <span className="working-elapsed run-activity-retry-elapsed">
          {t("chat.retryingElapsed", { elapsed })}
        </span>
      ) : null}
    </div>
  );
}

export function PlanningIndicator({ kind }: { kind: ProposalKind }) {
  const { t } = useTranslation();
  return (
    <div
      className="planning-state-indicator"
      role="status"
      aria-live="polite"
      data-kind={kind}
      data-testid="planning-indicator"
    >
      <span className="working-indicator-mark" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span>{t(`${kind}.planning`)}</span>
    </div>
  );
}
