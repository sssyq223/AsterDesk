import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const require = createRequire(import.meta.url);
const ts = require("typescript");

const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const {
  advanceTranscriptTurnLatch,
  resolveTranscriptRunning,
  transcriptHasLiveTurn,
  transcriptTurnSettled,
} = await import("../src/lib/transcript-live-turn.ts");

/**
 * The transcript's own turn-running decision, taken from ChatTranscript so the
 * test runs the production wiring rather than a copy of it. The slice covers
 * the per-turn verdict, the runtime signal, the reconnect latch, and the final
 * `transcriptRunning` value.
 */
const source = readFileSync(
  new URL("../src/features/chat/transcript/ChatTranscript.tsx", import.meta.url),
  "utf8",
);
const start = source.indexOf("  const turnSettled =");
const end = source.indexOf("  const approvalPending", start);
assert.ok(start >= 0 && end > start, "the turn-running decision slice must exist");
const code = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const run = new Function(
  "latestTurnResult",
  "runtimeTurnId",
  "isRunning",
  "agentActivity",
  "manualCompaction",
  "readingWindow",
  "messages",
  "sessionId",
  "firstTurnRequest",
  "useRef",
  "resolveTranscriptRunning",
  "transcriptHasLiveTurn",
  "transcriptTurnSettled",
  "advanceTranscriptTurnLatch",
  `${code}\nreturn { runtimeSignal, transcriptRunning, turnSettled };`,
);

/**
 * A session's runtime state after it reported once and then went idle. The
 * events slice keeps this idle record on purpose (durable context estimate),
 * which is exactly why "the session reported status" cannot settle a later
 * turn.
 */
function fixture() {
  let state = {
    activeSessionId: "s",
    agentStatuses: {},
    runningSessions: {},
    sessionOutcomes: {},
    latestTurnResults: {},
    pendingPermissions: {},
    pendingAsks: {},
    refreshSessions: async () => {},
    refreshQueuedPrompts: async () => {},
  };
  const noop = () => {};
  const slice = createEventsSlice({
    get: () => state,
    set: (update) => {
      state = { ...state, ...(typeof update === "function" ? update(state) : update) };
    },
    runtime: {
      submittedComposerDrafts: new Map(),
      cacheBackgroundTranscriptEvent: noop,
    },
    withoutRecordKey: (record, key) => {
      const next = { ...record };
      delete next[key];
      return next;
    },
    flushPendingSessionConfiguration: async () => {},
    triggerAutoTitleSummarization: async () => {},
  });
  let ts = 0;
  const emit = (sessionId, event, turnId = "turn") =>
    slice.handleAgentEvent({ sessionId, turnId, ts: ++ts, event });
  return { get: () => state, emit };
}

const liveMessages = [
  { id: "u1", role: "user", status: "complete" },
  { id: "a1", role: "assistant", status: "streaming" },
];

/** One retained pane's decision, computed from store state only. */
function decide(state, sessionId, messages) {
  const status = state.agentStatuses[sessionId];
  return run(
    state.latestTurnResults[sessionId],
    status?.currentTurnId,
    state.runningSessions[sessionId] ?? false,
    status?.activity,
    undefined,
    false,
    messages,
    sessionId,
    () => ({ id: "request" }),
    (initial) => ({ current: initial }),
    resolveTranscriptRunning,
    transcriptHasLiveTurn,
    transcriptTurnSettled,
    advanceTranscriptTurnLatch,
  );
}

