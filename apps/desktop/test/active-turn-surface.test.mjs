import { readStoreSource, readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [store, transcript, messagesStyles, chatShellStyles, proseStyles, en, zh] =
  await Promise.all([
    readStoreSource(),
    readTranscriptSource(),
    read("../../../packages/chat-ui/src/messages.css"),
    read("../src/styles/chat-shell.css"),
    read("../../../packages/chat-ui/src/prose.css"),
    read("../../../packages/i18n/src/locales/en/index.ts"),
    read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
  ]);

test("active turns show immediate and phase-specific feedback without a progress card", () => {
  assert.match(transcript, /function WorkingIndicator\(/);
  assert.match(transcript, /data-testid="working-indicator"/);
  assert.match(transcript, /role="status"/);
  assert.match(transcript, /className="working-indicator-mark" aria-hidden="true"/);
  assert.match(transcript, /className="working-indicator-label"/);
  assert.match(transcript, /function RunActivityIndicator\(/);
  assert.match(transcript, /data-testid="run-activity-indicator"/);
  assert.doesNotMatch(transcript, /tool-activity-current|currentStatus|activityItemStatus/);
  assert.match(transcript, /waiting-model/);
  assert.match(transcript, /waitingForSubagents/);
  // A suspended wait must survive an activity row: after a fan-out the Task
  // group is the newest content, and hiding the phase row there left the
  // user with no visible sign that the parent was waiting (D352 follow-up).
  assert.match(
    transcript,
    /specializedActivity\?\.phase === "waiting-subagents"/,
  );
  // One builder feeds one delegate and several alike. A lone delegate used to
  // fold its own name and action into `base` as a finished sentence, which dropped
  // the tone dot and the name emphasis until a second delegate arrived.
  assert.match(transcript, /function waitingSubagentsParts\(/);
  assert.doesNotMatch(transcript, /waitingForSubagentNamed/);
  assert.doesNotMatch(transcript, /agents\.length === 1/);
  assert.doesNotMatch(transcript, /startingTurn/);
  assert.match(transcript, /preparingNextRequest/);
  assert.match(transcript, /compactingContext/);
  assert.match(transcript, /recoveringTurn/);
  assert.match(transcript, /retryingModel/);
  assert.match(transcript, /function runActivityLabel\(/);
  assert.match(transcript, /activity\.error/);
  assert.match(transcript, /run-activity-error-popover message-error/);
  assert.match(transcript, /role="tooltip"/);
  assert.match(transcript, /aria-describedby=\{retryErrorDetailsId\}/);
  assert.match(transcript, /state\.agentStatuses\[sessionId\]\?\.activity/);
  assert.match(transcript, /const specializedActivity = requestOwnsRuntime \? agentActivity : undefined/);
  assert.match(transcript, /!hasSpecializedActivity/);
  assert.match(transcript, /const showPendingTurn = transcriptRunning && lastEntry\?\.kind !== "assistant-turn"/);
  assert.match(transcript, /<TurnProcessLabel[\s\S]*?timing=/);
  assert.doesNotMatch(transcript, /\{showWorking \? <WorkingIndicator \/> : null\}/);
  assert.match(transcript, /function PlanningIndicator\(/);
  assert.match(transcript, /data-testid="planning-indicator"/);
  assert.match(transcript, /const showPlanning =/);
  assert.match(transcript, /showPlanning[\s\S]*?<PlanningIndicator kind=\{planningKind\} \/>/);
  assert.match(
    transcript,
    /planningState === "planning"[\s\S]*!activeToolGroup[\s\S]*!assistantIsAnswering/,
  );
  const planningBlock =
    transcript.match(/function PlanningIndicator\([\s\S]*?\r?\n\}/)?.[0] ?? "";
  assert.match(planningBlock, /working-indicator-mark/);
  assert.doesNotMatch(planningBlock, /IconListChecks|IconTarget/);
  assert.match(messagesStyles, /\.planning-state-indicator\s*\{/);
  assert.match(
    messagesStyles,
    /\.planning-state-indicator[\s\S]*?animation:\s*planning-state-in/,
  );
  assert.match(
    messagesStyles,
    /\.planning-state-indicator \.working-indicator-mark > span\s*\{[\s\S]*?background:\s*var\(--ds-purple\)/,
  );
  assert.doesNotMatch(transcript, /AgentProgressTimeline|agent-progress/);
  assert.match(transcript, /<PermissionCard/);
  assert.doesNotMatch(store, /AgentProgress|agentProgress|updateAgentProgress/);
  assert.match(messagesStyles, /\.working-indicator\s*\{/);
  assert.doesNotMatch(messagesStyles, /\.tool-activity-current/);
  assert.match(messagesStyles, /\.working-indicator-mark\s*\{/);
  assert.match(messagesStyles, /\.run-activity-indicator\[data-phase="waiting-model"\]/);
  assert.match(transcript, /const runtimeStatusLane =[\s\S]*?hasAssistantTail/);
  assert.match(transcript, /className="transcript-runtime-status"/);
  assert.match(chatShellStyles, /\.transcript-runtime-phase > :is\(\.run-activity-indicator, \.planning-state-indicator\)/);
  assert.doesNotMatch(chatShellStyles, /transcript-runtime-reconnect/);
  assert.match(messagesStyles, /\.run-activity-indicator\[data-phase="compacting"\]/);
  assert.match(messagesStyles, /\.run-activity-indicator\[data-phase="recovering"\]/);
  assert.match(messagesStyles, /\.run-activity-indicator\[data-phase="retrying"\]/);
  assert.match(messagesStyles, /\.run-activity-error-popover\.message-error/);
  assert.match(
    messagesStyles,
    /\.run-activity-error-popover\.message-error \{[\s\S]*?background:\s*color-mix\(in oklab,\s*var\(--ds-error\)[^;]*var\(--ds-bg-elevated-opaque\)/,
  );
  assert.match(
    messagesStyles,
    /\.run-activity-retry-reason:hover[\s\S]*\.run-activity-error-popover/,
  );
  assert.match(messagesStyles, /\.run-activity-indicator\[data-phase="waiting-subagents"\]/);
  assert.match(messagesStyles, /\.working-indicator-mark > span\s*\{[\s\S]*?animation:\s*working-indicator-dot\s+1s/);
  assert.doesNotMatch(proseStyles, /\.working-indicator\s*\{|\.shimmer-text\s*\{/);
  assert.doesNotMatch(messagesStyles, /\.shimmer-text\s*\{|animation:\s*shimmer\b/);
  assert.match(
    messagesStyles,
    /\.tool-activity-label\.running,\s*\.tool-row-name\.running\s*\{[\s\S]*?color:\s*var\(--chat-tool-meta-ink/,
  );
  assert.doesNotMatch(
    en,
    /progressUnderstanding|progressWorking|progressChecking|progressFinalizing|progressWaiting/,
  );
  assert.doesNotMatch(
    zh,
    /progressUnderstanding|progressWorking|progressChecking|progressFinalizing|progressWaiting/,
  );
  for (const catalog of [en, zh]) {
    assert.match(catalog, /waitingForModel:/);
    assert.doesNotMatch(catalog, /startingTurn:/);
    assert.match(catalog, /preparingNextRequest:/);
    assert.match(catalog, /compactingContext:/);
    assert.match(catalog, /recoveringTurn:/);
    assert.match(catalog, /retryingModel:/);
    // One reconnect wording: the retired key must not come back per phase.
    assert.doesNotMatch(catalog, /waitingForModelRetrying/);
    // The lone-delegate sentence is retired with the second rendering path.
    assert.doesNotMatch(catalog, /waitingForSubagentNamed/);
    assert.match(catalog, /waitingForSubagents_one:/);
    assert.match(catalog, /waitingForSubagents_other:/);
  }
  assert.match(store, /agentStatuses: Record<string, AgentStatus>/);
  assert.match(store, /event\.type === "status"/);
  // Runtime feedback is one fixed prefix before the live assistant entry, and a
  // reconnect label is transient: it is never latched into a transcript row.
  assert.doesNotMatch(transcript, /reconnectRecordRef|PersistentReconnectRow/);
  assert.match(transcript, /const runtimePhase = processRuntimePhase \?\? \(/);
  assert.match(transcript, /className="transcript-runtime-status"/);
  assert.match(transcript, /className="transcript-runtime-timing"/);
  assert.match(transcript, /className="transcript-runtime-phase"/);
  assert.match(transcript, /const hasAssistantTail = tailEntry\?\.kind === "assistant-turn"/);
  assert.match(transcript, /const runtimeStatusLane =[\s\S]*?hasAssistantTail/);
  assert.match(transcript, /runtimePhase=\{runtimePhase\}/);
  assert.match(transcript, /runtimePhase=\{runtimePhase\}/);
  assert.match(transcript, /showHeader=\{!isActive \|\| !hideProcessHeader\}/);
  /* A turn whose only surviving evidence is a task-progress receipt still has
     visible work to show, so the gate takes that history into account too. */
  assert.match(transcript, /groupProcess && \(processHasVisibleWork \|\| hasTaskProgressHistory \|\| isActive \|\| hadLiveTurnProcessRef\.current\)/);
  assert.match(transcript, /hadLiveTurnProcessRef\.current/);
  assert.match(transcript, /className="transcript-runtime-phase turn-process-runtime-phase"/);
  assert.match(transcript, /data-phase-empty=\{runtimePhase === null \? "true" : undefined\}/);
  assert.match(transcript, /className="transcript-runtime-timing transcript-terminal-timing"/);
  assert.match(transcript, /tailEntry\?\.kind === "assistant-error"/);
  assert.match(transcript, /latestTurnResult\?\.status === "failed"/);
  assert.match(transcript, /data-pending-turn=\{showPendingTurn \? "true" : undefined\}/);
  assert.match(
    chatShellStyles,
    /\.transcript-runtime-status \{[\s\S]*?display: flex;[\s\S]*?flex-direction: column;[\s\S]*?gap: var\(--transcript-body-gap\);[\s\S]*?overflow: visible;/
  );
  assert.match(chatShellStyles, /\.transcript-runtime-status\[data-phase-empty="true"\]/);
  // An empty phase collapses even while running; the header stays mounted.
  assert.match(chatShellStyles, /\.turn-process > \.turn-process-runtime-phase\[data-phase-empty="true"\],[^{]*\{[^}]*display: none;/);
  assert.match(chatShellStyles, /\.transcript-runtime-status\[data-phase-empty="true"\] > \.transcript-runtime-phase \{\s*height: 0;\s*min-height: 0;/);
  // The normal-flow status row must not paint a surface of its own.
  const laneRule =
    chatShellStyles.match(/\.transcript-runtime-status \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(laneRule, /--transcript-body-gap:\s*var\(--runtime-status-gap, 4px\)/);
  assert.match(
    laneRule,
    /min-height:\s*calc\([\s\S]*?var\(--turn-process-header-height, 34px\)[\s\S]*?var\(--transcript-body-gap\)[\s\S]*?var\(--chat-transcript-line-height, 24\.5px\)/,
  );
  assert.doesNotMatch(laneRule, /min-height:\s*0\s*;/);
  assert.doesNotMatch(laneRule, /background|box-shadow|border-style|border-width|border:/);
  assert.match(
    chatShellStyles,
    /\.transcript-runtime-timing \{[\s\S]*?height:\s*var\(--turn-process-header-height, 34px\);[\s\S]*?min-height:\s*var\(--turn-process-header-height, 34px\);/,
  );
  assert.match(
    messagesStyles,
    /\.turn-process > \.tool-activity-header \{[\s\S]*?height:\s*var\(--turn-process-header-height, 34px\);[\s\S]*?min-height:\s*var\(--turn-process-header-height, 34px\);/,
  );
  assert.match(chatShellStyles, /\.thread-scroll \{[\s\S]*?overflow-anchor: auto;/);
  assert.match(
    chatShellStyles,
    /\.run-activity-indicator\[data-phase="waiting-model"\][\s\S]*?\.working-indicator-label \{[\s\S]*?flex:\s*0 1 auto;/,
  );
  assert.match(
    messagesStyles,
    /\.working-indicator \{[\s\S]*?margin: 8px 0;[\s\S]*?padding: 0;[\s\S]*?font-size: var\(--text-base\);/,
  );
  assert.match(
    messagesStyles,
    /\.planning-state-indicator \{[\s\S]*?margin: 8px 0;[\s\S]*?padding: 0;[\s\S]*?font-size: var\(--text-base\);/,
  );
  assert.match(messagesStyles, /\.turn-process-body \{[\s\S]*?gap: var\(--chat-transcript-row-gap, 8px\);/);
  assert.match(messagesStyles, /\.turn-process-step > \.tool-activity-group \.tool-activity-thinking-inline,[\s\S]*?\.turn-process-step > \.tool-activity-thinking-inline \{[\s\S]*?margin: 0;[\s\S]*?padding: 0;/);
  // The open body adds no top padding; the column gap alone spaces it at 8px.
  assert.match(messagesStyles, /\.turn-process\.open > \.turn-process-body \{[\s\S]*?padding-top: 0;/);
  // An empty phase row leaves the flow so it cannot add a second flex gap: the
  // clock-to-first-row distance matches every other transcript step at 8px.
  assert.match(
    chatShellStyles,
    /\.turn-process > \.turn-process-runtime-phase\[data-phase-empty="true"\],[\s\S]*?\{[\s\S]*?display: none;/,
  );
});
