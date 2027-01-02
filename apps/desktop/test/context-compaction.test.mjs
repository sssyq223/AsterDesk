import {
  readStoreSource,
  readStoreModule,
  readTranscriptSource,
  readMainSource,
  readSharedTypesSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { stripTypeScriptTypes } from "node:module";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [
  protocol,
  types,
  main,
  api,
  store,
  events,
  runtime,
  journal,
  compaction,
  compactionPreparation,
  compactionPolicy,
  compactionSummary,
  checkpointBuilder,
  compactionCheckpoint,
  compactionTail,
  commands,
  hostRpc,
  hostPermissions,
  hostSessions,
  hostTranscripts,
  transcript,
  icons,
  inspector,
  turns,
  styles,
  enLocale,
] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  readSharedTypesSource(),
  readMainSource(),
  read("../src/lib/api.ts"),
  readStoreSource(),
  readStoreModule("slices/events-slice.ts"),
  read("../../../packages/agent-runtime/src/runtime.ts"),
  read("../../../packages/agent-runtime/src/agent-transcript.ts"),
  read("../../../packages/agent-runtime/src/context-compaction.ts"),
  read("../../../packages/agent-runtime/src/context-compaction-preparation.ts"),
  read("../../../packages/agent-runtime/src/context-compaction-policy.ts"),
  read("../../../packages/agent-runtime/src/context-compaction-summary.ts"),
  read("../../../packages/agent-runtime/src/context-checkpoint-builder.ts"),
  read("../../../packages/agent-runtime/src/compaction-checkpoint.ts"),
  read("../../../packages/agent-runtime/src/compaction-tail.ts"),
  read("../electron/main/builtin-commands.ts"),
  read("../../../crates/host-core/src/rpc/mod.rs"),
  read("../../../crates/host-core/src/permissions.rs"),
  read("../../../crates/host-core/src/sessions.rs"),
  read("../../../crates/host-core/src/transcripts.rs"),
  readTranscriptSource(),
  read("../src/components/icons.tsx"),
  read("../src/components/ContextUsageInspector.tsx"),
  read("../src/lib/assistant-turns.ts"),
  loadStyles(),
  read("../../../packages/i18n/src/locales/en/index.ts"),
]);

