import { describe, expect, it } from "vitest";

import { createHostQueueStore, createHostSessionPort, fromHostQueueEntry, toSessionSummary } from "./host-ports.js";

describe("lightweight session metadata", () => {
  it("opens assistant messages without waiting for context reconstruction and reads usage separately", async () => {
    const calls: string[] = [];
    const host = { async call<T>(method: string, params: Record<string, unknown> = {}) {
      calls.push(method);
      if (method === "settings.get") return {contextUsageDisplay: "used"} as T;
      if (method === "session.getContext") return {contextTokens: 42} as T;
      if (!params.summaryOnly) expect(params).toMatchObject({strictHistory: true, toolContentLimit: 2048});
      return {session: {id: "a", personalAssistant: true, messages: [{id: "reply"}]}} as T;
    }};
    const port = createHostSessionPort(() => host);
    expect(await port.get("a")).toMatchObject({personalAssistant: true});
    expect((await port.history("a", {limit: 50, projection: "messages"})).items[0]?.id).toBe("reply");
    expect(calls).toEqual(["session.get", "session.get"]);
    expect(await port.history("a", {limit: 1, projection: "usage"})).toEqual({
      items: [], hasMore: false, contextUsage: {contextTokens: 42, display: "used"},
    });
    expect(calls.slice(2)).toEqual(["session.get", "session.getContext", "settings.get"]);
  });

  it("requests metadata for get and a bounded canonical history window", async () => {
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
    expect(calls[1]).toEqual({ method: "session.get", params: { id: "s1", messageLimit: 10, strictHistory: true, historyByteBudget: 524_288, contentLimit: 16_000, toolContentLimit: 8_000 } });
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
    const calls: Array<{method: string; params: Record<string, unknown>}> = [];
    const host = {
      async call<T>(method: string, params: Record<string, unknown> = {}) {
        calls.push({method, params});
        if (method === "settings.get") return {} as T;
        if (method === "session.getContext") return {contextTokens: 42} as T;
        expect(params.messageLimit).toBeTypeOf("number");
        const position = typeof params.messageAround === "string" ? messages.findIndex(message => message.id === params.messageAround) : -1;
        const end = position >= 0 ? position + 1 : typeof params.messageBefore === "number" ? params.messageBefore : messages.length;
        const start = position >= 0 ? 0 : Math.max(0, end - Number(params.messageLimit));
        return { session: { id: "s1", updatedAt: "v1", messageCount: messages.length, messageStart: start, messageEnd: end, hasMoreBefore: start > 0, messages: messages.slice(start, end) } } as T;
      },
    };
    const port = createHostSessionPort(() => host);
    const page = await port.history("s1", { limit: 2, beforeItemId: "m4" });
    expect(page.items.map((item) => item.id)).toEqual(["m2", "m3"]);
    expect(page.hasMore).toBe(true);
    expect(calls.slice(0, 2)).toEqual([
      {method: "session.get", params: {id: "s1", messageAround: "m4", messageLimit: 1, strictHistory: true, historyByteBudget: 524_288}},
      {method: "session.get", params: {id: "s1", messageBefore: 3, messageLimit: 2, strictHistory: true, historyByteBudget: 524_288, contentLimit: 16_000, toolContentLimit: 8_000}},
    ]);
    const head = await port.history("s1", {limit: 2, beforeItemId: "m1"});
    expect(head.items).toEqual([]);
    expect(head.hasMore).toBe(false);
    const tail = await port.history("s1", { limit: 10 });
    expect(tail.items.map((item) => item.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(tail.hasMore).toBe(false);
    expect(calls.filter(call => call.method === "session.getContext")).toHaveLength(1);
    expect(await createHostSessionPort(() => null).get("s1")).toBeNull();
  });

  it("ends pagination when the rendered anchor was removed instead of returning the latest page", async () => {
    const calls: string[] = [];
    const port = createHostSessionPort(() => ({async call<T>(method: string) {
      calls.push(method);
      return {session: null} as T;
    }}));
    expect(await port.history("s", {limit: 100, beforeItemId: "deleted"})).toEqual({items: [], hasMore: false});
    expect(calls).toEqual(["session.get"]);
  });

  it("advances opaque cursors across empty physical pages and isolates sessions", async () => {
    const calls: Record<string, unknown>[] = [];
    const port = createHostSessionPort(() => ({ async call<T>(method: string, params: Record<string, unknown> = {}) {
      if (method !== "session.get") return {} as T;
      calls.push(params);
      const end = Number(params.messageBefore ?? 20);
      return { session: { id: "s", messages: [], messageStart: end - 2, messageEnd: end, hasMoreBefore: true, historyTurns: [] } } as T;
    } }));
    const first = await port.history("s", { limit: 2 });
    expect(first.hasMore).toBe(true); expect(first.items).toEqual([]);
    const second = await port.history("s", { limit: 2, beforeCursor: first.nextCursor });
    expect(calls[1].messageBefore).toBe(18); expect(second.nextCursor).not.toBe(first.nextCursor);
    await expect(port.history("other", { limit: 2, beforeCursor: first.nextCursor })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(port.history("s", { limit: 2, beforeCursor: "invalid" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(calls).toHaveLength(2);
  });

  it("reads bounded message chunks without restoring session history", async () => {
    const calls: unknown[] = [];
    const port = createHostSessionPort(() => ({ async call<T>(method: string, params: unknown) {
      calls.push({ method, params }); return { text: "original", nextOffset: 8 } as T;
    } }));
    expect(await port.readMessageChunk!("s", "m", 0, 999_999)).toEqual({ text: "original", nextOffset: 8 });
    expect(calls).toEqual([{ method: "session.getMessageChunk", params: { id: "s", messageId: "m", offset: 0, limit: 16_384, projection: "display" } }]);
  });

  it("restores page-independent authoritative context usage and refreshes changed sessions", async () => {
    let revision = "v1", tokens = 42000, reads = 0;
    const host = {async call<T>(method: string, params: Record<string, unknown> = {}) {
      if (method === "settings.get") return {contextUsageDisplay: "remaining"} as T;
      if (method === "session.getContext") { expect(params).toEqual({id: "s", usageOnly: true}); reads++; return {contextTokens: tokens} as T; }
      return {session: {id: "s", updatedAt: revision, messageCount: 5, messageStart: 4, hasMoreBefore: true, messages: [{id: "last", role: "assistant", content: "last", createdAt: "2026-10-24T00:00:00Z", usage: {inputTokens: 31000}}]}} as T;
    }};
    const port = createHostSessionPort(() => host);
    const page = await port.history("s", {limit: 1});
    expect(page.items.map(item => item.id)).toEqual(["last"]);
    expect(page.contextUsage).toEqual({contextTokens: 42000, display: "remaining"});
    expect((await port.history("s", {limit: 100})).contextUsage).toEqual(page.contextUsage);
    expect(reads).toBe(1);
    revision = "v2"; tokens = 43000;
    expect((await port.history("s", {limit: 1})).contextUsage?.contextTokens).toBe(43000);
    expect(reads).toBe(2);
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
