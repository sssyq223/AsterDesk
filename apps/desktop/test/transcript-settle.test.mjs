import { readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  TRANSCRIPT_SETTLE_MAX_MS,
  TRANSCRIPT_SETTLE_STABLE_FRAMES,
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

test("a long transcript mounts under the settle veil and lifts it from measured geometry", () => {
  // The veil is decided in the same render as the complete first mount, so it
  // is in the frame that reveals the pane rather than one frame later.
  assert.match(
    transcript,
    /const settleFirstCommit =\s*settleInitialRef\.current &&\s*!readingWindow &&\s*firstCommit &&\s*allHistoryEntries\.length > 0;[\s\S]*?useState<"covering" \| "leaving" \| "off">\(\s*\(\) => \(settleFirstCommit \? "covering" : "off"\),?\s*\)/,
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
  // The settle state still gates measurement and floating controls, but it no
  // longer paints a synthetic gray transcript over the real conversation.
  assert.doesNotMatch(transcript, /TRANSCRIPT_SKELETON_ROWS\.map/);
  assert.doesNotMatch(transcript, /className="transcript-settle-veil"/);
  assert.match(transcript, /data-transcript-settling=\{veilCovering \? "true" : undefined\}/);
  assert.match(transcript, /\{paneVisible && !veilCovering \? \(\s*<ConversationMinimap/);
  assert.match(transcript, /\{showJump && !veilCovering \? \(/);
  // The stylesheet no longer contains the synthetic settle overlay either.
  assert.doesNotMatch(shell, /transcript-settle-veil|transcript-skeleton-line/);
});

test("submitted turns reserve answer space before handing off to bottom follow", () => {
  // A new prompt gets a measured blank runway. Once that reserve reaches zero,
  // the regular bottom-follow path keeps streamed output above the composer.
  assert.match(
    transcript,
    /automaticScrollRef\.current = [\s\S]*?const phase = transcriptFollowPhase[\s\S]*?if \(phase === "manual"\) return;[\s\S]*?if \(phase === "reserve"\) \{[\s\S]*?positionSubmittedTurn\(\);\s*return;[\s\S]*?writeBottom\(behavior\);/,
  );
  assert.match(transcript, /const \{ runway, targetTop \} = submittedTurnPlacement\(/);
  assert.match(transcript, /if \(runway === 0 && !submittedMotionRef.current\) \{/);
  assert.match(transcript, /removeProperty\("--submitted-turn-runway"\)/);
  assert.match(shell, /--submitted-turn-runway/);
  assert.match(transcript, /const ro = new ResizeObserver\(\(\) => \{/);
  assert.match(transcript, /bodyHeight: content\.getBoundingClientRect\(\)\.height - padding/);
  assert.match(transcript, /holdTranscriptForLayout\(followLayoutRef\.current, current, layoutHeldRef\.current\)/);
  assert.doesNotMatch(transcript, /new ResizeObserver\(scheduleFollowScroll\)/);
  // The composer publishes its height as the content's bottom padding; only the
  // border box sees that change. The scroller's own box covers window resizes.
  assert.match(transcript, /ro\.observe\(content, \{ box: "border-box" \}\)/);
  assert.match(transcript, /ro\.observe\(scroller, \{ box: "border-box" \}\)/);
});

test("reconnect retains the clock but releases an empty phase during the running turn", () => {
  assert.match(transcript, /const runtimeTurnLatchRef = useRef/);
  assert.match(transcript, /runtimeSignal =/);
  assert.match(transcript, /runtimeTurnLatchRef\.current\.active/);
  assert.match(transcript, /const transcriptRunning =\s*!readingWindow &&[\s\S]*runtimeSignal[\s\S]*runtimeTurnLatchRef\.current\.active/);
  assert.match(shell, /\.transcript-runtime-status \{[\s\S]*?display: flex;[\s\S]*?flex-direction: column;[\s\S]*?gap: var\(--transcript-body-gap\);[\s\S]*?overflow: visible;/);
  assert.match(shell, /\.transcript-runtime-status\[data-phase-empty="true"\]/);
  assert.match(shell, /\.transcript-runtime-status \{[\s\S]*?--transcript-body-gap:\s*var\(--runtime-status-gap, 4px\);[\s\S]*?min-height:\s*calc\([\s\S]*?var\(--turn-process-header-height, 34px\)[\s\S]*?var\(--transcript-body-gap\)[\s\S]*?var\(--chat-transcript-line-height, 24\.5px\)/);
  assert.match(transcript, /data-phase-empty=\{runtimePhase \? undefined : "true"\}/);
  assert.match(shell, /\.transcript-runtime-timing \{[\s\S]*?height:\s*var\(--turn-process-header-height, 34px\);[\s\S]*?min-height:\s*var\(--turn-process-header-height, 34px\);/);
  assert.match(shell, /\.transcript-runtime-phase > :is\(\.run-activity-indicator, \.planning-state-indicator\)[\s\S]*?height: var\(--chat-transcript-line-height, 24\.5px\);[\s\S]*?padding: 0;[\s\S]*?line-height: var\(--chat-reading-leading, var\(--leading-prose\)\);/);
  // A reconnect is transient, not a transcript event: the row must not survive
  // the attempt. Keep its DOM identity but do not reserve an empty line.
  assert.doesNotMatch(transcript, /reconnectRecordRef|PersistentReconnectRow|transcript-runtime-reconnect/);
  assert.match(shell, /\.turn-process > \.turn-process-runtime-phase\[data-phase-empty="true"\],[^{]*\{[^}]*display: none;/);
  assert.match(shell, /\.transcript-runtime-status\[data-phase-empty="true"\] > \.transcript-runtime-phase \{\s*height: 0;\s*min-height: 0;/);
  assert.doesNotMatch(transcript, /runtimeLaneHeldRef/);
});
