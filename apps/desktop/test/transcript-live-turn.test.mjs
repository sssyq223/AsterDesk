import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveTranscriptRunning,
  transcriptHasLiveTurn,
} from "../src/lib/transcript-live-turn.ts";

test("a streaming assistant message marks a live turn", () => {
  assert.equal(
    transcriptHasLiveTurn([
      { status: "complete" },
      { status: "streaming" },
    ]),
    true,
  );
});

test("a running tool row marks a live turn", () => {
  assert.equal(
    transcriptHasLiveTurn([{ status: "complete", toolStatus: "running" }]),
    true,
  );
});

test("a settled transcript has no live turn", () => {
  assert.equal(
    transcriptHasLiveTurn([
      { status: "complete", toolStatus: "success" },
      { status: "complete" },
    ]),
    false,
  );
});

test("an empty transcript has no live turn", () => {
  assert.equal(transcriptHasLiveTurn([]), false);
});

test("the transcript's own live rows stand in before the runtime reports", () => {
  // This is the entering-a-session frame: no status has arrived, so the
  // running layout must already be committed instead of switching next frame.
  assert.equal(
    resolveTranscriptRunning({
      readingWindow: false,
      runtimeSignal: false,
      latched: false,
      runtimeReported: false,
      hasLiveTurn: true,
    }),
    true,
  );
});

test("a reported idle session settles even with stale live rows", () => {
  assert.equal(
    resolveTranscriptRunning({
      readingWindow: false,
      runtimeSignal: false,
      latched: false,
      runtimeReported: true,
      hasLiveTurn: true,
    }),
    false,
  );
});

test("the runtime signal and the latch still win", () => {
  for (const input of [
    { runtimeSignal: true, latched: false },
    { runtimeSignal: false, latched: true },
  ]) {
    assert.equal(
      resolveTranscriptRunning({
        readingWindow: false,
        runtimeReported: true,
        hasLiveTurn: false,
        ...input,
      }),
      true,
    );
  }
});

test("a reading window never paints the live layout", () => {
  assert.equal(
    resolveTranscriptRunning({
      readingWindow: true,
      runtimeSignal: true,
      latched: true,
      runtimeReported: false,
      hasLiveTurn: true,
    }),
    false,
  );
});
