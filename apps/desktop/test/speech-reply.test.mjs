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
  const synthQueue = [];
  const controller = createSpeechReplyController({
    synthesize: (request) => {
      calls.push(request);
      const next = synthQueue.shift();
      if (next) return next.promise;
      return Promise.resolve({
        path: "/tmp/x.mp3",
        mimeType: "audio/mpeg",
        dataUrl: "data:audio/mpeg;base64,AA",
      });
    },
    createAudio: (dataUrl) => {
      const audio = {
        dataUrl,
        pauseCount: 0,
        onended: null,
        onerror: null,
        pause() {
          audio.pauseCount += 1;
        },
        play: () => (playError ? Promise.reject(playError) : Promise.resolve()),
      };
      created.push(audio);
      return audio;
    },
  });
  return { controller, calls, created, synthQueue };
}

test("loads the clip, plays it, and returns to idle when playback ends", async () => {
  const { controller, calls, created } = createHarness();
  const seen = [];
  const unsubscribe = controller.subscribe(() => seen.push(controller.getSnapshot()));

  await controller.toggle({ messageId: "m1", sessionId: "s1", text: "  你好  " });
  assert.deepEqual(calls, [{ sessionId: "s1", text: "你好" }]);
  assert.equal(created.length, 1);
  assert.equal(created[0].dataUrl, "data:audio/mpeg;base64,AA");
  assert.deepEqual(controller.getSnapshot(), { messageId: "m1", phase: "playing" });

  created[0].onended();
  assert.deepEqual(controller.getSnapshot(), { messageId: null, phase: "idle" });
  assert.deepEqual(seen.map((entry) => entry.phase), ["loading", "playing", "idle"]);
  unsubscribe();
});

test("clicking the same playing or loading reply stops it; another reply replaces it", async () => {
  const first = deferred();
  const { controller, calls, created, synthQueue } = createHarness();
  synthQueue.push(first);
  const firstToggle = controller.toggle({ messageId: "m1", sessionId: "s1", text: "one" });
  assert.deepEqual(controller.getSnapshot(), { messageId: "m1", phase: "loading" });

  await controller.toggle({ messageId: "m1", sessionId: "s1", text: "one" });
  assert.deepEqual(controller.getSnapshot(), { messageId: null, phase: "idle" });
  first.resolve({
    path: "/tmp/one.mp3",
    mimeType: "audio/mpeg",
    dataUrl: "data:audio/mpeg;base64,ONE",
  });
  await firstToggle;
  assert.equal(created.length, 0, "stale clip must not play after stop");
  assert.equal(calls.length, 1);

  await controller.toggle({ messageId: "m2", sessionId: "s1", text: "two" });
  assert.equal(created.length, 1);
  assert.deepEqual(controller.getSnapshot(), { messageId: "m2", phase: "playing" });

  const second = deferred();
  synthQueue.push(second);
  const pending = controller.toggle({ messageId: "m3", sessionId: "s1", text: "three" });
  assert.equal(created[0].pauseCount, 1, "starting another reply stops playback first");
  assert.deepEqual(controller.getSnapshot(), { messageId: "m3", phase: "loading" });
  second.resolve({
    path: "/tmp/three.mp3",
    mimeType: "audio/mpeg",
    dataUrl: "data:audio/mpeg;base64,THREE",
  });
  await pending;
  assert.equal(created.length, 2);
  assert.deepEqual(controller.getSnapshot(), { messageId: "m3", phase: "playing" });

  await controller.toggle({ messageId: "m3", sessionId: "s1", text: "three" });
  assert.equal(created[1].pauseCount, 1);
  assert.deepEqual(controller.getSnapshot(), { messageId: null, phase: "idle" });
});

test("stale synthesis results from an earlier reply never replace the current one", async () => {
  const slow = deferred();
  const fast = deferred();
  const { controller, created, synthQueue } = createHarness();
  synthQueue.push(slow, fast);
  const slowToggle = controller.toggle({ messageId: "m1", text: "slow" });
  const fastToggle = controller.toggle({ messageId: "m2", text: "fast" });
  fast.resolve({
    path: "/tmp/fast.mp3",
    mimeType: "audio/mpeg",
    dataUrl: "data:audio/mpeg;base64,FAST",
  });
  await fastToggle;
  assert.deepEqual(controller.getSnapshot(), { messageId: "m2", phase: "playing" });
  slow.resolve({
    path: "/tmp/slow.mp3",
    mimeType: "audio/mpeg",
    dataUrl: "data:audio/mpeg;base64,SLOW",
  });
  await slowToggle;
  assert.equal(created.length, 1);
  assert.equal(created[0].dataUrl, "data:audio/mpeg;base64,FAST");
  assert.deepEqual(controller.getSnapshot(), { messageId: "m2", phase: "playing" });
});

