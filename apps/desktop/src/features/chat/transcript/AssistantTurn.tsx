import { CompactionSummaryReader } from "./CompactionSummaryReader";
import { VoiceMessageBubble } from "./VoiceMessageBubble";
import { formatElapsedDuration } from "../../../lib/elapsed-duration";
import { formatChatTimestamp } from "../../../lib/chat-timestamps";
import { AssistantWorkLinks } from "../../../components/AssistantWorkLinks";
import { AssistantWaitingBubble } from "./AssistantWaitingBubble";
import { isDecisionMessage } from "../../../lib/decision-record";
import { DecisionQuoteEntry } from "../../../components/DecisionQuoteEntry";
import { ToolDetailSessionContext } from "../../../lib/tool-detail-session-context";
import { assistantVisibleParts, splitDecisionMessages } from "./assistant-visible-parts";
import { shouldShowAssistantWaitingBubble } from "./assistant-bubbles";
import { AssistantTimeMarker, WorkVisibilityContext } from "./AssistantTimeMarker";
import {
  Fragment,
  memo,
  useMemo,
  useRef,
  useEffect,
  useLayoutEffect,
  useState,
  useContext,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  AgentActivity,
  ContextCompactionMark,
  UiMessage,
} from "@asterdesk/shared";
import { formatCompactTokenCount, isTaskProgressEnabled } from "@asterdesk/shared";
import {
  assistantTurnContent,
  assistantTurnMessages,
  assistantTurnResponseDuration,
  assistantTurnResponseGenerationTokens,
  assistantTurnUsage,
  reuseReadonlyMap,
  subagentRunsEqual,
  type AssistantTurnEntry,
  type AssistantTurnPart,
  type TranscriptEntry,
} from "../../../lib/assistant-turns";
import {
  collectDelegationStatuses,
  collectDelegationTimings,
  isDelegationActivityItem,
} from "../../../lib/subagent-topology";
import {
  projectTurnProcess,
  isFailedAssistantPart,
  projectThinkingVisibility,
  processPartHasVisibleContent,
  resolveThinkingDisplayMode,
  shouldGroupTurnProcess,
  turnProcessStepCount,
} from "../../../lib/turn-process";
import { useAppStore } from "../../../stores/app-store";
import { ChatTimestamp } from "../../../components/ChatTimestamp";
import { IconBranch, IconChat, IconClose, IconContextCompaction, IconReview } from "../../../components/icons";
import { portalOverlay, TooltipButton } from "../../../components/ui";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import {
  AssistantErrorMessage,
  CopyButton,
  MessageMeta,
} from "./shared";
import { activityItemsEqual, hasRenderableActivity, ActivityGroup } from "./ActivityGroup";
import { PendingWriteActivityRow } from "./WriteProgress";
import { HostUiSlots } from "../HostUiSlots";
import { MessageRow } from "./MessageRow";
import { assistantTurnMenuItems } from "./menu-items";
import {
  useChatTextActions,
  useTranscriptMenu,
} from "./TranscriptMenu";
import { TurnProcess } from "./TurnProcess";
import { AssistantPresentationContext } from "../../../lib/assistant-presentation";
import {
  AssistantMemorySavedTags,
  AssistantQuickReplyBar,
  AssistantReactionWrap,
  AssistantReminderBubbleActions,
} from "./AssistantBubbleExtras";

import { StreamingAssistantMessage } from "./StreamingAssistantMessage";
import { TaskProgressHistory } from "../task-progress/TaskProgressHistory";
import { terminalProgressHistory, withoutProgressTools } from "../task-progress/model";

type AssistantTurnProps = {
  entry: AssistantTurnEntry;
  isActive: boolean;
  isLatestSettledTurn?: boolean;
  currentProgressTaskId: string | undefined;
  runtimeActivity?: AgentActivity;
  hideProcessHeader?: boolean;
  runtimePhase?: ReactNode;
  processPhase?: ReactNode;
};

// Collapsed tool groups and intermediate replies can contain hundreds of rows. Mount each
// when first revealed, then retain the subtree and its disclosure state.
function FoldedProcessStep({ visible, message, children }: {
  visible: boolean;
  message?: UiMessage;
  children: () => ReactNode;
}) {
  const wasShown = useRef(false);
  useLayoutEffect(() => {
    if (visible) wasShown.current = true;
  }, [visible]);
  return <div className="turn-process-step" hidden={!visible} inert={!visible}>
    {visible || wasShown.current ? children() : message ? <span data-message-id={message.id}>{message.content}</span> : null}
  </div>;
}

type AssistantSelection = { selectedText: string; selectedTextOccurrence?: number };

