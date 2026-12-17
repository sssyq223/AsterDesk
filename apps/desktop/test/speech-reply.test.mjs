import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSpeechReplyController } = await import("../src/lib/speech-reply.ts");

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness({ playError } = {}) {
  const calls = [];
  const created = [];
  const loadQueue = [];
  const playQueue = [];
  const controller = createSpeechReplyController({
    load: (request) => {
      calls.push(request);
      const next = loadQueue.shift();
      if (next) return next.promise;
      return Promise.resolve({
        path: "/tmp/x.mp3",
        mimeType: "audio/mpeg",
        url: "app-file://voice/s1/AA",
      });
    },
    createAudio: (dataUrl) => {
      const audio = {
        url: dataUrl,
        pauseCount: 0,
        playCount: 0,
        currentTime: 0,
        duration: NaN,
        onloadedmetadata: null,
        ondurationchange: null,
        ontimeupdate: null,
        onended: null,
        onerror: null,
        pause() {
          audio.pauseCount += 1;
        },
        play: () => {
          audio.playCount += 1;
          const next = playQueue.shift();
          return next ? next.promise : playError ? Promise.reject(playError) : Promise.resolve();
        },
      };
      created.push(audio);
      return audio;
    },
  });
  return { controller, calls, created, loadQueue, playQueue };
}

test("media progress counts down, pauses, resumes, clamps and detaches stale events", async () => {
  const { controller, created, calls } = createHarness();
  const input = { sessionId: "s1", messageId: "m1", text: "one" };
  await controller.toggle(input);
  const clip = created[0];
  clip.duration = 65.2;
  clip.onloadedmetadata();
  assert.equal(controller.getSnapshot().remaining, 65.2);
  const progress = clip.ontimeupdate;
  clip.currentTime = 17.5;
  progress();
  assert.equal(Math.ceil(controller.getSnapshot().remaining), 48);
  await controller.toggle(input);
  clip.currentTime = 18;
  progress();
  assert.equal(Math.ceil(controller.getSnapshot().remaining), 48, "paused media events do not move the countdown");
  clip.currentTime = 17.5;
  await controller.toggle(input);
  assert.equal(Math.ceil(controller.getSnapshot().remaining), 48, "resume preserves the current position");
  clip.currentTime = 25.2;
  progress();
  assert.equal(controller.getSnapshot().remaining, 40);
  clip.currentTime = 99;
  progress();
  assert.equal(controller.getSnapshot().remaining, 0);
  clip.onended();
  assert.equal(controller.getSnapshot().phase, "idle");
  assert.equal(clip.ontimeupdate, null);
  await controller.toggle({ ...input, messageId: "m2" });
  const next = controller.getSnapshot();
  progress();
  assert.equal(controller.getSnapshot(), next, "a released clip cannot update the next reply");
  controller.dispose();
  assert.equal(created[1].ontimeupdate, null);
  assert.equal(calls.length, 2);
});

test("loads the clip, plays it, and returns to idle when playback ends", async () => {
  const { controller, calls, created } = createHarness();
  const seen = [];
  const unsubscribe = controller.subscribe(() => seen.push(controller.getSnapshot()));

  await controller.toggle({ messageId: "m1", sessionId: "s1", text: "  你好  " });
  assert.deepEqual(calls, [{ sessionId: "s1", messageId: "m1" }]);
  assert.equal(created.length, 1);
  assert.equal(created[0].url, "app-file://voice/s1/AA");
  assert.deepEqual(controller.getSnapshot(), { messageId: "m1", phase: "playing" });

  created[0].onended();
  assert.deepEqual(controller.getSnapshot(), { messageId: null, phase: "idle" });
  assert.deepEqual(seen.map((entry) => entry.phase), ["loading", "playing", "idle"]);
  unsubscribe();
});