test("synthesis failures, missing audio, and playback failures surface as error state", async () => {
  const { controller, synthQueue } = createHarness();
  const rejected = deferred();
  synthQueue.push(rejected);
  const failed = controller.toggle({ messageId: "m1", text: "hi" });
  rejected.reject(new Error("SPEECH_NOT_CONFIGURED: synthesize is not configured"));
  await failed;
  assert.deepEqual(controller.getSnapshot(), {
    messageId: "m1",
    phase: "error",
    error: "SPEECH_NOT_CONFIGURED: synthesize is not configured",
  });

  const noAudio = deferred();
  synthQueue.push(noAudio);
  const missing = controller.toggle({ messageId: "m1", text: "hi" });
  noAudio.resolve({ path: "/tmp/big.mp3", mimeType: "audio/mpeg" });
  await missing;
  assert.equal(controller.getSnapshot().phase, "error");
  assert.equal(controller.getSnapshot().messageId, "m1");

  const broken = createHarness({ playError: new Error("play blocked") });
  await broken.controller.toggle({ messageId: "m2", text: "hi" });
  assert.equal(broken.controller.getSnapshot().phase, "error");
  assert.match(broken.controller.getSnapshot().error, /play blocked/);

  const empty = createHarness();
  await empty.controller.toggle({ messageId: "m3", text: "   " });
  assert.equal(empty.calls.length, 0);
  assert.equal(empty.controller.getSnapshot().phase, "error");

  let failedAudio;
  const elementFail = createSpeechReplyController({
    synthesize: async () => ({
      path: "/tmp/a.mp3",
      mimeType: "audio/mpeg",
      dataUrl: "data:audio/mpeg;base64,AA",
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
  await elementFail.toggle({ messageId: "m5", text: "hi" });
  assert.equal(elementFail.getSnapshot().phase, "playing");
  failedAudio.onerror();
  assert.equal(elementFail.getSnapshot().phase, "error");
  assert.equal(elementFail.getSnapshot().messageId, "m5");
});

test("assistant replies and settings mount the voice reply controls", () => {
  const turn = read("../src/features/chat/transcript/AssistantTurn.tsx");
  assert.equal((turn.match(/<SpeechReplyButton\b/g) ?? []).length, 3);
  assert.match(turn, /import \{ SpeechReplyButton \} from "\.\/SpeechReplyButton"/);
  assert.match(turn, /variant="chip"/);
  assert.match(turn, /messageId=\{actionMessage!\.id\}/);
  assert.match(turn, /sessionId=\{decisionSessionId\}/);

  const button = read("../src/features/chat/transcript/SpeechReplyButton.tsx");
  assert.match(button, /state\.settings\?\.speech\?\.synthesize/);
  assert.match(button, /speechReplyController\.toggle/);
  assert.match(button, /t\("chat\.speakReply"\)/);
  assert.match(button, /t\("chat\.speakReplyStop"\)/);
  assert.match(button, /t\("chat\.speakReplyLoading"\)/);
  assert.match(button, /t\("chat\.speakReplyFailed"\)/);

  const settingsPage = read("../src/features/settings/SettingsPage.tsx");
  assert.match(
    settingsPage,
    /<SpeechReplyCard settings=\{settings\} saveSettings=\{saveSettings\} \/>/,
  );
  const card = read("../src/features/settings/speech-reply-card.tsx");
  assert.match(card, /settings\.speech\?\.synthesize/);
  assert.match(card, /synthesize: bindingFromDraft\(draft\)/);
  assert.match(card, /t\("settings\.speechReplyTitle"\)/);
  assert.match(card, /t\("settings\.speechReplyProtocol"\)/);
  assert.match(card, /OAUTH_AUTH_KIND/);
  assert.match(card, /useAppStore\(\(state\) => state\.providers\)/);
  assert.match(card, /refreshProviders\(\)/);
  assert.doesNotMatch(card, /api\.listProviders/);

  for (const locale of ["en", "de", "es", "fr", "ko", "tr", "zh-CN", "zh-TW"]) {
    const source = read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    for (const key of [
      "speakReply",
      "speakReplyStop",
      "speakReplyLoading",
      "speakReplyFailed",
      "speechReplyTitle",
      "speechReplyProvider",
      "speechReplyProtocol",
      "speechReplyModel",
      "speechReplyVoice",
      "speechReplyClear",
    ]) {
      assert.match(source, new RegExp(`"?${key}"?:`), `${locale} is missing ${key}`);
    }
  }
});
