import { describe, expect, it } from "vitest";

import { createHostQueueStore, createHostSessionPort, fromHostQueueEntry, toSessionSummary } from "./host-ports.js";

describe("lightweight session metadata", () => {
  it("requests metadata only for get, but complete messages for history", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const port = createHostSessionPort(() => ({
      call: async <T>(method: string, params: unknown): Promise<T> => {
        calls.push({ method, params });
        return { session: { id: "s1", title: "Test", projectPath: null, mode: "agent", messages: [{ id: "m1", role: "user", content: "hello", createdAt: "2026-10-27T00:00:00Z" }] } } as T;
      },
    }));
    expect((await port.get("s1"))?.id).toBe("s1");
    expect(calls[0]).toEqual({ method: "session.get", params: { id: "s1", summaryOnly: true } });
    const page = await port.history("s1", { limit: 10 });
    expect(page?.items[0]?.id).toBe("m1");
    expect(calls[1]).toEqual({ method: "session.get", params: { id: "s1" } });
  });
});

describe("host ports", () => {
  it("maps a host session record to the Agent Host summary without leaking the absolute path", () => {
    const summary = toSessionSummary({
      id: "s1",
      title: "Fix build",
      projectId: "proj",
      projectPath: "/home/user/work/pi",
      mode: "plan",
      permissionMode: "accept-edits",
      planningState: "awaiting_approval",
      createdAt: "2026-09-18T00:00:00.000Z",
    });
    expect(summary).toEqual({
      id: "s1",
      title: "Fix build",
      projectId: "proj",
      workspaceLabel: "pi",
      mode: "plan",
      permissionMode: "accept-edits",
      planningState: "awaiting_approval",
      createdAt: "2026-09-18T00:00:00.000Z",
      updatedAt: "2026-09-18T00:00:00.000Z",
    });
    expect(toSessionSummary({ id: "x", mode: "weird", permissionMode: "yolo", planningState: "?" })).toMatchObject({
      mode: "agent",
      permissionMode: "ask",
      planningState: "inactive",
    });
  });

  it("pages history backwards from an item id", async () => {
    const messages = ["m1", "m2", "m3", "m4"].map((id) => ({
      id,
      role: "assistant" as const,
      content: id,
      createdAt: "2026-09-18T00:00:00.000Z",
      status: "complete" as const,
    }));
    const port = createHostSessionPort(() => ({
      async call<T>() {
        return { session: { id: "s1", messages } } as T;
      },
    }));
    const page = await port.history("s1", { limit: 2, beforeItemId: "m4" });
    expect(page.items.map((item) => item.id)).toEqual(["m2", "m3"]);
    expect(page.hasMore).toBe(true);
    const tail = await port.history("s1", { limit: 10 });
    expect(tail.items.map((item) => item.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(tail.hasMore).toBe(false);
    expect(await createHostSessionPort(() => null).get("s1")).toBeNull();
  });

  it("restores context independently of pages, excluding pre-compaction and delegate usage", async () => {
    const messages = [
      { id: "old", usage: { inputTokens: 90000 } },
      { id: "checkpoint" },
      { id: "peak", usage: { inputTokens: 42000 } },
      { id: "delegate", parentToolCallId: "task", usage: { inputTokens: 99999 } },
      { id: "last", usage: { inputTokens: 31000 } },
    ].map(message => ({ ...message, role: "assistant", content: message.id, createdAt: "2026-10-24T00:00:00Z", status: "complete" }));
    const port = createHostSessionPort(() => ({async call<T>(method: string) {
      return (method === "settings.get" ? {contextUsageDisplay: "remaining"} : {session: {id: "s", messages, compaction: {throughMessageId: "checkpoint"}}}) as T;
    }}));
    const page = await port.history("s", {limit: 1});
    expect(page.items.map(item => item.id)).toEqual(["last"]);
    expect(page.contextUsage).toEqual({contextTokens: 42000, display: "remaining"});
    expect((await port.history("s", {limit: 100})).contextUsage).toEqual(page.contextUsage);
  });

  it("round-trips queue records through the host-core RPC shape", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const store = createHostQueueStore(() => ({
      async call<T>(method: string, params: Record<string, unknown> = {}) {
        calls.push({ method, params });
        if (method === "session.queueList") {
          return {
            entries: [
              {
                id: "q1",
                sessionId: "s1",
                principal: "phone",
                inputHash: "h",
                content: "later",
                permissionMode: "auto",
                position: 1,
                priority: 2,
                createdAt: "2026-09-18T00:00:00.000Z",
              },
            ],
          } as T;
        }
        if (method === "session.queueRemove") return { removed: true } as T;
        if (method === "session.queueReorder") return { moved: false } as T;
        return {} as T;
      },
    }));
    const [record] = await store.listAll();
    expect(record).toMatchObject({ id: "q1", principalSubject: "phone", effectivePermissionMode: "auto", priority: 2 });
    expect(record?.createdAt).toBe(Date.parse("2026-09-18T00:00:00.000Z"));
    await store.push({ ...record!, attachments: [{ path: "/x", name: "x", kind: "file" }] });
    expect(calls.at(-1)?.params).toMatchObject({ id: "q1", principal: "phone", permissionMode: "auto" });
    expect(calls.at(-1)?.params).not.toHaveProperty("maxPerSession");
    expect(await store.remove("q1")).toBe(true);
    expect(await store.reorder!("q1", "up")).toBe(false);
    const target = { sessionId: "s1", targetId: "q2", placement: "after" as const };
    await store.reorder!("q1", target);
    expect(calls.at(-1)).toEqual({ method: "session.queueReorder", params: { id: "q1", direction: target } });
    expect(fromHostQueueEntry({ id: "q", sessionId: "s", principal: "p", inputHash: "h", content: "c", permissionMode: "nope", position: 1, createdAt: "bad" })).toMatchObject({
      effectivePermissionMode: "ask",
      createdAt: 0,
    });
  });

  it("passes an explicit bounded local capacity only when configured by the adapter", async () => {
    const calls: Record<string, unknown>[] = [];
    const store = createHostQueueStore(() => ({ async call<T>(_method: string, params: Record<string, unknown> = {}) {
      calls.push(params); return {} as T;
    } }), 100);
    await store.push({ id: "q1", sessionId: "s1", principalSubject: "desktop", content: "queued", inputHash: "hash", effectivePermissionMode: "ask", createdAt: 1 });
    expect(calls[0]).toMatchObject({ maxPerSession: 100, principal: "desktop" });
  });

  it("fails closed when the host is gone", async () => {
    const store = createHostQueueStore(() => null);
    expect(await store.listAll()).toEqual([]);
    await expect(store.remove("q1")).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE" });
  });
});

it("restores the stable immediate user ID from its durable retry key", () => {
  const record = fromHostQueueEntry({
    id: "queue-turn", sessionId: "s1", principal: "desktop", inputHash: "hash", content: "guide",
    idempotencyKey: "immediate:client-message-id", permissionMode: "ask", position: 1,
    createdAt: "2026-09-18T00:00:00.000Z",
    attachments: [{ kind: "image", path: "x.png", inlineData: "YWJj" }],
  });
  expect(record.userMessageId).toBe("client-message-id");
  expect(record.attachments?.[0]).toMatchObject({ inlineData: "YWJj" });
});
