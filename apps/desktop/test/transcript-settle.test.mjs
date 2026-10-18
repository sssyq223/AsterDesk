import { readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  TRANSCRIPT_SETTLE_MAX_MS,
  TRANSCRIPT_SETTLE_STABLE_FRAMES,
  TRANSCRIPT_SKELETON_ROWS,
  createTranscriptSettleState,
  reduceTranscriptSettle,
} from "../src/lib/transcript-settle.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [transcript, shell] = await Promise.all([
  readTranscriptSource(),
  read("../src/styles/chat-shell.css"),
]);

function run(samples, { frameMs = 16 } = {}) {
  let state = createTranscriptSettleState(0);
  let step = null;
  samples.forEach((scrollHeight, index) => {
    step = reduceTranscriptSettle(
      state,
      { scrollHeight, clientHeight: 600 },
      (index + 1) * frameMs,
    );
    state = step.state;
  });
  return step;
}

test("settle waits for the scroller geometry to hold for consecutive frames", () => {
  // Expansion, then two late row-height corrections, then steady.
  const moving = run([4000, 9000, 9120, 9140]);
  assert.equal(moving.settled, false);
  assert.equal(moving.state.stableFrames, 0);

  const steadyFrames = Array.from(
    { length: TRANSCRIPT_SETTLE_STABLE_FRAMES },
    () => 9140,
  );
  const settled = run([4000, 9000, 9120, 9140, ...steadyFrames]);
  assert.equal(settled.settled, true);
  assert.equal(settled.reason, "stable");

  const oneShort = run([4000, 9000, 9120, 9140, ...steadyFrames.slice(1)]);
  assert.equal(oneShort.settled, false, "one frame short of the run must keep waiting");
});

test("a change in client height resets the stable run", () => {
  let state = createTranscriptSettleState(0);
  const at = (scrollHeight, clientHeight, now) => {
    const step = reduceTranscriptSettle(state, { scrollHeight, clientHeight }, now);
    state = step.state;
    return step;
  };
  at(9000, 600, 16);
  at(9000, 600, 32);
  assert.equal(state.stableFrames, 1);
  at(9000, 580, 48);
  assert.equal(state.stableFrames, 0, "a resized viewport is a moved bottom");
});

test("settle always lifts at the time cap even while the geometry keeps moving", () => {
  const frames = Math.ceil(TRANSCRIPT_SETTLE_MAX_MS / 16) + 1;
  const growing = Array.from({ length: frames }, (_, index) => 4000 + index * 7);
  const step = run(growing);
  assert.equal(step.settled, true);
  assert.equal(step.reason, "timeout");

  const early = run(growing.slice(0, frames - 2));
  assert.equal(early.settled, false, "the cap is a ceiling, not the normal path");
});

test("the skeleton reads as a conversation tail", () => {
  assert.ok(TRANSCRIPT_SKELETON_ROWS.length >= 4);
  assert.ok(TRANSCRIPT_SKELETON_ROWS.some((row) => row.role === "user"));
  assert.ok(TRANSCRIPT_SKELETON_ROWS.some((row) => row.role === "assistant"));
  for (const row of TRANSCRIPT_SKELETON_ROWS) {
    assert.ok(row.lines.length > 0);
    for (const width of row.lines) assert.match(width, /^\d+%$/);
  }
});