test("clicking a loading reply cancels it; another reply replaces playback", async () => {
  const first = deferred();
  const { controller, calls, created, loadQueue } = createHarness();
  loadQueue.push(first);
  const firstToggle = controller.toggle({ messageId: "m1", sessionId: "s1", text: "one" });
  assert.deepEqual(controller.getSnapshot(), { messageId: "m1", phase: "loading" });

  await controller.toggle({ messageId: "m1", sessionId: "s1", text: "one" });
  assert.deepEqual(controller.getSnapshot(), { messageId: null, phase: "idle" });
  first.resolve({
    path: "/tmp/one.mp3",
    mimeType: "audio/mpeg",
    url: "app-file://voice/s1/ONE",
  });
  await firstToggle;
  assert.equal(created.length, 0, "stale clip must not play after stop");
  assert.equal(calls.length, 1);

  await controller.toggle({ messageId: "m2", sessionId: "s1", text: "two" });
  assert.equal(created.length, 1);
  assert.deepEqual(controller.getSnapshot(), { messageId: "m2", phase: "playing" });

  const second = deferred();
  loadQueue.push(second);
  const pending = controller.toggle({ messageId: "m3", sessionId: "s1", text: "three" });
  assert.equal(created[0].pauseCount, 1, "starting another reply stops playback first");
  assert.deepEqual(controller.getSnapshot(), { messageId: "m3", phase: "loading" });
  second.resolve({
    path: "/tmp/three.mp3",
    mimeType: "audio/mpeg",
    url: "app-file://voice/s1/THREE",
  });
  await pending;
  assert.equal(created.length, 2);
  assert.deepEqual(controller.getSnapshot(), { messageId: "m3", phase: "playing" });

  await controller.toggle({ messageId: "m3", sessionId: "s1", text: "three" });
  assert.equal(created[1].pauseCount, 1);
  assert.deepEqual(controller.getSnapshot(), { messageId: "m3", phase: "paused" });
});

test("stale synthesis results from an earlier reply never replace the current one", async () => {
  const slow = deferred();
  const fast = deferred();
  const { controller, created, loadQueue } = createHarness();
  loadQueue.push(slow, fast);
  const slowToggle = controller.toggle({ sessionId: "s1", messageId: "m1", text: "slow" });
  const fastToggle = controller.toggle({ sessionId: "s1", messageId: "m2", text: "fast" });
  fast.resolve({
    path: "/tmp/fast.mp3",
    mimeType: "audio/mpeg",
    url: "app-file://voice/s1/FAST",
  });
  await fastToggle;
  assert.deepEqual(controller.getSnapshot(), { messageId: "m2", phase: "playing" });
  slow.resolve({
    path: "/tmp/slow.mp3",
    mimeType: "audio/mpeg",
    url: "app-file://voice/s1/SLOW",
  });
  await slowToggle;
  assert.equal(created.length, 1);
  assert.equal(created[0].url, "app-file://voice/s1/FAST");
  assert.deepEqual(controller.getSnapshot(), { messageId: "m2", phase: "playing" });
});