test("context compaction is wired through protocol v11 and the manual IPC path", () => {
  assert.match(protocol, /PROTOCOL_VERSION = 11/);
  assert.match(protocol, /agentCompact:\s*"asterdesk\/agent\/compact"/);
  assert.match(types, /type ContextCompactionRecord/);
  assert.match(types, /type: "compaction_start"/);
  assert.match(types, /type: "compaction_end"/);
  assert.match(types, /fallback\?: ContextCompactionFallback/);
  assert.match(main, /handle\(IPC\.invoke\.agentCompact/);
  assert.match(
    main,
    /handle\(IPC\.invoke\.agentCompact[\s\S]*activeTurns\.has\(req\.sessionId\)/,
  );
  assert.match(main, /sidecar\.call\("agent\.compact"/);
  assert.match(api, /compact:\s*\(req: AgentCompactRequest\)/);
  assert.match(commands, /slash:\s*"compact"/);
  assert.match(hostRpc, /"session\.appendCompaction"/);
});

test("turn_end remains a per-tool-turn boundary rather than a terminal run state", () => {
  assert.match(
    store,
    /event\.type === "agent_end" \|\|\s*event\.type === "error"/,
  );
  assert.doesNotMatch(
    store,
    /event\.type === "agent_end" \|\|\s*event\.type === "turn_end"/,
  );
  assert.match(store, /case "agent_end":[\s\S]*?set\(\{ isRunning: false \}\)/);
  assert.match(store, /case "turn_end":\s*break/);
});

test("the hard boundary is enforced by the host, with a model-side escape hatch", () => {
  assert.match(runtime, /prepareNextTurnWithContext/);
  assert.match(compaction, /budget\.tokens >= budget\.hardLimit/);
  assert.match(runtime, /return this\.contextCompaction\.prepareNextTurnWithoutExtensions\(turn, signal\)/);
  assert.match(compaction, /CONTEXT_COMPACTION_FAILED: unable to create a checkpoint/);
  assert.match(
    compactionTail,
    /checkpoint truncated: this message crossed the retained context budget/,
  );
  assert.match(runtime, /pendingOverflow/);
  assert.match(runtime, /runCompaction\(\s*"overflow",\s*true,\s*"active_turn",?\s*\)/);
  assert.match(runtime, /failed summary must never install a smaller or synthetic checkpoint/);
  assert.match(runtime, /report a retryable compaction error/);
  // Codex's tool, verbatim and parameterless, plus its two-tier reminder.
  assert.match(compactionPolicy, /CONTEXT_COMPACTION_TOOL_NAME = "new_context"/);
  assert.match(
    compactionPolicy,
    /"Start a new context window\. Does not clear, reset, or otherwise affect environment state\."/,
  );
  assert.match(runtime, /pendingModelCompaction = true/);
  assert.match(compactionPolicy, /function contextBudgetReminder\(/);
  assert.match(compactionPolicy, /function contextFallbackReminder\(/);
  assert.match(compaction, /contextReminderClaimed/);
  assert.match(compaction, /contextFallbackReminderClaimed/);
  // Reminders stay in the live system journal across ordinary continuations.
  assert.match(compaction, /this\.ports\.remind\(context, reminder\)/);
  assert.match(runtime, /retainContextBudgetReminder\(this\.agent\.state, context, reminder\)/);
  assert.match(journal, /function retainContextBudgetReminder[\s\S]*?role: "system"[\s\S]*?context_budget: reminder[\s\S]*?state\.messages = messages\.slice\(\)/);
  assert.match(hostPermissions, /"new_context"/);
});

test("every checkpoint is durable, not just the newest one", () => {
  // One transcript row per compaction needs the whole chain to survive a
  // restart, a rewrite, and a fork.
  assert.match(types, /compactions\?: ContextCompactionRecord\[\]/);
  assert.match(hostTranscripts, /pub fn read_compactions\(/);
  assert.match(hostTranscripts, /pub fn write_transcript_with_compactions\(/);
  assert.doesNotMatch(hostTranscripts, /pub fn read_latest_compaction\(/);
  assert.match(hostSessions, /pub compactions: Vec<CompactionRecord>/);
  assert.match(hostSessions, /compaction: compactions\.last\(\)\.cloned\(\)/);
  assert.match(
    hostSessions,
    /\.filter\(\|record\| compaction_valid_for_records\(record, &records\)\)/,
  );
  assert.match(
    hostSessions,
    /\.filter_map\(\|record\| clone_compaction_for_fork\(record, &message_ids, &tool_call_ids\)\)/,
  );
});

test("a checkpoint carries a bounded provider-valid recent window", () => {
  // PI's rolling summary is paired with a bounded recent window containing
  // replayable user, assistant and matched tool messages. Active turns also
  // keep their latest user goal when a large result fills that window.
  assert.match(compactionPreparation, /type CompactionRetentionMode = "active_turn" \| "completed_turn"/);
  assert.match(checkpointBuilder, /retainedTailMode: retentionMode/);
  assert.match(compactionPreparation, /export function piWindowPreparation\(/);
  assert.match(checkpointBuilder, /const preparation = prepareContextCompactionInput\(/);
  assert.match(
    compactionPreparation,
    /const originalRange = \[\s*\.\.\.preparation\.messagesToSummarize,\s*\.\.\.preparation\.turnPrefixMessages,\s*\.\.\.preparation\.retainedTail,\s*\]/,
  );
  assert.match(compactionPreparation, /const baseTail = selectRecentTail\(originalRange, retainedWindowTokens\)/);
  assert.match(compactionPreparation, /latestUserGoal: true/);
  assert.match(compactionPreparation, /turnPrefixMessages: \[\],\s*isSplitTurn: false/);
  assert.match(compactionTail, /export function selectRecentTail\(/);
  assert.match(compactionTail, /function pruneOrphanToolResults\(/);
  assert.match(compactionTail, /export function truncateMessageToTail\(/);
  assert.match(compactionTail, /const RETAINED_TAIL_ROLES = new Set\(\["user", "assistant", "toolResult"\]\)/);
  assert.match(checkpointBuilder, /retainedTailShape: COMPACTION_RETAINED_TAIL_SHAPE/);
});

test("the no-summary rollover family stays an internal switch", () => {
  // Codex's second path: a fresh context window with no summary request. It is
  // selectable for development only, so it reaches neither settings nor i18n.
  assert.match(compactionPolicy, /type CompactionStrategy = "summary" \| "fresh_window"/);
  assert.match(compactionPolicy, /ASTERDESK_COMPACTION_STRATEGY === "fresh_window"/);
  assert.match(checkpointBuilder, /function buildRolloverCheckpoint\(/);
  assert.match(checkpointBuilder, /if \(strategy === "fresh_window"\) \{\s*return buildRolloverCheckpoint\(/);
  assert.match(checkpointBuilder, /CONTEXT_ROLLOVER_SUMMARY/);
  assert.match(checkpointBuilder, /strategy: "fresh_window" satisfies CompactionStrategy/);
  assert.match(checkpointBuilder, /strategy: "summary" satisfies CompactionStrategy/);
  assert.doesNotMatch(types, /compactionStrategy/);
  assert.doesNotMatch(enLocale, /compactionStrategy/);
});

test("compaction prepares in the background and installs at a safe boundary", () => {
  assert.match(compaction, /maybeStartBackgroundCompaction/);
  assert.match(compactionPolicy, /COMPACTION_AUTO_LIMIT_RATIO = 0\.9/);
  assert.match(compaction, /budget\.tokens < backgroundCompactionLimit\(budget\)/);
  assert.match(compactionPolicy, /compactionWindow \?\? \(hardLimit \+ requestHeadroom\)/);
  assert.match(compactionPolicy, /Math\.min\(window \* 0\.8, hardLimit \* 0\.95\)/);
  assert.match(runtime, /background: true/);
  assert.match(compaction, /async installBackgroundCompactionIfReady\(/);
  assert.match(
    compaction,
    /let budget = this\.ports\.budget\(durableMessages\);[\s\S]*?let hardLimitReached = budget\.tokens >= budget\.hardLimit;/,
  );
  assert.match(runtime, /restoreAgentContext\(this\.agent\.state, durableMessages, this\.activeTools\(\)\)/);
  assert.match(compaction, /budgetWithRequest\(budget, context\.messages\)/);
  assert.doesNotMatch(runtime, /reduceRequestContext\(durableMessages/);
  assert.match(compactionSummary, /COMPACTION_MEMORY_DECAY_INSTRUCTIONS/);
  assert.match(checkpointBuilder, /instructions: compactionSummaryInstructions\(binding\)/);
  assert.match(compactionSummary, /:\s*COMPACTION_MEMORY_DECAY_INSTRUCTIONS;/);
  // Generation stays separate from installation so a failed build can still
  // fall through to the retained-tail recovery path.
  assert.match(
    runtime,
    /private buildCheckpoint\(\s*signal: AbortSignal,\s*retentionMode: CompactionRetentionMode,\s*snapshot\?: CompactionSnapshot,?\s*\)/,
  );
  assert.match(compaction, /async installCheckpoint\(/);
  assert.match(runtime, /return buildContextCheckpoint\(\s*this\.checkpointInput\(snapshot, assistantCompactionContext, assistantProfileContext\),\s*signal,\s*retentionMode,?\s*\)/);
  assert.match(compaction, /build = await waitForCompaction\(this\.ports\.build\(signal, retentionMode\), signal\)/);
  assert.match(compaction, /return await this\.installCheckpoint\(build, reason, willRetry, retentionMode\)/);
});

test("summary compaction avoids inheriting the active turn's expensive reasoning", () => {
  assert.match(
    compactionSummary,
    /export async function generateCompactionText\([\s\S]*?Compaction is a short bookkeeping summary[\s\S]*?\n\s*"off",/,
  );
  assert.match(runtime, /return generateCompactionText\(binding, preparation, signal\)/);
});

test("compaction lifecycle keeps the renderer busy until its actual terminal event", () => {
  assert.doesNotMatch(types, /ContextCompactionPhase/);
  assert.match(
    store,
    /event\.type === "compaction_start" && event\.background === true/,
  );
  assert.match(
    store,
    /event\.type === "compaction_end" && event\.reason === "manual"/,
  );
  assert.match(
    store,
    /case "compaction_start":[\s\S]*event\.background[\s\S]*set\(\{ isRunning: true \}\)/,
  );
  assert.match(
    store,
    /case "compaction_end":[\s\S]*manualCompactionEnd && ownsManualRequest/,
  );
  assert.match(store, /contextCompaction\.recovered/);
});

test("every compaction announces itself once, on top of the specific toasts", () => {
  const compactionEnd =
    events.match(/case "compaction_end":[\s\S]*?\n        case "agent_end":/)?.[0] ??
    "";
  assert.ok(compactionEnd.length > 0, "compaction_end handler not found");
  // Codex warns after every compaction; ours is unconditional and lands before
  // the three that describe something more specific.
  assert.match(
    compactionEnd,
    /if \(event\.ok\) \{[\s\S]*?get\(\)\.showToast\(i18n\.t\("contextCompaction\.longThreadWarning"\), \{\s*variant: "warning",\s*\}\);/,
  );
  assert.match(
    compactionEnd,
    /if \(event\.fallback\) \{[\s\S]*?get\(\)\.showToast\(i18n\.t\("contextCompaction\.recovered"\), \{\s*variant: "info",\s*\}\);/,
  );
  assert.match(
    compactionEnd,
    /else if \(event\.reason === "overflow"\) \{\s*get\(\)\.showToast\(\s*i18n\.t\("contextCompaction\.retrying"\)/,
  );
  assert.match(
    compactionEnd,
    /else if \(event\.reason === "manual"\) \{\s*get\(\)\.showToast\(i18n\.t\("contextCompaction\.completed"\)/,
  );
  assert.equal(
    compactionEnd.match(/showToast/g)?.length,
    5,
    "unexpected number of compaction toasts",
  );
  assert.match(enLocale, /longThreadWarning:/);
});

test("a failed compaction leaves the existing context untouched", () => {
  // The recent-window selector remains available for successful checkpoints,
  // but a failed summary must never install a reduced or synthetic checkpoint.
  assert.match(
    runtime,
    /const retainedTail = selectRecentTail\(\s*\[\s*\.\.\.preparation\.messagesToSummarize,\s*\.\.\.preparation\.turnPrefixMessages,\s*\.\.\.preparation\.retainedTail,\s*\]/,
  );
  assert.match(compactionTail, /if \(tail\.length > 0\) return tail/);
  assert.match(compactionTail, /const solo = soleReplayableMessage\(messages, options\)/);
  assert.match(compactionTail, /return solo \? \[truncateMessageToTail\(solo, budget\)\] : \[\]/);
  assert.doesNotMatch(runtime, /const fallbackPreparation = this\.fallbackPreparation/);
  assert.doesNotMatch(runtime, /const persistEmergency = async/);
});

test("a fallback notice is stripped without discarding its carried summary", () => {
  // pi copies `previousSummary` from the previous compaction entry. A fallback
  // entry stores its carried-forward summary ahead of the recovery notice, so
  // the notice must be stripped without taking the real summary with it —
  // otherwise older task context is silently lost (#224). Both the normal and
  // the rebuild path share one extraction helper.
  assert.match(compactionPreparation, /function stripCompactionFallbackNotice\(/);
  assert.match(
    compactionPreparation,
    /const previousSummary = stripCompactionFallbackNotice\(\s*prepared\.value\.previousSummary,\s*\)/,
  );
  assert.match(
    runtime,
    /previousSummary:\s*stripCompactionFallbackNotice\(terminal\.summary\)/,
  );
});

test("the transcript shows one row per compaction, the inspector the newest", () => {
  assert.match(types, /type ContextCompactionMark = ContextCompactionStatus & \{/);
  assert.match(types, /mark\?: ContextCompactionMark/);
  // The generation counter and the family both ride inside the opaque details
  // value, so the host persists them without a record schema change.
  assert.match(checkpointBuilder, /checkpointDetailsWithGeneration\(details, snapshot\.previousCheckpoint\)/);
  assert.match(compactionCheckpoint, /generation: previous \? checkpointGeneration\(previous\.details\) \+ 1 : 1/);
  assert.match(runtime, /mark: contextCompactionMark\(checkpoint\)/);
  assert.match(types, /contextGeneration\?: number/);
  assert.match(runtime, /contextGeneration = this\.activeCompaction/);
  // Both the durable records and the live event feed the same per-session list.
  assert.match(store, /sessionCompactions: Record<string, ContextCompactionMark\[\]>/);
  assert.match(store, /rememberSessionCompactions\(id, detail\.session\)/);
  assert.match(store, /event\.type === "compaction_end"/);
  assert.match(store, /event\.ok && event\.mark/);
  assert.match(store, /withCompactionMark\(/);
  assert.match(
    events,
    /event\.type === "compaction_end" \|\|\s*backgroundCompactionStart \|\|\s*manualCompactionStart \|\|\s*advancesContextGeneration/,
  );
  assert.match(
    events,
    /const staleContext = incomingGeneration < previousGeneration/,
  );
  assert.match(events, /contextTokens: previous\.contextTokens/);
  assert.match(events, /pendingCompactionStatuses/);
  assert.match(events, /event\.ok && pendingStatus/);
  assert.match(events, /isRunning: false/);
  assert.match(store, /withoutRecordKey\(state\.sessionCompactions, id\)/);
  // Compaction rows remain available to the inspector, while the active
  // assistant processing block stays intact across an automatic rollover.
  assert.match(turns, /\{ kind: "compaction"; mark: ContextCompactionMark \}/);
  assert.doesNotMatch(turns, /anchored\.get\(message\.id\)/);
  assert.match(transcript, /function CompactionRow\(\{ mark \}/);
  assert.match(transcript, /chat\.compactionRow/);
  assert.match(transcript, /<IconContextCompaction size=\{15\} \/>/);
  assert.match(icons, /<path d="M8 4H3v16h5" \/>/);
  assert.match(icons, /<path d="M16 4h5v16h-5" \/>/);
  assert.match(icons, /<path d="M9 9h6" \/>/);
  assert.match(icons, /<path d="M9 14h5" \/>/);
  assert.doesNotMatch(transcript, /<IconArchive size=\{13\} \/>/);
  assert.match(transcript, /mark\.summarized/);
  assert.match(transcript, /className="transcript-compaction-row transcript-compaction-row-button"/);
  assert.match(transcript, /className="transcript-compaction-dialog-backdrop"/);
  assert.match(transcript, /className="transcript-compaction-dialog-summary"/);
  assert.match(transcript, /<CompactionSummaryReader source=\{mark\.summary\}/);
  assert.match(transcript, /portalOverlay\(/);
  assert.match(transcript, /useBlockingOverlay\(\)/);
  assert.match(
    styles,
    /\.transcript-compaction-dialog-summary\s*\{[^}]*color:\s*var\(--ds-text-primary\)/,
  );
  assert.doesNotMatch(
    styles,
    /\.transcript-compaction-dialog-summary\s*\{[^}]*white-space:\s*pre-wrap/,
  );
  assert.match(
    styles,
    /\.transcript-compaction-dialog-backdrop\s*\{[^}]*pointer-events:\s*auto;/,
  );
  assert.match(transcript, /setSummaryOpen\(true\)/);
  assert.match(transcript, /mark\.summary/);
  assert.doesNotMatch(transcript, /!mark\.summary \|\| !mark\.summarized \|\| mark\.fallback/);
  assert.match(transcript, /transcript-compaction-dialog-notice/);
  assert.match(transcript, /chat\.compactionRowNoSummary/);
  // A retained-tail recovery is labelled as a failed summary, never as a
  // summary of N tokens (#543).
  assert.match(transcript, /mark\.fallback/);
  assert.match(transcript, /chat\.compactionRowSummaryFailed/);
  assert.match(styles, /\.transcript-compaction-row \{/);
  assert.match(styles, /\.transcript-compaction-row \{[\s\S]*?font-size: var\(--text-base\);[\s\S]*?line-height: var\(--chat-reading-leading/);
  assert.match(styles, /\.transcript-compaction-copy \{[\s\S]*?display: inline;/);
  assert.match(styles, /\.run-activity-indicator\[data-phase="compacting"\] \{[\s\S]*?gap: 8px;/);
  assert.doesNotMatch(styles, /\.run-activity-indicator\[data-phase="compacting"\] \.working-indicator-label,[\s\S]*?clip: rect/);
  assert.match(styles, /\.transcript-compaction-card \{/);
  // Execute the production selector: an explicit child must never read its parent's marks.
  const selection = inspector.match(/const compaction = useAppStore\(([\s\S]*?)\n  \);/);
  assert.ok(selection, "the inspector must select its compaction from the store");
  const select = new Function("state", "sessionId",
    stripTypeScriptTypes(`const selector = (${selection[1].trim().replace(/,$/, "")});`) + "\nreturn selector(state);");
  const older = { id: "older", summary: "old summary" };
  const newest = { id: "newest", summary: "latest summary" };
  const child = { id: "child", summary: "child summary" };
  const state = {
    activeSessionId: "parent",
    sessionCompactions: {
      parent: [older, newest, { phase: "preparing" }],
      child: [child, { phase: "compacting" }],
      pending: [{ phase: "preparing" }],
    },
  };
  assert.equal(select(state, undefined), newest);
  assert.equal(select(state, "child"), child);
  state.activeSessionId = "child";
  assert.equal(select(state, undefined), child, "follow the newly selected session");
  assert.equal(select(state, "parent"), newest, "explicit session remains independent");
  assert.equal(select(state, null), undefined, "null must not fall back to the active session");
  assert.equal(select(state, "missing"), undefined);
  assert.equal(select(state, "pending"), undefined);
  state.activeSessionId = undefined;
  assert.equal(select(state, undefined), undefined);
  assert.equal(select(state, "child"), child);
  assert.match(inspector, /chat\.usageCompaction/);
  assert.match(enLocale, /usageCompaction:/);
  assert.match(enLocale, /compactionRow:/);
});
