import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSendVoiceTool } = await import("../electron/main/services/send-voice.ts");

function harness(assistant = true) {
  const requests = [];
  return {
    requests,
    send: createSendVoiceTool({
      isAssistantSession: async () => assistant,
      speech: { synthesize: async (request) => {
        requests.push(request);
        return { path: "session/speech.mp3", mimeType: "audio/mpeg", dataUrl: "data:audio/mpeg;base64,AAAA" };
      } },
    }),
  };
}

test("assistant voice invocation produces a serializable durable tool payload without inline bytes", async () => {
  const { send, requests } = harness();
  const receipt = await send({ sessionId: "assistant", args: { text: " A voice reply " } });
  assert.deepEqual(requests, [{ sessionId: "assistant", text: "A voice reply", dedicatedAudio: true }]);
  assert.deepEqual(JSON.parse(JSON.stringify(receipt.content)), {
    kind: "voice_message", version: 1, path: "session/speech.mp3", mimeType: "audio/mpeg", text: "A voice reply",
  });
  assert.equal(receipt.ok, true);
  assert.equal(JSON.stringify(receipt).includes("data:"), false);
});

test("ordinary sessions cannot invoke speech even with valid arguments", async () => {
  const { send, requests } = harness(false);
  await assert.rejects(send({ sessionId: "worker", args: { text: "reply" } }),
    (error) => error.errorCode === "PERMISSION_DENIED");
  assert.equal(requests.length, 0);
});

test("model cannot select session, endpoint, voice or credential", async () => {
  const { send, requests } = harness();
  for (const args of [null, [], {}, { text: " " }, { text: "x".repeat(16001) },
    { text: "reply", sessionId: "other" }, { text: "reply", endpoint: "https://other.test" },
    { text: "reply", voice: "other" }, { text: "reply", apiKey: "fixture" }]) {
    await assert.rejects(send({ sessionId: "assistant", args }));
  }
  assert.equal(requests.length, 0);
});

test("synthesis failures propagate instead of claiming delivery", async () => {
  const failure = new Error("Synthesis unavailable");
  const send = createSendVoiceTool({
    isAssistantSession: async () => true,
    speech: { synthesize: async () => { throw failure; } },
  });
  await assert.rejects(send({ sessionId: "assistant", args: { text: "reply" } }), (error) => error === failure);
});