test("synthesis failures, missing audio, and playback failures surface as error state", async () => {
  const { controller, loadQueue } = createHarness();
  const rejected = deferred();
  loadQueue.push(rejected);
  const failed = controller.toggle({ sessionId: "s1", messageId: "m1", text: "hi" });
  rejected.reject(new Error("SPEECH_NOT_CONFIGURED: synthesize is not configured"));
  await failed;
  assert.deepEqual(controller.getSnapshot(), {
    messageId: "m1",
    phase: "error",
    error: "SPEECH_NOT_CONFIGURED: synthesize is not configured",
  });

  const noAudio = deferred();
  loadQueue.push(noAudio);
  const missing = controller.toggle({ sessionId: "s1", messageId: "m1", text: "hi" });
  noAudio.resolve({ path: "/tmp/big.mp3", mimeType: "audio/mpeg" });
  await missing;
  assert.equal(controller.getSnapshot().phase, "error");
  assert.equal(controller.getSnapshot().messageId, "m1");

  const broken = createHarness({ playError: new Error("play blocked") });
  await broken.controller.toggle({ sessionId: "s1", messageId: "m2", text: "hi" });
  assert.equal(broken.controller.getSnapshot().phase, "error");
  assert.match(broken.controller.getSnapshot().error, /play blocked/);

  const empty = createHarness();
  await empty.controller.toggle({ sessionId: "s1", messageId: "m3", text: "   " });
  assert.equal(empty.calls.length, 0);
  assert.equal(empty.controller.getSnapshot().phase, "error");

  let failedAudio;
  const elementFail = createSpeechReplyController({
    load: async () => ({
      path: "/tmp/a.mp3",
      mimeType: "audio/mpeg",
      url: "app-file://voice/s1/AA",
    }),
    createAudio: () => {
      failedAudio = {
        pauseCount: 0,
        onended: null,
        onerror: null,
        pause() {},
        play: async () => {},
      };
      return failedAudio;
    },
  });
  await elementFail.toggle({ sessionId: "s1", messageId: "m5", text: "hi" });
  assert.equal(elementFail.getSnapshot().phase, "playing");
  failedAudio.onerror();
  assert.equal(elementFail.getSnapshot().phase, "error");
  assert.equal(elementFail.getSnapshot().messageId, "m5");
});

test("only persisted voice messages mount voice controls; Audio settings are independent of chat providers", () => {
  const turn = read("../src/features/chat/transcript/AssistantTurn.tsx");
  assert.match(turn, /<VoiceMessageBubble/);
  assert.doesNotMatch(read("../src/features/chat/transcript/StreamingAssistantMessage.tsx"), /SpeechReplyContent|voiceReply/);
  const card = read("../src/features/settings/speech-reply-card.tsx");
  assert.match(card, /api\.setAudioConfig/);
  assert.doesNotMatch(card, /providerId|useAppStore|speech\.synthesize/);
  for (const locale of ["en", "de", "es", "fr", "ko", "tr", "zh-CN", "zh-TW"]) {
    const source = read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    for (const key of ["audioTitle", "audioDesc", "audioEndpoint", "audioKeyHelp", "audioKeySaved"]) {
      assert.ok(source.includes(key), locale + " is missing " + key);
    }
  }
});

test("playing pauses and resumes the same clip at its current position without synthesis", async () => {
  const { controller, calls, created } = createHarness();
  const input = { sessionId: "s1", messageId: "m1", text: "one" };
  await controller.toggle(input);
  const clip = created[0];
  clip.currentTime = 4.25;
  await controller.toggle(input);
  assert.equal(controller.getSnapshot().phase, "paused");
  assert.equal(clip.pauseCount, 1);
  assert.equal(clip.currentTime, 4.25);
  await controller.toggle(input);
  assert.equal(controller.getSnapshot().phase, "playing");
  assert.equal(clip.currentTime, 4.25);
  assert.equal(clip.playCount, 2);
  assert.equal(created.length, 1);
  assert.equal(calls.length, 1);
  await controller.toggle(input);
  await controller.toggle({ sessionId: "s1", messageId: "m2", text: "two" });
  assert.equal(clip.onended, null);
  assert.equal(clip.onerror, null);
  assert.equal(controller.getSnapshot().messageId, "m2");
});

test("metadata exposes finite duration in seconds while playing and paused; stop detaches events", async () => {
  const { controller, created } = createHarness();
  const input = { sessionId: "s1", messageId: "m1", text: "one" };
  await controller.toggle(input);
  const clip = created[0];
  assert.equal(controller.getSnapshot().duration, undefined);
  clip.duration = Infinity;
  clip.onloadedmetadata();
  assert.equal(controller.getSnapshot().duration, undefined);
  clip.duration = 12.75;
  clip.onloadedmetadata();
  assert.equal(controller.getSnapshot().duration, 12.75);
  await controller.toggle(input);
  assert.equal(controller.getSnapshot().duration, 12.75);
  clip.duration = 13;
  clip.ondurationchange();
  assert.equal(controller.getSnapshot().duration, 13);
  const staleMetadata = clip.onloadedmetadata;
  controller.stop();
  assert.equal(clip.onloadedmetadata, null);
  assert.equal(clip.ondurationchange, null);
  staleMetadata();
  assert.deepEqual(controller.getSnapshot(), { messageId: null, phase: "idle" });
});