function selectedTextWithin(root: HTMLElement | null): AssistantSelection | undefined {
  if (!root || typeof window === "undefined") return undefined;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return undefined;
  // Reading the anchor/focus nodes is more reliable than only checking the
  // range ancestor: Chromium can promote a short selection to a higher
  // ancestor while focus moves to the action button.
  if (!root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) {
    return undefined;
  }
  const raw = selection.toString();
  const selectedText = raw.trim().slice(0, 1000);
  if (!selectedText) return undefined;
  const range = selection.getRangeAt(0);
  const bubble = root.querySelector<HTMLElement>(".message-bubble") ?? root;
  if (!bubble.contains(range.commonAncestorContainer)) return { selectedText };
  // Range and textContent both concatenate text nodes, including inline Markdown.
  const prefix = document.createRange();
  prefix.selectNodeContents(bubble);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length + raw.length - raw.trimStart().length;
  const content = bubble.textContent ?? "";
  if (!content.startsWith(selectedText, start)) return { selectedText };
  let selectedTextOccurrence = 0;
  for (let pos = content.indexOf(selectedText); pos >= 0 && pos < start; pos = content.indexOf(selectedText, pos + 1)) {
    selectedTextOccurrence += 1;
  }
  return { selectedText, selectedTextOccurrence };
}

let lastAssistantSelection: { root: HTMLElement; text: AssistantSelection } | null = null;

function rememberAssistantSelection(root: HTMLElement | null): AssistantSelection | undefined {
  const selected = selectedTextWithin(root);
  if (selected && root) lastAssistantSelection = { root, text: selected };
  return selected ?? (root && lastAssistantSelection?.root === root
    ? lastAssistantSelection.text
    : undefined);
}

function assistantTurnPropsEqual(
  previous: AssistantTurnProps,
  next: AssistantTurnProps,
) {
  if (
    previous.isActive !== next.isActive ||
    previous.isLatestSettledTurn !== next.isLatestSettledTurn ||
    previous.currentProgressTaskId !== next.currentProgressTaskId ||
    previous.runtimeActivity !== next.runtimeActivity ||
    previous.hideProcessHeader !== next.hideProcessHeader ||
    previous.runtimePhase !== next.runtimePhase ||
    previous.processPhase !== next.processPhase ||
    previous.entry.anchorId !== next.entry.anchorId ||
    previous.entry.requestId !== next.entry.requestId ||
    previous.entry.startedAt !== next.entry.startedAt ||
    previous.entry.parts.length !== next.entry.parts.length
  ) {
    return false;
  }
  return previous.entry.parts.every((part, index) => {
    const nextPart = next.entry.parts[index];
    if (part.kind !== nextPart.kind) return false;
    if (part.kind === "message" && nextPart.kind === "message") {
      return part.message === nextPart.message;
    }
    if (part.kind === "activity" && nextPart.kind === "activity") {
      return (
        part.endedAt === nextPart.endedAt &&
        part.items.length === nextPart.items.length &&
        part.items.every((item, itemIndex) =>
          activityItemsEqual(item, nextPart.items[itemIndex]),
        )
      );
    }
    if (part.kind === "compaction" && nextPart.kind === "compaction") {
      return compactionMarksEqual(part.mark, nextPart.mark);
    }
    return false;
  });
}


export function compactionMarksEqual(
  previous: ContextCompactionMark,
  next: ContextCompactionMark,
): boolean {
  return (
    previous.id === next.id &&
    previous.phase === next.phase && previous.attempt === next.attempt &&
    previous.summary === next.summary &&
    previous.throughMessageId === next.throughMessageId &&
    previous.generation === next.generation &&
    previous.summaryTokens === next.summaryTokens &&
    previous.summarized === next.summarized &&
    previous.fallback === next.fallback
  );
}

/** Compare the data that can change a transcript row's rendered output. */
export function transcriptEntryEqual(
  previous: TranscriptEntry,
  next: TranscriptEntry,
): boolean {
  if (previous === next) return true;
  if (previous.kind !== next.kind) return false;
  if (previous.kind === "message" && next.kind === "message") {
    return previous.message === next.message;
  }
  if (previous.kind === "assistant-error" && next.kind === "assistant-error") {
    return previous.message === next.message;
  }
  if (previous.kind === "compaction" && next.kind === "compaction") {
    return compactionMarksEqual(previous.mark, next.mark);
  }
  if (previous.kind === "assistant-turn" && next.kind === "assistant-turn") {
    return assistantTurnPropsEqual(
      { entry: previous, isActive: false, currentProgressTaskId: undefined },
      { entry: next, isActive: false, currentProgressTaskId: undefined },
    );
  }
  return false;
}

