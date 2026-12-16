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
  // This is the entering-a-session frame: no verdict for this turn yet, so the
  // running layout must already be committed instead of switching next frame.
  assert.equal(
    resolveTranscriptRunning({
      readingWindow: false,
      runtimeSignal: false,
      latched: false,
      turnSettled: false,
      hasLiveTurn: true,
    }),
    true,
  );
});

test("a settled turn wins even with stale live rows", () => {
  assert.equal(
    resolveTranscriptRunning({
      readingWindow: false,
      runtimeSignal: false,
      latched: false,
      turnSettled: true,
      hasLiveTurn: true,
    }),
    false,
  );
});

test("a session that reported status earlier does not suppress a later live turn", () => {
  // The runtime keeps an idle status record after every finished turn. A new
  // turn clears latestTurnResults, so its live rows must decide the first
  // commit instead of waiting for the next runtime event.
  assert.equal(
    resolveTranscriptRunning({
      readingWindow: false,
      runtimeSignal: false,
      latched: false,
      turnSettled: false,
      hasLiveTurn: true,
    }),
    true,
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
        turnSettled: true,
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
      turnSettled: false,
      hasLiveTurn: true,
    }),
    false,
  );
});


test("runtime latch settles failed setup and preserves reconnect and retry boundaries",async()=>{
 const {advanceTranscriptTurnLatch:advance}=await import('../src/lib/transcript-live-turn.ts');
 let latch={sessionId:'s',active:false};
 const input={sessionId:'s',requestId:'u1',runtimeSignal:true};
 latch=advance(latch,input);assert.equal(latch.active,true);assert.equal(latch.turnId,undefined);
 latch=advance(latch,{...input,runtimeSignal:false,terminalTurnId:'setup-failure'});assert.equal(latch.active,false);
 latch=advance(latch,{...input,requestId:'u2',runtimeTurnId:'real'});
 latch=advance(latch,{...input,requestId:'u2',runtimeSignal:false});assert.equal(latch.active,true,'reconnect gap retains latch');
 latch=advance(latch,{...input,requestId:'u2',runtimeSignal:false,terminalTurnId:'older'});assert.equal(latch.active,true);
 latch=advance(latch,{...input,requestId:'u2',runtimeSignal:false,terminalTurnId:'real'});assert.equal(latch.active,false);
 latch=advance(latch,{...input,requestId:'u3'});assert.equal(latch.turnId,undefined,'retry must not retain old identity');
 latch=advance(latch,{...input,requestId:'u3',runtimeSignal:false,terminalTurnId:'second-setup-failure'});assert.equal(latch.active,false);
 latch=advance(latch,{...input,runtimeTurnId:'aborted'});
 latch=advance(latch,{...input,runtimeSignal:false,confirmedAbort:true});assert.equal(latch.active,false);
 latch=advance(latch,{sessionId:'other',runtimeSignal:false});assert.equal(latch.turnId,undefined);
});