test("stop and dispose invalidate pending play and stale element events", async () => {
  for (const action of ["stop", "dispose"]) {
    const { controller, created, playQueue } = createHarness();
    const pending = deferred();
    playQueue.push(pending);
    const playing = controller.toggle({ sessionId: "s1", messageId: "m1", text: "one" });
    await Promise.resolve();
    const clip = created[0];
    const staleEnd = clip.onended;
    const staleError = clip.onerror;
    controller[action]();
    pending.resolve();
    await playing;
    staleEnd();
    staleError();
    assert.ok(clip.pauseCount >= 1);
    assert.deepEqual(controller.getSnapshot(), { messageId: null, phase: "idle" });
  }
});

test("stale resume fulfillment or rejection cannot stop or overwrite a newer resume", async () => {
  for (const reject of [false, true]) {
    const { controller, created, calls, playQueue } = createHarness();
    const input = { sessionId: "s1", messageId: "m1", text: "one" };
    await controller.toggle(input);
    await controller.toggle(input);
    const pending = deferred();
    playQueue.push(pending);
    const resuming = controller.toggle(input);
    await controller.toggle(input);
    assert.equal(controller.getSnapshot().phase, "paused");
    await controller.toggle(input);
    const pauses = created[0].pauseCount;
    if (reject) pending.reject(new Error("interrupted old play"));
    else pending.resolve();
    await resuming;
    assert.equal(controller.getSnapshot().phase, "playing");
    assert.equal(created[0].pauseCount, pauses);
    assert.equal(calls.length, 1);
  }
});

test("resume failure releases the clip and allows a fresh synthesis", async () => {
  const { controller, created, calls, playQueue } = createHarness();
  const input = { sessionId: "s1", messageId: "m1", text: "one" };
  await controller.toggle(input);
  await controller.toggle(input);
  const rejected = deferred();
  playQueue.push(rejected);
  const resume = controller.toggle(input);
  rejected.reject(new Error("resume blocked"));
  await resume;
  assert.equal(controller.getSnapshot().phase, "error");
  assert.match(controller.getSnapshot().error, /resume blocked/);
  assert.equal(created[0].onended, null);
  await controller.toggle(input);
  assert.equal(controller.getSnapshot().phase, "playing");
  assert.equal(calls.length, 2);
});


test("dispose cancels synthesis and prevents future requests", async () => {
  const { controller, calls, created, loadQueue } = createHarness();
  const pending = deferred();
  loadQueue.push(pending);
  const toggle = controller.toggle({ sessionId: "s1", messageId: "m1", text: "one" });
  controller.dispose();
  pending.resolve({ url: "app-file://voice/s1/AA" });
  await toggle;
  await controller.toggle({ sessionId: "s1", messageId: "m2", text: "two" });
  assert.equal(created.length, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(controller.getSnapshot(), { messageId: null, phase: "idle" });
});

test("replacing a pending play ignores both stale fulfillment and rejection", async () => {
  for (const reject of [false, true]) {
    const { controller, created, playQueue } = createHarness();
    const pending = deferred();
    playQueue.push(pending);
    const first = controller.toggle({ sessionId: "s1", messageId: "m1", text: "one" });
    await Promise.resolve();
    const clip = created[0];
    const staleError = clip.onerror;
    await controller.toggle({ sessionId: "s1", messageId: "m2", text: "two" });
    if (reject) pending.reject(new Error("old clip interrupted"));
    else pending.resolve();
    await first;
    staleError();
    assert.ok(clip.pauseCount >= 1);
    assert.equal(created[1].pauseCount, 0);
    assert.deepEqual(controller.getSnapshot(), { messageId: "m2", phase: "playing" });
  }
});