export function TranscriptEntryView({
  entry,
  isRunning,
  isActive,
  isLatestSettledTurn,
  runtimeActivity,
  hideProcessHeader,
  runtimePhase,
  processPhase,
  currentProgressTaskId,
}: {
  entry: TranscriptEntry;
  isRunning: boolean;
  isActive: boolean;
  isLatestSettledTurn?: boolean;
  currentProgressTaskId: string | undefined;
  runtimeActivity?: AgentActivity;
  hideProcessHeader?: boolean;
  runtimePhase?: ReactNode;
  processPhase?: ReactNode;
}) {
  if (entry.kind === "assistant-error") {
    return (
      <div
        className="message-row assistant assistant-error-row"
        data-minimap-id={entry.message.id}
        data-message-id={entry.message.id}
        data-row-role="assistant"
        role="article"
      >
        <div className="message-col">
          <div className="message-line assistant-turn-line">
            <div className="message-bubble assistant-turn-fragment">
              <AssistantErrorMessage message={entry.message} />
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (entry.kind === "assistant-turn") {
    return (
      <AssistantTurn
        entry={entry}
        isActive={isActive}
        isLatestSettledTurn={isLatestSettledTurn}
        currentProgressTaskId={currentProgressTaskId}
        runtimeActivity={runtimeActivity}
        hideProcessHeader={hideProcessHeader}
        runtimePhase={runtimePhase}
        processPhase={processPhase}
      />
    );
  }
  if (entry.kind === "compaction") {
    return <CompactionRow mark={entry.mark} />;
  }
  return <MessageRow message={entry.message} isRunning={isRunning} />;
}

export function transcriptEntryKey(entry: TranscriptEntry): string {
  if (entry.kind === "compaction") return entry.mark.id;
  if (entry.kind === "assistant-turn") return entry.id;
  if (entry.kind === "assistant-error") return `error:${entry.message.id}`;
  return entry.message.id;
}

// Cache the settled elements on status-only renders while keeping them in
// the same sibling list as the tail. A row's parent and key survive a send.
export function useSettledTranscriptRows(entries: TranscriptEntry[], isRunning: boolean, currentProgressTaskId: string | undefined) {
  return useMemo(() => entries.map(entry => (
    <TranscriptRow key={`row:${transcriptEntryKey(entry)}`} entry={entry}
      isRunning={entry.kind === "message" && isRunning} isActive={false} currentProgressTaskId={currentProgressTaskId} />
  )), [entries, isRunning, currentProgressTaskId]);
}

export const TranscriptRow = memo(function TranscriptRow({
  entry,
  isRunning,
  isActive,
  isLatestSettledTurn,
  runtimeActivity,
  hideProcessHeader,
  runtimePhase,
  processPhase,
  currentProgressTaskId,
}: {
  entry: TranscriptEntry;
  isRunning: boolean;
  isActive: boolean;
  isLatestSettledTurn?: boolean;
  currentProgressTaskId: string | undefined;
  runtimeActivity?: AgentActivity;
  hideProcessHeader?: boolean;
  runtimePhase?: ReactNode;
  processPhase?: ReactNode;
}) {
  return (
    <TranscriptEntryView
      key={transcriptEntryKey(entry)}
      entry={entry}
      isRunning={isRunning}
      isActive={isActive}
      isLatestSettledTurn={isLatestSettledTurn}
      currentProgressTaskId={currentProgressTaskId}
      runtimeActivity={runtimeActivity}
      hideProcessHeader={hideProcessHeader}
      runtimePhase={runtimePhase}
      processPhase={processPhase}
    />
  );
}, (previous, next) =>
  previous.isRunning === next.isRunning &&
  previous.isActive === next.isActive &&
  previous.isLatestSettledTurn === next.isLatestSettledTurn &&
  previous.currentProgressTaskId === next.currentProgressTaskId &&
  previous.runtimeActivity === next.runtimeActivity &&
  previous.hideProcessHeader === next.hideProcessHeader &&
  previous.runtimePhase === next.runtimePhase &&
  previous.processPhase === next.processPhase &&
  transcriptEntryEqual(previous.entry, next.entry)
);

export const AssistantTurn = memo(function AssistantTurn({
  entry,
  isActive,
  isLatestSettledTurn: _isLatestSettledTurn = false,
  currentProgressTaskId,
  runtimeActivity,
  hideProcessHeader = false,
  runtimePhase,
  processPhase,
}: AssistantTurnProps) {
  const assistant = useContext(AssistantPresentationContext);
  const onWorkVisibility = useContext(WorkVisibilityContext);
  const paneSessionId = useContext(ToolDetailSessionContext);
  const decisionSessionId = useAppStore(state => paneSessionId === null ? state.activeSessionId : paneSessionId);
  const { t, i18n } = useTranslation();
  const liveBubbleMotionRef = useRef<boolean | null>(null);
  if (isActive) {
    liveBubbleMotionRef.current = true;
  } else if (liveBubbleMotionRef.current === null) {
    const newestCreated = entry.parts.reduce((latest, part) => {
      if (part.kind !== "message") return latest;
      const ts = Date.parse(part.message.createdAt ?? "");
      return Number.isFinite(ts) && ts > latest ? ts : latest;
    }, 0);
    liveBubbleMotionRef.current = newestCreated > 0 && Date.now() - newestCreated < 4_000;
  }
  const openTranscriptMenu = useTranscriptMenu();
  const { copyText, selectText } = useChatTextActions();
  const retryAssistantMessage = useAppStore((s) => s.retryAssistantMessage);
  const forkAssistantMessage = useAppStore((s) => s.forkAssistantMessage);
  const forkPending = useAppStore((s) => Boolean(decisionSessionId && s.pendingForkSessionIds[decisionSessionId]));
  const openSideAskPanel = useAppStore((s) => s.openSideAskPanel);
  const sideAskSelectionRef = useRef<AssistantSelection | undefined>(undefined);
  const assistantRowRef = useRef<HTMLDivElement | null>(null);
  const hadLiveTurnProcessRef = useRef(false);
  if (isActive) hadLiveTurnProcessRef.current = true;
  const messages = assistantTurnMessages(entry);
  const content = assistantTurnContent(entry);
  const actionMessage = [...messages]
    .reverse()
    .find((message) => (message.content || "").trim());

  useEffect(() => {
    const capture = () => {
      const selected = rememberAssistantSelection(assistantRowRef.current);
      if (selected) sideAskSelectionRef.current = selected;
    };
    document.addEventListener("selectionchange", capture);
    return () => document.removeEventListener("selectionchange", capture);
  }, []);
  const metaMessage = [...messages]
    .reverse()
    .find(
      (message) =>
        message.modelId ||
        message.usage ||
        message.responseDurationMs ||
        message.responseOutputTokens,
    );
  const latestUsageMessage = [...messages]
    .reverse()
    .find((message) => message.usage);
  const usage = assistantTurnUsage(entry);
  const responseDurationMs = assistantTurnResponseDuration(entry);
  const responseGenerationTokens = assistantTurnResponseGenerationTokens(entry);
  const modelId = metaMessage?.modelId ?? latestUsageMessage?.modelId;
  const hasError = messages.some((message) => Boolean(message.error) || message.status === "error" || message.status === "aborted");
  const complete =
    !isActive && !hasError && Boolean(content) && Boolean(actionMessage);
  const settledReply = complete && !messages.some((message) => message.status === "streaming");
  const metaActions = !assistant && !isActive && actionMessage ? (
    <div className="message-meta-actions">
      {settledReply && <HostUiSlots slot="assistantAction" position="left" />}
      <ChatTimestamp value={actionMessage?.createdAt} kind="assistant" className="message-action-timestamp" />
      {complete ? (
        <>
          <CopyButton text={content} label={t("chat.copy")} />
          <TooltipButton
            className="copy-btn icon"
            tooltip={t(forkPending ? "chat.forkPending" : "chat.forkResponse")}
            ariaLabel={t(forkPending ? "chat.forkPending" : "chat.forkResponse")}
            disabled={forkPending}
            aria-busy={forkPending}
            onClick={() => void forkAssistantMessage(actionMessage!.id)}
          >
            <IconBranch size={13} />
          </TooltipButton>
          <TooltipButton
            className="copy-btn icon"
            tooltip={t("chat.sideAsk")}
            ariaLabel={t("chat.sideAsk")}
            onPointerDown={(event) => {
              // PointerDown runs before the browser collapses the text
              // selection; keep this as the earliest capture path.
              sideAskSelectionRef.current = rememberAssistantSelection(
                event.currentTarget.closest<HTMLElement>(".message-row"),
              );
            }}
            onMouseDown={(event) => {
              sideAskSelectionRef.current = rememberAssistantSelection(
                event.currentTarget.closest<HTMLElement>(".message-row"),
              );
            }}
            onClick={(event) => {
              openSideAskPanel(
                actionMessage!.id,
                sideAskSelectionRef.current ??
                  rememberAssistantSelection(event.currentTarget.closest<HTMLElement>(".message-row")),
              );
            }}
          >
            <IconChat size={13} />
          </TooltipButton>
          <TooltipButton
            className="copy-btn icon"
            tooltip={t("chat.retry")}
            ariaLabel={t("chat.retry")}
            onClick={() => void retryAssistantMessage(actionMessage!.id)}
          >
            <IconReview size={13} />
          </TooltipButton>
        </>
      ) : null}
      {settledReply && <HostUiSlots slot="assistantAction" position="right" />}
    </div>
  ) : null;
  const streaming =
    isActive && messages.some((message) => message.status === "streaming");
  /*
    The turn owns the menu for its whole subtree, the answer rows it renders
    included: Regenerate and Branch act on the turn's answer message, so a menu
    owned by a single message part could not offer them honestly.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (assistant) return;
    // The native/context menu interaction clears the browser selection before
    // its action item is clicked. Capture the selected phrase now, while the
    // right-click event still carries the original range.
    const contextSelectedText = rememberAssistantSelection(event.currentTarget);
    openTranscriptMenu(event, {
      label: t("chat.messageMenu"),
      items: assistantTurnMenuItems({
        t,
        answer: content,
        selectTarget:
          [
            ...event.currentTarget.querySelectorAll<HTMLElement>(
              ".message-bubble",
            ),
          ].at(-1) ?? null,
        complete: complete && Boolean(actionMessage),
        actions: { copyText, selectText },
        onRegenerate: () => {
          if (actionMessage) void retryAssistantMessage(actionMessage.id);
        },
        onBranch: () => {
          if (actionMessage) void forkAssistantMessage(actionMessage.id);
        },
        onSideAsk: () => {
          if (actionMessage) {
            openSideAskPanel(
              actionMessage.id,
              contextSelectedText ?? sideAskSelectionRef.current ?? rememberAssistantSelection(event.currentTarget),
            );
          }
        },
      }),
    });
  };

  // Collect delegation statuses across ALL activity parts of this turn so that
  // a TaskWait in one part can inform the Task cards in a different part.
  const turnAllActivityItems = useMemo(
    () =>
      entry.parts.flatMap((part) =>
        part.kind === "activity" ? part.items : [],
      ),
    [entry.parts],
  );
  // Delegates are session-owned: Task snapshots and lifecycle rows remain the
  // status source after the parent finishes or the user stops its turn.
  const rawDelegationStatuses = useMemo(
    () =>
      collectDelegationStatuses(turnAllActivityItems, {
        turnLive: isActive,
      }),
    [turnAllActivityItems, isActive],
  );
  const rawDelegationTimings = useMemo(
    () => collectDelegationTimings(turnAllActivityItems),
    [turnAllActivityItems],
  );
  const statusesRef = useRef(rawDelegationStatuses);
  const timingsRef = useRef(rawDelegationTimings);
  const turnDelegationStatuses = reuseReadonlyMap(
    statusesRef.current,
    rawDelegationStatuses,
  );
  const turnDelegationTimings = reuseReadonlyMap(
    timingsRef.current,
    rawDelegationTimings,
    (left, right) =>
      left.startedAt === right.startedAt && left.completedAt === right.completedAt,
  );
  statusesRef.current = turnDelegationStatuses;
  timingsRef.current = turnDelegationTimings;
  const thinkingDisplayMode = useAppStore((state) =>
    resolveThinkingDisplayMode(state.settings?.thinkingDisplayMode),
  );
  const showThinking = useAppStore(state => state.settings?.showThinking === true);
  const progressEnabled = useAppStore(state => isTaskProgressEnabled(state.plugins, state.workspace?.path));
  const groupProcess = shouldGroupTurnProcess(thinkingDisplayMode);
  // Keep the trailing assistant answer outside the collapsible process for
  // both live and settled turns. Reconnect status changes must never move the
  // same text between a hidden process body and the answer lane.
  // Background preparation can remain pending until the next request. Retire
  // its clock with the owning turn without claiming the checkpoint was installed.
  const displayParts = withoutProgressTools(isActive ? entry.parts : entry.parts.filter(
    part => part.kind !== "compaction" || part.mark.phase !== "running",
  ));
  // Regular sessions render tool rows inside the collapsible process; the
  // personal-assistant lane already lifts terminal question rows itself.
  const processParts = assistant ? displayParts : splitDecisionMessages(displayParts);
  const taskProgressMessages = useMemo(() => entry.parts.flatMap(part =>
    part.kind === "activity" ? part.items.map(item => item.message) : [],
  ), [entry.parts]);
  const hasTaskProgressHistory = progressEnabled && terminalProgressHistory(taskProgressMessages, currentProgressTaskId).length > 0;
  const { process: rawProcess, responses, trailingMessages } = projectTurnProcess({ ...entry, parts: processParts });
  const process = projectThinkingVisibility(rawProcess, showThinking);
  const responseStarted = responses.some((part) =>
    Boolean(part.message.content.trim()),
  );
  const processStepCount = turnProcessStepCount(
    process.filter((part) =>
      part.kind !== "message" || part.message.role !== "user",
    ),
    thinkingDisplayMode,
    isActive,
    responseStarted,
    showThinking,
  );
  // A provider may replace the thinking snapshot with the first answer delta.
  // Keep the aggregate header count observed earlier in this same turn so the
  // clock does not lose its “· N steps” suffix at that boundary.
  const observedStepCountRef = useRef(0);
  const observedThinkingVisibility = useRef(showThinking);
  if (observedThinkingVisibility.current !== showThinking) {
    observedThinkingVisibility.current = showThinking;
    observedStepCountRef.current = 0;
  }
  if (isActive) {
    observedStepCountRef.current = Math.max(
      observedStepCountRef.current,
      processStepCount,
    );
  }
  const stableStepCount = Math.max(
    processStepCount,
    observedStepCountRef.current,
  );
  const processHasVisibleWork = process.some(processPartHasVisibleContent) ||
    messages.some(message => Boolean(message.error));
  const hasCompletedResponse = responses.some(
    (part) =>
      Boolean(part.message.content.trim()) &&
      part.message.status !== "streaming" &&
      part.message.status !== "aborted" &&
      part.message.status !== "error" &&
      !part.message.error,
  );
  // Stopping or failing before a final answer must not make the work the user
  // was just reading disappear. Only a completed conclusion earns the normal
  // settled-process collapse.
  const preserveUnfinishedProcess = !isActive && !hasCompletedResponse;
  const activePart = isActive
    ? [...process].reverse().find((part) => part.kind === "activity")
    : undefined;
  // A pending write only belongs inside an existing activity group when that
  // group is actually the live tail of the turn (no prose after it). When
  // assistant text follows an earlier tool batch, the upcoming write starts a
  // new activity group below that text, so render its live row there instead.
  // A streaming assistant placeholder can follow the last visible tool.
  const tailProcessPart = !responseStarted ? process.findLast(processPartHasVisibleContent) : undefined;
  const tailWriteActivityPart =
    isActive &&
    tailProcessPart?.kind === "activity" &&
    !tailProcessPart.items.some(item => isDecisionMessage(item.message)) &&
    hasRenderableActivity(tailProcessPart.items) &&
    !tailProcessPart.items.some(isDelegationActivityItem) &&
    !(showThinking && tailProcessPart.items.every((item) => item.kind === "thinking"))
      ? tailProcessPart
      : undefined;

  const renderPart = (part: AssistantTurnPart) =>
    part.kind === "compaction" ? (
      <CompactionRow key={part.mark.id} mark={part.mark} />
    ) : part.kind === "activity" && part.items.length === 1 && isDecisionMessage(part.items[0].message) ? (
      <Fragment key={`decision:${decisionSessionId ?? "hidden"}:${part.items[0].message.id}`}>
        <AssistantTimeMarker messageId={part.items[0].message.id} />
        <DecisionQuoteEntry sessionId={decisionSessionId} source={part.items[0].message} />
      </Fragment>
    ) : part.kind === "activity" &&
      !hasRenderableActivity(part.items)
      ? null
      : part.kind === "activity" ? (
      <Fragment key={`activity-${part.items[0].message.id}`}>
        <ActivityGroup
          embedded
          items={part.items}
          endedAt={part.endedAt}
          isActive={part === activePart}
          hostLiveWrite={part === tailWriteActivityPart}
          turnActive={isActive}
          responseStarted={responseStarted}
          turnDelegationStatuses={turnDelegationStatuses}
          turnDelegationTimings={turnDelegationTimings}
        />
      </Fragment>
    ) : part.message.role === "user" ? (
      <MessageRow key={part.message.id} message={part.message} isRunning={isActive} />
    ) : (
      <StreamingAssistantMessage
        key={part.message.id}
        message={part.message}
        isActive={isActive}
      />
    );

  return (
    <div
      className={`message-row assistant assistant-turn${streaming ? " streaming" : ""}`}
      ref={assistantRowRef}
      data-minimap-id={entry.anchorId}
      data-turn-settled={!isActive ? "true" : undefined}
      data-row-role="assistant"
      onMouseUp={(event) => {
        // Keep a snapshot before the user clicks the SideAsk action. Clicking
        // a button can collapse the browser selection before its click handler
        // runs, which previously made SideAsk fall back to the whole reply.
        const selected = rememberAssistantSelection(event.currentTarget);
        if (selected) sideAskSelectionRef.current = selected;
      }}
      onContextMenu={onContextMenu}
      role="article"
      aria-label={t("chat.assistantMessage")}
    >
      <div className="message-col">
        {/* Change marker: live process rows and the runtime phase stay under
            one assistant turn so retry/output reconciliation cannot reparent
            the timing lane or shrink the transcript between snapshots. */}
        {assistant ? (
          <>
          <TaskProgressHistory parts={entry.parts} currentTaskId={currentProgressTaskId} />
          <div className="assistant-chat-replies">
            {(() => {
              const visibleParts = assistantVisibleParts(displayParts, { active: isActive });
              const animateBubble = Boolean(liveBubbleMotionRef.current);
              const showWaitingBubble = shouldShowAssistantWaitingBubble(displayParts, {
                isActive,
                hasAnchor: Boolean(entry.anchorId),
              });
              return (
                <>
                  {visibleParts.map((part) => part.kind === "error" ? (
                    <div key={part.id} className="assistant-chat-error" role="status" tabIndex={0} data-assistant-execution={entry.requestId ?? entry.id}>{part.text}</div>
                  ) : part.kind === "work-link" ? (
                    <Fragment key={`work:${part.link.messageId}`}>
                      <AssistantTimeMarker messageId={part.messageId} />
                      <AssistantWorkLinks links={[part.link]} onVisibility={onWorkVisibility} />
                    </Fragment>
                  ) : part.kind === "decision" ? (
                    <Fragment key={`decision:${decisionSessionId ?? "hidden"}:${part.message.id}`}>
                      <AssistantTimeMarker messageId={part.message.id} />
                      <DecisionQuoteEntry sessionId={decisionSessionId} source={part.message} />
                    </Fragment>
                  ) : part.kind === "voice" ? (
                    <Fragment key={`voice:${part.message.id}`}><AssistantTimeMarker messageId={part.message.id} /><VoiceMessageBubble messageId={part.message.id} sessionId={decisionSessionId} voice={part.voice} /></Fragment>
                  ) : part.message.role === "user" ? (
                    <MessageRow key={part.message.id} message={part.message} isRunning={isActive} />
                  ) : (() => {
                    const hoverTitle = formatChatTimestamp(part.message.createdAt, i18n?.resolvedLanguage ?? i18n?.language)?.full;
                    const reactionDisabled = isActive || part.message.status === "streaming";
                    const lastTextPart = [...visibleParts].reverse().find(item => item.kind === "message" && item.message.role !== "user");
                    const isFinalBubble = Boolean(_isLatestSettledTurn && !reactionDisabled && lastTextPart?.kind === "message" && lastTextPart.message.id === part.message.id);
                    return (
                      <Fragment key={part.message.id}>
                        <AssistantTimeMarker messageId={part.message.id} />
                        <AssistantReactionWrap messageId={part.message.id} sessionId={decisionSessionId} content={part.message.content} disabled={reactionDisabled}>
                          <div
                            className="assistant-chat-bubble"
                            title={hoverTitle}
                            tabIndex={0}
                            data-bubble-enter={animateBubble ? "true" : undefined}
                            data-assistant-quote-id={part.message.id}
                            data-assistant-execution={entry.requestId ?? entry.id}
                          >
                            <StreamingAssistantMessage message={part.message} isActive={isActive} />
                          </div>
                        </AssistantReactionWrap>
                        {!reactionDisabled ? (
                          <>
                            <AssistantReminderBubbleActions
                              messageId={part.message.id}
                              content={part.message.content}
                            />
                            {isFinalBubble ? (
                              <AssistantQuickReplyBar
                                messageId={part.message.id}
                                content={part.message.content}
                              />
                            ) : null}
                          </>
                        ) : null}
                      </Fragment>
                    );
                  })())}
                  {showWaitingBubble ? <AssistantWaitingBubble /> : null}
                  {!isActive ? (
                    <AssistantMemorySavedTags sessionId={decisionSessionId} parts={entry.parts} />
                  ) : null}
                </>
              );
            })()}
          </div>
          </>
        ) : groupProcess && (processHasVisibleWork || hasTaskProgressHistory || isActive || hadLiveTurnProcessRef.current) ? (
          <>
            <TurnProcess processParts={process} turnParts={progressEnabled ? entry.parts : displayParts} isActive={isActive}
              turnKey={entry.requestId ? `request:${entry.requestId}` : `turn:${entry.id}`}
              requestId={entry.requestId} startedAt={entry.startedAt}
              thinkingDisplayMode={thinkingDisplayMode} responseStarted={responseStarted} showThinking={showThinking}
              stepCountOverride={stableStepCount}
              showHeader={!isActive || !hideProcessHeader}
              hasTaskProgressHistory={hasTaskProgressHistory} processPhase={processPhase}>
              {(open) => <>{process.map((part, index) => {
                const key = part.kind === "message"
                  ? part.message.id
                  : part.kind === "compaction"
                    ? part.mark.id
                    : `activity-${part.items[0].message.id}-${index}`;
                const userMessage = part.kind === "message" && part.message.role === "user";
                // Keep every already-rendered live process part mounted while
                // the turn is active. Restricting this to `activePart` made a
                // reconnect or the next tool hide the previous tool row, which
                // shrank the transcript and let the browser clamp the scroll
                // position downward. The process body remains collapsed; these
                // are stable headers/visible rows, not a disclosure expansion.
                const hasVisibleMessage =
                  part.kind === "message" &&
                  Boolean(
                    (part.message.content || "").trim() ||
                      (part.message.thinking || "").trim() ||
                      part.message.error,
                  );
                // Persistence does not imply visibility: checkpoints keep their
                // chronological position, but fold with the turn's process once
                // the turn settles. While the turn is still running the row stays
                // visible even when the duration disclosure is collapsed, so the
                // progress anchor tracks the work instead of disappearing.
                const showStep = part.kind === "compaction"
                  ? isActive || open
                  : open || isFailedAssistantPart(part) ||
                    ((isActive || preserveUnfinishedProcess) &&
                      (part.kind === "activity" || hasVisibleMessage));
                return userMessage
                  ? renderPart(part)
                  : part.kind === "compaction"
                    ? <div className="turn-process-step" key={key} hidden={!showStep} inert={!showStep}>{renderPart(part)}</div>
                    : <FoldedProcessStep key={key} visible={showStep} message={part.kind === "message" ? part.message : undefined}>
                      {() => renderPart(part)}
                    </FoldedProcessStep>;
              })}<div className="turn-process-step" hidden={!open} inert={!open}>
                <TaskProgressHistory parts={entry.parts} currentTaskId={currentProgressTaskId} />
              </div></>}
            </TurnProcess>
            {responses.map(renderPart)}
            {isActive && !tailWriteActivityPart ? (
              <PendingWriteActivityRow sessionId={decisionSessionId} />
            ) : null}
          </>
        ) : (
          <>
            <TaskProgressHistory parts={entry.parts} currentTaskId={currentProgressTaskId} />
            {projectThinkingVisibility(processParts, showThinking).map(renderPart)}
            {isActive && !tailWriteActivityPart ? (
              <PendingWriteActivityRow sessionId={decisionSessionId} />
            ) : null}
          </>
        )}
        {!assistant && !isActive && (metaMessage || complete || metaActions) ? (
          <MessageMeta
            modelId={metaMessage?.modelId}
            providerId={metaMessage?.providerId}
            usage={usage}
            responseDurationMs={responseDurationMs}
            responseGenerationTokens={responseGenerationTokens}
            actions={metaActions}
          />
        ) : null}
        {!assistant && groupProcess && (processHasVisibleWork || hasTaskProgressHistory || isActive || hadLiveTurnProcessRef.current)
          ? trailingMessages.map(renderPart)
          : null}
        {/* Waiting describes the next output, after all existing turn content.
            The process disclosure excludes trailing prose and steering, so it
            cannot own this slot without placing the wait above newer rows. */}
        {!assistant && isActive && runtimePhase ? (
          <div className="transcript-runtime-phase" data-turn-tail-phase="true" aria-live="polite">
            {runtimePhase}
          </div>
        ) : null}
      </div>
    </div>
  );
}, assistantTurnPropsEqual);

