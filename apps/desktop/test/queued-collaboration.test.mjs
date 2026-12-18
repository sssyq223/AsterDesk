import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { extractQueuedCollaborationMessages } = await import("../src/lib/queued-collaboration.ts");
const { createSessionCollaborationService } = await import("../electron/main/services/session-collaboration.ts");

test("extractQueuedCollaborationMessages returns incoming queued messages in FIFO order without completion callbacks", () => {
  const items = extractQueuedCollaborationMessages({
    sessionId: "worker-1",
    title: "Worker",
    status: "running",
    observedAt: "2026-12-18T09:16:05Z",
    currentTask: {
      messageId: "msg-queued-early",
      senderSession: { sessionId: "assistant-1", title: "个人助手", available: true },
      text: "继续\n请检查",
      status: "queued",
      createdAt: "2026-12-18T09:16:01Z",
    },
    recentExchanges: [
      {
        messageId: "msg-queued-late",
        direction: "incoming",
        peer: { sessionId: "assistant-1", title: "个人助手", available: true },
        kind: "message",
        status: "queued",
        preview: "补充一步",
        createdAt: "2026-12-18T09:16:04Z",
      },
      {
        messageId: "msg-completion",
        direction: "incoming",
        peer: { sessionId: "other", title: "Worker 2", available: true },
        kind: "completion",
        status: "queued",
        preview: "{\"status\":\"completed\"}",
        createdAt: "2026-12-18T09:16:02Z",
      },
      {
        messageId: "msg-outgoing",
        direction: "outgoing",
        peer: { sessionId: "other", title: "Worker 2", available: true },
        kind: "task",
        status: "queued",
        preview: "outgoing task",
        createdAt: "2026-12-18T09:16:00Z",
      },
      {
        messageId: "msg-running",
        direction: "incoming",
        peer: { sessionId: "assistant-1", title: "个人助手", available: true },
        kind: "task",
        status: "running",
        preview: "already running",
        createdAt: "2026-12-18T09:15:00Z",
      },
    ],
  });

  assert.deepEqual(items, [
    {
      messageId: "msg-queued-early",
      senderTitle: "个人助手",
      senderSessionId: "assistant-1",
      preview: "继续 请检查",
      createdAt: "2026-12-18T09:16:01Z",
    },
    {
      messageId: "msg-queued-late",
      senderTitle: "个人助手",
      senderSessionId: "assistant-1",
      preview: "补充一步",
      createdAt: "2026-12-18T09:16:04Z",
    },
  ]);
  assert.deepEqual(extractQueuedCollaborationMessages(undefined), []);
});

test("sessionCollaboration.cancelQueued cancels only queued incoming messages for the target session", async () => {
  const calls = [];
  const cancelledInBridge = [];
  const stored = new Map([
    ["msg-queued", { id: "msg-queued", targetSessionId: "worker-1", status: "queued" }],
    ["msg-running", { id: "msg-running", targetSessionId: "worker-1", status: "running" }],
    ["msg-other", { id: "msg-other", targetSessionId: "worker-2", status: "queued" }],
  ]);
  const host = {
    async call(method, params) {
      calls.push([method, params]);
      if (method === "session.collaboration.message") {
        return { message: stored.get(params.messageId) ?? null };
      }
      if (method === "session.collaboration.cancel") {
        const msg = stored.get(params.messageId);
        if (msg) msg.status = "cancelled";
        return {
          sessionId: params.sessionId,
          cancelled: true,
          sessionRetained: true,
          messageIds: [params.messageId],
          runningTurnIds: [],
        };
      }
      if (method === "session.collaboration.pending") {
        return { messages: [] };
      }
      throw new Error(`unexpected method: ${method}`);
    },
  };
  const service = createSessionCollaborationService({
    getHost: () => host,
    getSidecar: () => null,
    getBridge: () => ({
      queue: {
        async cancelSessionMessage(sessionId, messageId) {
          cancelledInBridge.push([sessionId, messageId]);
        },
      },
      async interruptSessionMessage() {
        throw new Error("cancelQueued must never interrupt a running turn");
      },
    }),
    getActiveTurn: () => undefined,
    isQuitting: () => false,
    resolveLaunch: async () => { throw new Error("unused"); },
    onChanged() {},
    log() {},
  });

  const cancelled = await service.cancelQueued("worker-1", "msg-queued");
  assert.deepEqual(cancelled, { sessionId: "worker-1", messageId: "msg-queued", cancelled: true });
  assert.deepEqual(cancelledInBridge, [["worker-1", "msg-queued"]]);
  const cancelCall = calls.find(([method]) => method === "session.collaboration.cancel");
  assert.match(cancelCall?.[1]?.reason ?? "", /USER_CANCELLED/);
  assert.ok(calls.some(([method]) => method === "session.collaboration.pending"));

  const skippedRunning = await service.cancelQueued("worker-1", "msg-running");
  assert.deepEqual(skippedRunning, { sessionId: "worker-1", messageId: "msg-running", cancelled: false });
  assert.equal(calls.filter(([method]) => method === "session.collaboration.cancel").length, 1);

  await assert.rejects(
    () => service.cancelQueued("worker-1", "msg-other"),
    (err) => err?.errorCode === "NOT_FOUND" && /not found/i.test(err?.message ?? ""),
  );
});