test("an idle record from a finished turn does not settle the next turn", () => {
  const f = fixture();
  // Turn 1 runs and finishes: the store keeps an idle status record plus the
  // terminal result for that turn.
  f.emit("s", { type: "agent_start" }, "turn-1");
  f.emit("s", {
    type: "status",
    status: { isRunning: true, currentTurnId: "turn-1", contextGeneration: 1 },
  }, "turn-1");
  f.emit("s", { type: "agent_end" }, "turn-1");
  assert.ok(f.get().agentStatuses.s, "idle status record is retained");
  assert.equal(f.get().latestTurnResults.s?.turnId, "turn-1");

  // Turn 2 starts: the store clears the previous verdict and keeps the idle
  // record. Before the runtime publishes a status for turn 2, the pane only
  // has the transcript's own streaming row to go on.
  f.emit("s", { type: "agent_start" }, "turn-2");
  const state = f.get();
  assert.equal(state.latestTurnResults.s, undefined, "a new turn clears its verdict");
  assert.ok(state.agentStatuses.s, "the idle record survives into the new turn");

  // The entering-a-session frame: the runtime status for turn 2 has not been
  // applied yet, so the coarse signal is silent.
  const beforeStatus = {
    ...state,
    runningSessions: { ...state.runningSessions, s: false },
  };
  const entering = decide(beforeStatus, "s", liveMessages);
  assert.equal(entering.runtimeSignal, false);
  assert.equal(entering.turnSettled, false);
  assert.equal(entering.transcriptRunning, true, "live rows keep the running layout");

  // The status lands a commit later: the layout must not flip.
  const afterStatus = {
    ...state,
    agentStatuses: {
      ...state.agentStatuses,
      s: { ...state.agentStatuses.s, isRunning: true, currentTurnId: "turn-2" },
    },
  };
  assert.equal(decide(afterStatus, "s", liveMessages).transcriptRunning, true);
});

test("a finished turn stays settled even with a stale streaming row", () => {
  const f = fixture();
  f.emit("s", { type: "agent_start" }, "turn-1");
  f.emit("s", {
    type: "status",
    status: { isRunning: true, currentTurnId: "turn-1", contextGeneration: 1 },
  }, "turn-1");
  f.emit("s", { type: "agent_end" }, "turn-1");

  const decision = decide(f.get(), "s", liveMessages);
  assert.equal(decision.turnSettled, true);
  assert.equal(decision.transcriptRunning, false);
});

test("a verdict for an older turn does not settle the turn on screen", () => {
  assert.equal(
    transcriptTurnSettled({
      latestTurnResult: { turnId: "turn-1", status: "completed" },
      runtimeTurnId: "turn-2",
    }),
    false,
  );
  assert.equal(
    transcriptTurnSettled({
      latestTurnResult: { turnId: "turn-1", status: "completed" },
      runtimeTurnId: undefined,
    }),
    true,
    "with no live turn id the verdict is the current turn's",
  );
  assert.equal(transcriptTurnSettled({ runtimeTurnId: "turn-2" }), false);
});

test("switching which pane is on screen does not change a turn's layout", () => {
  const f = fixture();
  f.emit("s", { type: "agent_start" }, "turn-1");
  f.emit("s", {
    type: "status",
    status: { isRunning: true, currentTurnId: "turn-1", contextGeneration: 1 },
  }, "turn-1");

  // Session "s" is on screen, then another session takes over and the pane for
  // "s" is retained in the background. Nothing in the decision reads the
  // active session or pane visibility.
  const visible = decide(f.get(), "s", liveMessages);
  const retained = decide({ ...f.get(), activeSessionId: "other" }, "s", liveMessages);
  assert.deepEqual(retained, visible);
  assert.equal(retained.transcriptRunning, true);
});

test("the transcript reads a per-turn verdict, not a session-level status flag", () => {
  assert.match(
    source,
    /const turnSettled = transcriptTurnSettled\(\{ latestTurnResult, runtimeTurnId \}\);/,
  );
  assert.match(source, /turnSettled,\s*hasLiveTurn: transcriptHasLiveTurn\(messages\),/);
  assert.doesNotMatch(
    source,
    /agentStatuses\[sessionId\] !== undefined/,
    "session-level status existence is not a per-turn verdict",
  );
});

test("the subagent loading hint does not shift the detail content", () => {
  const detail = readFileSync(
    new URL("../src/features/chat/transcript/SubagentDetail.tsx", import.meta.url),
    "utf8",
  );
  const css = readFileSync(
    new URL("../src/styles/work-panel.css", import.meta.url),
    "utf8",
  );
  assert.match(detail, /className="subagent-detail-loading" role="status" aria-busy="true"/);
  const rule = css.slice(
    css.indexOf(".subagent-detail-loading {"),
    css.indexOf("}", css.indexOf(".subagent-detail-loading {")),
  );
  assert.match(rule, /position: absolute;/);
  assert.match(rule, /height: 1px;/);
  assert.match(rule, /clip-path: inset\(50%\);/);
});
