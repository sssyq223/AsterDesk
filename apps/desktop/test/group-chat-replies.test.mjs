import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { runGroupChatReplies } = await import("../electron/main/services/group-chat-replies.ts");

const roles = [
  { roleId: "first", displayName: "First", instructions: "Review" },
  { roleId: "second", displayName: "Second", instructions: "Summarize" },
];

function dependencies({ complete, persisted, emitted }) {
  return {
    getHost: () => ({
      call: async (method, params) => {
        if (method === "session.get") return { session: { conversationKind: "group" } };
        if (method === "settings.get") return {};
        if (method === "session.appendMessage") {
          persisted.push({ message: params.message, turnId: params.turnId });
          return {};
        }
        throw new Error(`Unexpected host method: ${method}`);
      },
    }),
    resolveAgentRuntimeLaunch: async (_sessionId, _session, _settings, options) => ({
      providerId: options.providerId ?? "provider-1",
      modelId: options.modelId ?? "model-1",
      sidecarParams: {
        provider: { id: "provider-1", api: "test", baseUrl: "https://example.invalid", authKind: "api_key" },
        thinkingLevel: "off",
      },
    }),
    completeOneShot: complete,
    vendorOAuth: {},
    emitAgentEvent: (event) => emitted.push(event),
  };
}

test("group replies persist and emit in role order with speaker and durable turn identity", async () => {
  const persisted = [];
  const emitted = [];
  const replies = ["First reply", "Second reply"];
  const result = await runGroupChatReplies({
    sessionId: "session-1",
    requestId: "request-1",
    turnId: "turn-1",
    utterances: [{ messageId: "user-1", content: "Discuss this" }],
    roles,
  }, dependencies({ complete: async () => ({ text: replies.shift() }), persisted, emitted }));

  assert.deepEqual(result.map((message) => message.agentName), ["First", "Second"]);
  assert.deepEqual(persisted.map(({ message }) => message.content), ["First reply", "Second reply"]);
  assert.deepEqual(persisted.map(({ turnId }) => turnId), ["turn-1", "turn-1"]);
  assert.deepEqual(emitted.filter(({ event }) => event.type === "message_end").map(({ event }) => event.message.agentName), ["First", "Second"]);
  assert.ok(emitted.every((event) => event.turnId === "turn-1"));
});

test("a failed role leaves earlier durable replies available", async () => {
  const persisted = [];
  const emitted = [];
  let calls = 0;
  await assert.rejects(runGroupChatReplies({
    sessionId: "session-1",
    requestId: "request-2",
    turnId: "turn-2",
    utterances: [{ messageId: "user-2", content: "Discuss this" }],
    roles,
  }, dependencies({
    complete: async () => {
      calls += 1;
      if (calls === 2) throw new Error("second role failed");
      return { text: "First reply" };
    },
    persisted,
    emitted,
  })), /second role failed/);

  assert.deepEqual(persisted.map(({ message }) => message.agentName), ["First"]);
  assert.deepEqual(emitted.filter(({ event }) => event.type === "message_end").map(({ event }) => event.message.agentName), ["First"]);
});