test("a long transcript mounts under the settle veil and lifts it from measured geometry", () => {
  // The veil is decided in the same render as the complete first mount, so it
  // is in the frame that reveals the pane rather than one frame later.
  assert.match(
    transcript,
    /const settleFirstCommit =\s*!readingWindow && firstCommit && allHistoryEntries\.length > 0;[\s\S]*?useState<"covering" \| "leaving" \| "off">\(\s*\(\) => \(settleFirstCommit \? "covering" : "off"\),?\s*\)/,
  );
  // Sampling starts after the complete mount and pauses for hidden panes.
  assert.match(
    transcript,
    /if \(!veilCovering \|\| !paneVisible\) return;/,
  );
  assert.match(transcript, /createTranscriptSettleState\(performance\.now\(\)\)/);
  assert.match(
    transcript,
    /reduceTranscriptSettle\(\s*state,\s*\{ scrollHeight: el\.scrollHeight, clientHeight: el\.clientHeight \},/,
  );
  // Every sample re-pins a pinned transcript, so the reveal frame is at the tail.
  assert.match(
    transcript,
    /const sample = \(\) => \{\s*frame = 0;\s*if \(pinnedRef\.current\) scrollToBottom\(\);/,
  );
  assert.match(transcript, /if \(step\.settled\) \{\s*setVeilPhase\("leaving"\);/);
  assert.match(transcript, /setVeilPhase\("off"\),\s*TRANSCRIPT_VEIL_FADE_MS/);
  // Markup: veil with skeleton rows, and controls that measure or float over the
  // transcript wait for it to lift.
  assert.match(transcript, /className="transcript-settle-veil"[\s\S]*?data-phase=\{veilPhase\}/);
  assert.match(transcript, /aria-label=\{t\("chat\.loadingSession"\)\}/);
  assert.match(transcript, /TRANSCRIPT_SKELETON_ROWS\.map/);
  assert.match(transcript, /data-transcript-settling=\{veilCovering \? "true" : undefined\}/);
  assert.match(transcript, /\{paneVisible && !veilCovering \? \(\s*<ConversationMinimap/);
  assert.match(transcript, /\{showJump && !veilCovering \? \(/);
  // Stylesheet: opaque cover, fade on leave, no z-index so the composer stays on
  // top, reduced motion honoured.
  const veil = shell.match(/\.transcript-settle-veil \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(veil, "veil rule missing");
  assert.match(veil, /position: absolute;/);
  assert.match(veil, /inset: 0;/);
  assert.match(veil, /background: var\(--ds-bg-primary\);/);
  assert.doesNotMatch(veil, /z-index/);
  assert.match(shell, /\.transcript-settle-veil\[data-phase="leaving"\] \{\s*opacity: 0;/);
  assert.match(
    shell,
    /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.transcript-skeleton-line \{\s*animation: none;/,
  );
});

test("pinned follow preserves the runway only before the reader returns to bottom", () => {
  // Automatic reading-window growth preserves the runway, while a reader who
  // deliberately returns to the bottom must stay on the raw-bottom target.
  assert.match(
    transcript,
    /const followScrollNow = useCallback\(\(\) => \{[\s\S]{0,500}?if \(!paneVisibleRef\.current \|\| !pinnedRef\.current\) return;\s*cancelFollowScroll\(\);[\s\S]*?isRunning &&[\s\S]*?userReleasedFollowRef\.current &&[\s\S]*?positionSubmittedTurn\(\)[\s\S]*?scrollToBottom\(\);/,
  );
  assert.match(transcript, /const ro = new ResizeObserver\(\(\) => \{/);
  assert.match(transcript, /current\.scrollHeight > previous\.scrollHeight/);
  assert.doesNotMatch(transcript, /new ResizeObserver\(scheduleFollowScroll\)/);
  // The composer publishes its height as the content's bottom padding; only the
  // border box sees that change. The scroller's own box covers window resizes.
  assert.match(transcript, /ro\.observe\(content, \{ box: "border-box" \}\)/);
  assert.match(transcript, /ro\.observe\(scroller, \{ box: "border-box" \}\)/);
});

test("reconnect keeps the running turn latched and reserves its intra-turn status rows", () => {
  assert.match(transcript, /const runtimeTurnLatchRef = useRef/);
  assert.match(transcript, /runtimeSignal =/);
  assert.match(transcript, /runtimeTurnLatchRef\.current\.active/);
  assert.match(transcript, /const transcriptRunning =\s*!readingWindow &&[\s\S]*runtimeSignal[\s\S]*runtimeTurnLatchRef\.current\.active/);
  assert.match(shell, /\.transcript-runtime-status \{[\s\S]*?display: flex;[\s\S]*?flex-direction: column;[\s\S]*?gap: var\(--transcript-body-gap\);[\s\S]*?overflow: visible;/);
  assert.match(shell, /\.transcript-runtime-status\[data-phase-empty="true"\]/);
  assert.match(shell, /\.transcript-runtime-status \{[\s\S]*?--transcript-body-gap:\s*var\(--runtime-status-gap, 4px\);[\s\S]*?min-height:\s*calc\([\s\S]*?var\(--turn-process-header-height, 34px\)[\s\S]*?var\(--transcript-body-gap\)[\s\S]*?var\(--chat-transcript-line-height, 24\.5px\)/);
  assert.match(transcript, /data-phase-empty=\{runtimePhase \? undefined : "true"\}/);
  assert.match(shell, /\.transcript-runtime-timing \{[\s\S]*?height:\s*var\(--turn-process-header-height, 34px\);[\s\S]*?min-height:\s*var\(--turn-process-header-height, 34px\);/);
  assert.match(shell, /\.transcript-runtime-phase > :is\(\.run-activity-indicator, \.planning-state-indicator, \.transcript-runtime-reconnect\)[\s\S]*?height: var\(--chat-transcript-line-height, 24\.5px\);[\s\S]*?padding: 0;[\s\S]*?line-height: var\(--chat-reading-leading, var\(--leading-prose\)\);/);
  assert.doesNotMatch(transcript, /runtimeLaneHeldRef/);
});