/**
 * The transcript trace of one compaction, matching Codex's `ContextCompaction`
 * turn item: a divider that says the earlier turns above it are now a summary.
 * It carries no actions — nothing about a persisted checkpoint is undoable.
 */
export function CompactionRow({ mark }: { mark: ContextCompactionMark }) {
  const { t } = useTranslation();
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [, refreshClock] = useState(0);
  const startedAt = mark.startedAt ? Date.parse(mark.startedAt) : Number.NaN;
  const timed = mark.phase === "running" && Number.isFinite(startedAt);
  useEffect(() => {
    if (!timed) return;
    const timer = window.setInterval(() => refreshClock(tick => tick + 1), 1000);
    return () => window.clearInterval(timer);
  }, [timed, startedAt, mark.id, mark.attempt]);
  const label = mark.phase === "running" ? timed
    ? t("chat.compactingContextElapsed", {
        time: formatElapsedDuration(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)), t),
      })
    : t("chat.compactionRowRunning")
    : mark.phase === "failed" ? t("chat.compactionRowFailed")
    : mark.phase === "interrupted" ? t("chat.compactionRowInterrupted")
    : mark.manual ? t("chat.compactionRowManual")
    : t("chat.compactionRow", { times: mark.generation });
  const detail = mark.phase ? t("chat.compactionRowAttempt", { count: mark.attempt ?? 1 }) : mark.fallback
    ? t("chat.compactionRowSummaryFailed")
    : mark.summarized
      ? t("chat.compactionRowSummary", {
          tokens: formatCompactTokenCount(mark.summaryTokens),
        })
      : t("chat.compactionRowNoSummary");
  const accessibleLabel = `${label} · ${detail}`;
  const rowContent = (
    <>
      <span className="transcript-compaction-icon" aria-hidden>
        <IconContextCompaction size={15} />
      </span>
      <span className={`transcript-compaction-copy transcript-compaction-label${mark.phase === "running" ? " compaction-running-label" : ""}`}>
        {label}
      </span>
      <span className="transcript-compaction-copy transcript-compaction-detail">
        {detail}
      </span>
    </>
  );
  return (
    <>
      <button
        type="button"
        className="transcript-compaction-row transcript-compaction-row-button"
        data-compaction-id={mark.id}
        aria-label={accessibleLabel}
        title={accessibleLabel}
        disabled={!mark.summary}
        onClick={() => setSummaryOpen(true)}
      >
        {rowContent}
      </button>
      {summaryOpen ? (
        <CompactionSummaryDialog
          mark={mark}
          label={label}
          detail={detail}
          onClose={() => setSummaryOpen(false)}
        />
      ) : null}
    </>
  );
}

function CompactionSummaryDialog({
  mark,
  label,
  detail,
  onClose,
}: {
  mark: ContextCompactionMark;
  label: string;
  detail: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  // Native WebContentsViews are composited above renderer content. Register
  // this dialog as a blocking overlay so the work-panel surface is hidden
  // while the summary is readable.
  useBlockingOverlay();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return portalOverlay(
    <div
      className="transcript-compaction-dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="transcript-compaction-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`compaction-title-${mark.id}`}
      >
        <header className="transcript-compaction-dialog-head">
          <h2 id={`compaction-title-${mark.id}`}>{label}</h2>
          <button
            type="button"
            className="transcript-compaction-dialog-close"
            aria-label={t("common.close")}
            onClick={onClose}
          >
            <IconClose size={16} />
          </button>
        </header>
        <div className="transcript-compaction-dialog-summary">
          {mark.fallback ? (
            <div className="transcript-compaction-dialog-notice">{detail}</div>
          ) : null}
          {mark.summary ? <CompactionSummaryReader source={mark.summary} /> : null}
        </div>
      </section>
    </div>,
  );
}
