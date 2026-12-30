import { describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  AgentEventEnvelope,
  AskToolResolution,
  RacpEventEnvelope,
  RacpHistoryTurn,
  RacpItemSummary,
  UiMessage,
} from "@asterdesk/shared";

import { AgentHost } from "./agent-host.js";
import type { ApprovalPort, PendingToolRequest } from "./approvals.js";
import {
  MemoryQueueStore,
  type Clock,
  type IdSource,
  type Principal,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
  type TurnStartRequest,
  type TurnSteerRequest,
} from "./ports.js";

class FixedClock implements Clock {
  constructor(public current = Date.parse("2026-09-10T00:00:00.000Z")) {}
  now(): number {
    return this.current;
  }
}

class SeqIds implements IdSource {
  private counter = 0;
  next(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter}`;
  }
}

class FakeRuntime implements RuntimePort {
  prompts: TurnStartRequest[] = [];
  steers: TurnSteerRequest[] = [];
  stops: string[] = [];
  aborts: Array<{ sessionId: string; turnId?: string }> = [];
  inputs: AskToolResolution[] = [];
  private counter = 0;
  failNext = false;
  /** When true, `steer` refuses so the promoted block must fall back. */
  refuseSteers = false;
  async prompt(request: TurnStartRequest): Promise<{ turnId: string }> {
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error("runtime rejected"), { code: "AGENT_UNAVAILABLE" });
      throw Object.assign(new Error("runtime rejected"), { code: "AGENT_UNAVAILABLE" });
    }
    this.prompts.push(request);
    this.counter += 1;
    return { turnId: `rt_${this.counter}` };
  }

  async steer(request: TurnSteerRequest): Promise<{ accepted: boolean }> {
    if (this.refuseSteers) return { accepted: false };
    this.steers.push(request);
    return { accepted: true };
  }
  async stop(sessionId: string): Promise<{ requested: boolean }> {
    this.stops.push(sessionId);
    return { requested: true };
  }
  async abort(sessionId: string, turnId?: string): Promise<void> {
    this.aborts.push({ sessionId, turnId });
  }
  async respondInput(resolution: AskToolResolution): Promise<void> {
    this.inputs.push(resolution);
  }
}

class FakeSessions implements SessionPort {
  summaries = new Map<string, SessionSummary>();
  items: RacpItemSummary[] = [];
  async get(sessionId: string): Promise<SessionSummary | null> {
    return this.summaries.get(sessionId) ?? null;
  }
  async history(): ReturnType<SessionPort["history"]> {
    return { items: this.items, hasMore: false };
  }
}

class FakeApprovals implements ApprovalPort {
  tool: Array<{ requestId: string; decision: string }> = [];
  contract: Array<Record<string, unknown>> = [];
  pending: PendingToolRequest[] = [];
  async resolveTool(requestId: string, decision: "allow-once" | "allow-session" | "deny"): Promise<void> {
    this.tool.push({ requestId, decision });
  }
  async resolveContract(input: Record<string, unknown>): Promise<void> {
    this.contract.push(input);
  }
  async listPendingTools(sessionId?: string): Promise<PendingToolRequest[]> {
    return this.pending.filter((request) => !sessionId || request.sessionId === sessionId);
  }
}

const owner: Principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };
const controller: Principal = { subject: "phone", roles: ["controller"] };
const approver: Principal = { subject: "reviewer", roles: ["approver"] };
const viewer: Principal = { subject: "watcher", roles: ["viewer"] };

function summary(id: string, permissionMode: SessionSummary["permissionMode"] = "ask"): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    projectId: "proj",
    mode: "agent",
    permissionMode,
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  };
}

function message(id: string, content: string, status: UiMessage["status"] = "streaming"): UiMessage {
  return { id, role: "assistant", content, createdAt: "2026-09-10T00:00:00.000Z", status };
}

function envelope(sessionId: string, turnId: string | undefined, event: AgentEvent): AgentEventEnvelope {
  return { sessionId, ...(turnId ? { turnId } : {}), ts: Date.parse("2026-09-10T00:00:01.000Z"), event };
}

function build(options: { permissionMode?: SessionSummary["permissionMode"]; queueStore?: MemoryQueueStore; allowRemoteSessionGrants?: boolean; local?: boolean } = {}) {
  const runtime = new FakeRuntime();
  const sessions = new FakeSessions();
  sessions.summaries.set("s1", summary("s1", options.permissionMode));
  const approvals = new FakeApprovals();
  const clock = new FixedClock();
  const host = new AgentHost({
    runtime,
    sessions,
    approvals,
    clock,
    ids: new SeqIds(),
    queueStore: options.queueStore,
    ...(options.local ? { localQueueAdmission: { principal: owner, maxPerSession: 100 } } : {}),
    limits: { maxQueuedTurnsPerSession: 2 },
    allowRemoteSessionGrants: options.allowRemoteSessionGrants,
  });
  const received: RacpEventEnvelope[] = [];
  const sub = host.subscribe(viewer, { scope: "session", sessionId: "s1" }, { deliver: (event) => received.push(event), close: () => {} });
  return { runtime, sessions, approvals, clock, host, received, sub };
}

it("anchors catalog recency to the main turn start through tools, retries and completion", () => {
  const { host, sessions } = build();
  const metadata = sessions.summaries.get("s1")!;
  expect(host.describeSession(metadata).lastTurnStartedAt).toBeUndefined();
  host.ingest(envelope("s1", "main", { type: "agent_start" }));
  const startedAt = host.describeSession(metadata).lastTurnStartedAt;
  expect(startedAt).toBe("2026-09-10T00:00:01.000Z");
  host.ingest({ ...envelope("s1", "main", { type: "agent_start" }), ts: Date.parse("2026-09-10T00:00:03.000Z") });
  host.ingest(envelope("s1", "main", { type: "tool_start", toolCallId: "tool", toolName: "Read", args: { path: "test.ts" } }));
  host.ingest(envelope("s1", "main", { type: "tool_end", toolCallId: "tool", result: "done" }));
  host.ingest(envelope("s1", "main", { type: "agent_end", messageIds: [] }));
  expect(host.describeSession({ ...metadata, updatedAt: "2026-09-10T00:00:09.000Z" }).lastTurnStartedAt).toBe(startedAt);
  host.ingest({ ...envelope("s1", "next", { type: "agent_start" }), ts: Date.parse("2026-09-10T00:00:10.000Z") });
  expect(host.describeSession(metadata).lastTurnStartedAt).toBe("2026-09-10T00:00:10.000Z");
});

it.each(["completed", "failed", "interrupted", "canceled"] as const)("keeps the latest main turn outcome in catalog and attach (%s)", async (outcome) => {
  const { host, sessions } = build();
  const metadata = sessions.summaries.get("s1")!;
  expect(host.describeSession(metadata).lastTurnStatus).toBeUndefined();
  host.ingest(envelope("s1", "main", { type: "agent_start" }));
  if (outcome === "failed") host.ingest(envelope("s1", "main", { type: "error", error: { code: "FAILED", message: "failed" } }));
  else if (outcome === "canceled") host.endTurn("s1", "main", "canceled");
  else host.ingest(envelope("s1", "main", { type: "agent_end", messageIds: [] }), { interrupted: outcome === "interrupted" });
  expect(host.describeSession(metadata)).toMatchObject({ status: "idle", lastTurnStatus: outcome });
  expect((await host.attach(owner, { sessionId: "s1" })).session.lastTurnStatus).toBe(outcome);
  host.ingest(envelope("s1", "next", { type: "agent_start" }));
  expect(host.describeSession(metadata)).toMatchObject({ status: "running" });
  expect(host.describeSession(metadata).lastTurnStatus).toBeUndefined();
});

it("does not advance catalog recency when a queued prompt has not begun", async () => {
  const { host, sessions, clock } = build();
  const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "first" }, context: { requestId: "first" } });
  const metadata = sessions.summaries.get("s1")!;
  expect(host.describeSession(metadata).lastTurnStartedAt).toBeUndefined();
  host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
  const startedAt = host.describeSession(metadata).lastTurnStartedAt;
  expect(startedAt).toBeDefined();
  clock.current += 10_000;
  await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "queued" }, context: { requestId: "queued" } });
  expect(host.describeSession(metadata).lastTurnStartedAt).toBe(startedAt);
});

it("does not use a child agent start as the session recency anchor", () => {
  const { host, sessions } = build();

  const metadata = sessions.summaries.get("s1")!;
  host.ingest(envelope("s1", "main", { type: "agent_start" }));
  const startedAt = host.describeSession(metadata).lastTurnStartedAt;
  host.ingest({ ...envelope("s1", "child", { type: "agent_start" }), parentToolCallId: "task", ts: Date.parse("2026-09-10T00:00:20.000Z") });
  expect(host.describeSession(metadata).lastTurnStartedAt).toBe(startedAt);
});

it("exposes the runtime history identity for an admitted queue turn", async () => {
  const { host, runtime } = build();
  host.ingest(envelope("s1", "previous", { type: "agent_start" }));
  const admitted = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "start" }, context: { requestId: "history-alias" } });
  expect(admitted.turn.status).toBe("queued");
  host.ingest(envelope("s1", "previous", { type: "agent_end", messageIds: [] }));
  await vi.waitFor(() => expect(runtime.prompts).toHaveLength(1));
  host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
  const snapshot = await host.snapshot("s1");
  expect(snapshot.activeTurn?.id).toBe(admitted.turn.id);
  expect(snapshot.activeTurn?.historyTurnId).toBe("rt_1");
  expect(snapshot.activeTurn?.id).not.toBe(snapshot.activeTurn?.historyTurnId);
});

it("gives only the trusted local principal 100 slots without widening RACP limits", async () => {
  const sessions = new FakeSessions();
  sessions.summaries.set("s1", summary("s1"));
  const host = new AgentHost({
    runtime: new FakeRuntime(), sessions, approvals: new FakeApprovals(), ids: new SeqIds(),
    localQueueAdmission: { principal: owner, maxPerSession: 100 },
  });
  const send = (principal: Principal, text: string) => host.startTurn(principal, {
    sessionId: "s1", admission: "queue", input: { text }, context: { requestId: text },
  });
  await send(owner, "active");
  for (let index = 0; index < 100; index++) await send(owner, String(index));
  expect(host.limits.maxQueuedTurnsPerSession).toBe(8);
  await expect(send(owner, "overflow")).rejects.toMatchObject({ details: { queueFull: true, maxQueuedTurnsPerSession: 100 } });
  await expect(send({ ...owner }, "remote same subject")).rejects.toMatchObject({ details: { queueFull: true, maxQueuedTurnsPerSession: 8 } });
  await expect(send(controller, "remote")).rejects.toMatchObject({ details: { maxQueuedTurnsPerSession: 8 } });
});

describe("AgentHost ingest", () => {
  it("reconciles only a matching optimistic user item and ignores duplicate, unknown and wrong-turn acknowledgements", async () => {
    const { host, received, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    const optimistic = { ...message("optimistic", "same", "streaming"), role: "user" as const };
    const durable = { ...optimistic, id: "durable", status: "complete" as const };
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: optimistic }));
    host.ingest(envelope("s2", "rt_2", { type: "message_start", message: optimistic }));
    const ack: AgentEvent = { type: "user_message_persisted", optimisticMessageId: "optimistic", message: durable };
    host.ingest(envelope("s1", "other-turn", ack));
    host.ingest(envelope("s1", "rt_1", { ...ack, optimisticMessageId: "unknown" }));
    expect((await host.snapshot("s1")).activeItems).toHaveLength(1);
    host.ingest(envelope("s1", "rt_1", ack));
    host.ingest(envelope("s1", "rt_1", ack));
    expect((await host.snapshot("s1")).activeItems).toEqual([]);
    const completed = received.filter((event) => event.kind === "item.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ sessionId: "s1", turnId: "rt_1", payload: { itemType: "message", itemId: "durable", event: ack } });
    expect(JSON.stringify(completed)).not.toContain("path");
    expect((await host.snapshot("s2")).activeItems.map((item) => item.id)).toEqual(["optimistic"]);
    expect(host.getTurn("rt_1").status).toBe("running");
  });

  it("maps a full turn to durable and ephemeral RACP events", () => {
    const { host, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "Hel"), deltaText: "Hel" }));
    // This local-only preview must leave the expected remote event sequence unchanged.
    host.ingest(envelope("s1", "rt_1", { type: "write_progress", messageId: "m1", toolCallId: "w1", toolName: "Write", lines: 30 }));
    host.ingest(envelope("s1", "rt_1", { type: "message_end", message: message("m1", "Hello", "complete") }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_start", toolCallId: "c1", toolName: "Read", args: { path: "a" } }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_update", toolCallId: "c1", partialResult: "..." }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_end", toolCallId: "c1", result: "ok" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_end" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: ["m1"] }));

    const kinds = received.map((event) => `${event.kind}:${event.sequence ?? "e"}`);
    expect(kinds).toEqual([
      "turn.started:1",
      "turn.activity:e",
      "item.started:2",
      "item.delta:e",
      "item.completed:3",
      "item.started:4",
      "tool.progress:e",
      "item.completed:5",
      "turn.activity:e",
      "turn.completed:6",
      "session.changed:7",
    ]);
    const delta = received.find((event) => event.kind === "item.delta")!;
    expect(delta.afterSequence).toBe(2);
    expect((delta.payload as { event: AgentEvent }).event.type).toBe("message_update");
    expect((received[0]!.payload as { event: AgentEvent }).event).toEqual({ type: "agent_start" });
    expect(received.every((event) => event.epoch === received[0]!.epoch)).toBe(true);
    expect(host.getTurn("rt_1").status).toBe("completed");
  });

  it("keeps active items for the snapshot while streaming and clears them at the end", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "partial text") }));
    const streaming = await host.snapshot("s1");
    expect(streaming.activeTurn?.status).toBe("running");
    expect(streaming.activeTurn?.historyTurnId).toBe("rt_1");
    expect(streaming.activeItems).toHaveLength(1);
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
    expect(streaming.cursor.sequence).toBe(2);
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }), { interrupted: true });
    const done = await host.snapshot("s1");
    expect(done.activeItems).toEqual([]);
    expect(done.activeTurn).toBeUndefined();
    expect(host.getTurn("rt_1").status).toBe("interrupted");
    expect(done.session.status).toBe("idle");
  });

  it.each([undefined, "rt_1"])("clears completed compaction from reconnect snapshots (turn %s)", async (turnId) => {
    const { host } = build();
    if (turnId) host.ingest(envelope("s1", turnId, { type: "agent_start" }));
    const reason = turnId ? "threshold" : "manual";
    host.ingest(envelope("s1", turnId, { type: "compaction_start", reason }));
    expect((await host.snapshot("s1")).activeItems.some(item => item.itemType === "compaction")).toBe(true);
    host.ingest({ ...envelope("s1", turnId, { type: "compaction_end", reason, ok: true, willRetry: false,
      mark: { id: "installed-checkpoint", throughMessageId: "last-covered", generation: 1, summaryTokens: 100, summarized: true } }), ts: Date.parse("2026-09-10T00:01:00.000Z") });
    expect((await host.snapshot("s1")).activeItems).toEqual([]);
  });

  it("clears failed manual compaction without a checkpoint id", async () => {
    const { host } = build();
    host.ingest(envelope("s1", undefined, { type: "compaction_start", reason: "manual" }));
    host.ingest({ ...envelope("s1", undefined, { type: "compaction_end", reason: "manual", ok: false, willRetry: false }), ts: Date.parse("2026-09-10T00:01:00.000Z") });
    expect((await host.snapshot("s1")).activeItems).toEqual([]);
  });

  it("preserves background metadata and a newer compaction when an older attempt ends", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const progress = { version: 1, id: "newer", throughMessageId: "covered", phase: "running", attempt: 2 } as const;
    host.ingest(envelope("s1", "rt_1", { type: "compaction_start", reason: "threshold", background: true, progress }));
    host.ingest(envelope("s1", "rt_1", { type: "compaction_end", reason: "threshold", ok: false, willRetry: false, progress: { ...progress, id: "older", phase: "failed" } }));
    expect((await host.snapshot("s1")).activeItems[0]?.content).toMatchObject({ background: true, progress: { id: "newer" } });
    host.ingest(envelope("s1", "rt_1", { type: "compaction_end", reason: "threshold", ok: false, willRetry: false, progress: { ...progress, phase: "failed" } }));
    expect((await host.snapshot("s1")).activeItems).toEqual([]);
  });

  it("applies delta-only message_update onto the live item snapshot", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "partial ",
    }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "text",
    }));
    const streaming = await host.snapshot("s1");
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
  });
});

describe("AgentHost turns", () => {
  it("projects full human queue input without requiring transcript history", async () => {
    const { host } = build();
    const active = await host.startTurn(owner, { sessionId: "s1", input: { text: "active" }, context: { requestId: "active" } });
    const text = "第一行\n" + "完整排队消息".repeat(300);
    const queued = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text }, context: { requestId: "queued" } });
    expect(queued.turn.status).toBe("queued");
    expect(queued.turn.queuedInput).toEqual({ text, attachmentNames: [] });
    expect((await host.snapshot("s1")).queuedTurns[0]?.queuedInput?.text).toBe(text);
    expect(host.getTurn(active.turn.id).queuedInput).toBeUndefined();
    const callback = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "private callback", sessionMessageId: "callback" }, context: { requestId: "callback" } });
    expect(callback.turn.queuedInput).toBeUndefined();
  });
  it("serializes same-session admission while independent sessions can start", async () => {
    const { host, runtime, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const starting = new Promise<void>((resolve) => { entered = resolve; });
    const prompt = runtime.prompt.bind(runtime);
    vi.spyOn(runtime, "prompt").mockImplementation(async (request) => {
      if (request.content === "first") {
        entered();
        await gate;
      }
      return prompt(request);
    });
    const first = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "first", sessionMessageId: "m1" }, context: { requestId: "r1" },
    });
    await starting;
    const second = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "second", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    const sibling = await host.startTurn(owner, {
      sessionId: "s2", input: { text: "sibling" }, context: { requestId: "r3" },
    });
    expect(sibling.turn.status).toBe("running");
    release();
    const [started, queued] = await Promise.all([first, second]);
    expect(started.turn.status).toBe("running");
    expect(queued.turn.status).toBe("queued");
    expect(queued.turn.sessionMessageId).toBe("m2");
    expect(host.queuedTurns("s1")[0]?.sessionMessageId).toBe("m2");
    expect(started.turn.sessionMessageId).toBe("m1");
    expect(runtime.prompts.filter((request) => request.sessionId === "s1").map((request) => request.sessionMessageId)).toEqual(["m1"]);
    expect(host.queueEntries("s1")[0]?.sessionMessageId).toBe("m2");
    host.ingest(envelope("s1", started.turn.id, { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(runtime.prompts.at(-1)?.sessionMessageId).toBe("m2"));
  });

  it("includes collaboration identity in idempotency checks", async () => {
    const { host, runtime } = build();
    const request = {
      sessionId: "s1", idempotencyKey: "delivery", input: { text: "same text", sessionMessageId: "m1" }, context: { requestId: "r1" },
    };
    const [first, same] = await Promise.all([host.startTurn(owner, request), host.startTurn(owner, request)]);
    expect(same.turn.id).toBe(first.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(host.startTurn(owner, { ...request, input: { ...request.input, sessionMessageId: "m2" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("cancels a queued collaboration message without dispatching it", async () => {
    const store = new MemoryQueueStore();
    const { host, runtime } = build({ queueStore: store });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "first" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "later", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    expect(await host.cancelSessionMessage(owner, "s1", "unknown")).toBe(false);
    expect(await host.cancelSessionMessage(owner, "s1", "m2")).toBe(true);
    expect(host.getTurn(second.turn.id).status).toBe("canceled");
    expect(await store.listAll()).toEqual([]);
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((request) => request.content)).toEqual(["first"]);
  });
  it("interrupts an active collaboration message instead of rejecting cancellation", async () => {
    const { host, runtime } = build();
    const started = await host.startTurn(owner, {
      sessionId: "s1",
      input: { text: "active", sessionMessageId: "m-active" },
      context: { requestId: "active-request" },
    });
    expect(await host.cancelSessionMessage(owner, "s1", "m-active")).toBe(true);
    expect(runtime.aborts).toEqual([{ sessionId: "s1", turnId: started.turn.id }]);
  });

  it("starts immediately, applies the ceiling, and honors idempotency", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const started = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r1" },
    });
    expect(started.turn.status).toBe("running");
    expect(started.turn.effectivePermissionMode).toBe("ask");
    expect(runtime.prompts[0]!.effectivePermissionMode).toBe("ask");
    const again = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r2" },
    });
    expect(again.turn.id).toBe(started.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(
      host.startTurn(controller, { sessionId: "s1", idempotencyKey: "k1", input: { text: "other" }, context: { requestId: "r3" } }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("exempts the paired desktop from the ceiling and rejects stale revisions", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    await expect(
      host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 9 } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 0 } });
    expect(started.turn.effectivePermissionMode).toBe("auto");
    expect(runtime.prompts[0]!.principal.subject).toBe("desktop");
    await expect(host.startTurn(viewer, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r" } })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("queues behind an active turn, drains in order, and aliases runtime ids", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await expect(host.startTurn(controller, { sessionId: "s1", input: { text: "two" }, context: { requestId: "r2" } })).rejects.toMatchObject({
      code: "AGENT_BUSY",
    });
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r3" } });
    expect(queued.turn.status).toBe("queued");
    expect(queued.turn.queuePosition).toBe(1);
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r4" } });
    expect(third.turn.queuePosition).toBe(2);
    await expect(
      host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "four" }, context: { requestId: "r5" } }),
    ).rejects.toMatchObject({ code: "AGENT_BUSY", details: { queueFull: true } });
    expect(received.filter((event) => event.kind === "turn.queued")).toHaveLength(2);
    const snapshot = await host.snapshot("s1");
    expect(snapshot.queuedTurns.map((turn) => turn.queuePosition)).toEqual([1, 2]);
    expect(snapshot.session.queuedTurnIds).toEqual([queued.turn.id, third.turn.id]);

    const canceled = await host.cancelTurn(controller, third.turn.id);
    expect(canceled.status).toBe("canceled");
    expect(received.some((event) => event.kind === "turn.canceled")).toBe(true);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    host.ingest(envelope("s1", "rt_2", { type: "agent_start" }));
    const started = received.filter((event) => event.kind === "turn.started");
    expect(started.map((event) => event.turnId)).toEqual([first.turn.id, queued.turn.id]);
    expect(host.getTurn(queued.turn.id).status).toBe("running");
    await host.interruptTurn(controller, queued.turn.id);
    expect(runtime.aborts).toEqual([{ sessionId: "s1", turnId: "rt_2" }]);
    await host.stopTurn(controller, queued.turn.id);
    expect(runtime.stops).toEqual(["s1"]);
  });

  it("binds a queued user event that arrives before agent_start to its queue turn", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, {
      sessionId: "s1",
      input: { text: "one" },
      context: { requestId: "boundary-1" },
    });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const queued = await host.startTurn(controller, {
      sessionId: "s1",
      admission: "queue",
      input: { text: "two", userMessageId: "user-two" },
      context: { requestId: "boundary-2" },
    });
    const prompt = runtime.prompt.bind(runtime);
    vi.spyOn(runtime, "prompt").mockImplementation(async (request) => {
      const started = await prompt(request);
      if (request.content === "two") {
        host.ingest(envelope("s1", started.turnId, {
          type: "message_start",
          message: {
            id: "user-two",
            role: "user",
            content: "two",
            createdAt: "2026-09-10T00:00:01.000Z",
            status: "complete",
          },
        }));
      }
      return started;
    });

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(runtime.prompts.at(-1)?.content).toBe("two"));
    host.ingest(envelope("s1", "rt_2", { type: "agent_start" }));

    expect(received.filter((event) => event.kind === "item.started").at(-1)?.turnId).toBe(queued.turn.id);
    expect(host.getTurn(queued.turn.id).status).toBe("running");
  });


  it("keeps promoted queue rows in independent turns, in click order", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    // Send now on the later row first, then on the earlier one: click order is
    // delivery order, but each delivered row still owns a new turn.
    await host.prioritizeTurn(controller, third.turn.id);
    await host.prioritizeTurn(controller, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three", "two"]);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "three"]);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two"]);
    expect(host.getTurn(third.turn.id).status).toBe("running");

    host.ingest(envelope("s1", "rt_2", { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "three", "two"]);
    expect(host.queueEntries("s1")).toHaveLength(0);
    expect(host.getTurn(second.turn.id).status).toBe("running");
  });

  it("keeps a promoted row queued when the runtime cannot steer it", async () => {
    const { host, runtime } = build();
    runtime.refuseSteers = true;
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    await host.prioritizeTurn(controller, second.turn.id);
    await host.prioritizeTurn(controller, third.turn.id);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Nothing is lost: the refused row is still the next queued turn.
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three"]);
    expect(host.getTurn(third.turn.id).status).toBe("queued");
  });

  it("settles a turn whose terminal event never reached the Host", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });

    // Main finalized the abort; `isStaleTerminalEvent` dropped the agent_end, so
    // the settlement itself must close the turn and release the queue.
    host.endTurn("s1", first.turn.id, "interrupted");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(host.getTurn(first.turn.id).status).toBe("interrupted");
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1")).toHaveLength(0);
  });
  it("marks a queued turn failed when the runtime rejects it and keeps draining", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const bad = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "bad" }, context: { requestId: "r2" } });
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "good" }, context: { requestId: "r3" } });
    runtime.failNext = true;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.getTurn(bad.turn.id).status).toBe("failed");
    expect(received.some((event) => event.kind === "turn.failed")).toBe(true);
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "good"]);
  });

  it("holds a restored queue until a controller attaches", async () => {
    const store = new MemoryQueueStore();
    await store.push({
      id: "turn_restored",
      sessionId: "s1",
      principalSubject: "phone",
      content: "after reboot",
      sessionMessageId: "restored-message",
      effectivePermissionMode: "ask",
      inputHash: "h",
      createdAt: 1,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    const asViewer = await host.attach(viewer, { sessionId: "s1" });
    expect(asViewer.snapshot?.queuedTurns.map((turn) => turn.id)).toEqual(["turn_restored"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    await host.attach(controller, { sessionId: "s1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["after reboot"]);
    expect(runtime.prompts[0]?.sessionMessageId).toBe("restored-message");
  });

  it("drops legacy Continue queue records instead of replaying them", async () => {
    const store = new MemoryQueueStore();
    await store.push({
      id: "legacy-continue",
      sessionId: "s1",
      principalSubject: "desktop",
      content: "继续当前任务",
      effectivePermissionMode: "ask",
      inputHash: "legacy",
      createdAt: 1,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    expect(host.queueEntries("s1")).toEqual([]);
    expect(await store.listAll()).toEqual([]);
    await host.attach(controller, { sessionId: "s1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toEqual([]);
  });

  it("drops a recent legacy Continue record before a quick restart can replay it", async () => {
    const store = new MemoryQueueStore();
    await store.push({
      id: "recent-legacy-continue",
      sessionId: "s1",
      principalSubject: "desktop",
      content: "继续当前任务",
      effectivePermissionMode: "ask",
      inputHash: "legacy-recent",
      createdAt: Date.now(),
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    expect(host.queueEntries("s1")).toEqual([]);
    expect(await store.listAll()).toEqual([]);
    await host.attach(controller, { sessionId: "s1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toEqual([]);
  });

  it("keeps a user-authored plain Continue prompt distinct from the removed system prompt", async () => {
    const store = new MemoryQueueStore();
    await store.push({
      id: "user-continue",
      sessionId: "s1",
      principalSubject: "desktop",
      content: "继续",
      effectivePermissionMode: "ask",
      inputHash: "user-continue",
      createdAt: Date.now(),
    });
    const { host } = build({ queueStore: store });
    await host.start();
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["继续"]);
    expect((await store.listAll()).map((entry) => entry.content)).toEqual(["继续"]);
  });
});

describe("AgentHost approvals and inputs", () => {
  const permission = (requestId = "req_1") => ({
    type: "tool_permission_request" as const,
    request: { requestId, sessionId: "s1", toolCallId: "c1", toolName: "Bash", argsPreview: { command: "ls" }, risk: "high" as const, reason: "high risk" },
  });

  it("raises approvals with the local vocabulary and settles them once", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const raised = received.find((event) => event.kind === "approval.requested")!;
    expect((raised.payload as { allowedDecisions: string[] }).allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_approval");
    expect((await host.snapshot("s1")).session.status).toBe("waiting_permission");

    await expect(
      host.respondApproval(viewer, { approvalId: "req_1", decision: "deny", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      host.respondApproval(approver, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const result = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(result).toMatchObject({ status: "resolved", decision: "allow-once", alreadyResolved: false });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "allow-once" }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const again = await host.respondApproval(owner, { approvalId: "req_1", decision: "deny", context: { requestId: "r2" } });
    expect(again.alreadyResolved).toBe(true);
    expect(approvals.tool).toHaveLength(1);
  });

  it("lets the desktop card settle an approval so a later remote answer is a no-op", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const settled = host.settleApprovalExternally("req_1", { decision: "deny" });
    expect(settled?.decision).toBe("deny");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const later = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(later.alreadyResolved).toBe(true);
    expect(approvals.tool).toEqual([]);
  });

  it("shows host-pending approvals to a late attach and uses the remote lifetime", async () => {
    const { host, approvals } = build();
    approvals.pending = [
      { ...permission("req_late").request, createdAt: "2026-09-10T00:00:00.000Z", expiresAt: "2026-09-10T00:02:00.000Z" },
    ];
    const attached = await host.attach(controller, { sessionId: "s1" });
    expect(attached.snapshot?.pendingApprovals.map((approval) => approval.id)).toEqual(["req_late"]);
    expect(attached.snapshot?.pendingApprovals[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission("req_remote")));
    const remote = host.pendingApprovals("s1").find((approval) => approval.id === "req_remote")!;
    expect(remote.expiresAt).toBe("2026-09-10T00:30:00.000Z");
  });

  it("falls back to the local lifetime with no remote subscriber attached", () => {
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    const host = new AgentHost({ runtime, sessions, approvals: new FakeApprovals(), clock: new FixedClock(), ids: new SeqIds() });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    expect(host.pendingApprovals("s1")[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
  });

  it("routes contract approvals through the contract port with a permission mode", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "prop_1", title: "Plan", question: "Go?", version: 3 }),
    );
    expect((await host.snapshot("s1")).session.planningState).toBe("awaiting_approval");
    expect(received.filter((event) => event.kind === "approval.requested")).toHaveLength(1);
    await expect(
      host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", permissionMode: "accept-edits", context: { requestId: "r" } });
    expect(approvals.contract).toEqual([{ proposalId: "prop_1", sessionId: "s1", action: "approve", permissionMode: "accept-edits", version: 3 }]);
  });

  it("keeps a desktop question answerable across late attach and reconnect until the runtime settles it", async () => {
    const { host, runtime, clock, sub } = build();
    host.unsubscribe(sub.subscriptionId, "s1");
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", {
      type: "asktool_request",
      request: { requestId: "q", sessionId: "s1", toolCallId: "c", questions: [{ question: "Continue?", options: ["Yes"] }] },
    }));
    for (const delay of [121_000, 1_800_000]) {
      clock.current += delay;
      const { snapshot } = await host.attach(controller, { sessionId: "s1" });
      expect(snapshot?.pendingInputs).toMatchObject([{ id: "q", expiresAt: "" }]);
    }
    await host.respondInput(controller, { inputId: "q", answers: [["Yes"]], context: { requestId: "answer" } });
    expect(runtime.inputs).toEqual([{ sessionId: "s1", requestId: "q", answers: [["Yes"]] }]);
    expect((await host.snapshot("s1")).pendingInputs).toEqual([]);
  });

  it("closes only the matching question when the desktop finishes its tool", async () => {
    const { host, received, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    for (const id of ["a", "b"]) {
      host.ingest(envelope("s1", "rt_1", { type: "asktool_request",
        request: { requestId: id, sessionId: "s1", toolCallId: id, questions: [{ question: "Go?", options: ["Yes"] }] } }));
    }
    host.ingest(envelope("s1", "rt_1", { type: "tool_end", toolCallId: "a", result: "done" }));
    expect((await host.snapshot("s1")).pendingInputs.map(input => input.id)).toEqual(["b"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_input");
    expect(received).toContainEqual(expect.objectContaining({ kind: "input.resolved", payload: expect.objectContaining({ inputId: "a" }) }));
    await expect(host.respondInput(controller, { inputId: "a", answers: [["Yes"]], context: { requestId: "late" } }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(runtime.inputs).toEqual([]);
  });

  it("uses the host tool deadline live and reconciles an older notification on attach", async () => {
    const { host, approvals, clock, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const expiresAt = new Date(clock.current + 90_000).toISOString();
    const live = permission("live");
    host.ingest(envelope("s1", "rt_1", { ...live, request: { ...live.request, expiresAt } }));
    expect(received.at(-1)?.payload).toMatchObject({ expiresAt });
    const legacy = permission("legacy");
    host.ingest(envelope("s1", "rt_1", legacy));
    approvals.pending = [live, legacy].map(({ request }) => ({ ...request, createdAt: new Date(clock.current - 30_000).toISOString(), expiresAt }));
    const { snapshot } = await host.attach(approver, { sessionId: "s1" });
    expect(snapshot?.pendingApprovals.map(item => item.expiresAt)).toEqual([expiresAt, expiresAt]);
    clock.current += 90_000;
    expect(host.pendingApprovals("s1")).toEqual([]);
    await expect(host.respondApproval(approver, { approvalId: "live", decision: "allow-once", context: { requestId: "late" } }))
      .rejects.toMatchObject({ code: "APPROVAL_EXPIRED" });
    expect(approvals.tool).toEqual([]);
  });

  it("keeps the durable plan deadline after the submitting turn ends", async () => {
    const { host, clock, sub } = build();
    host.unsubscribe(sub.subscriptionId, "s1");
    host.ingest(envelope("s1", "t", { type: "agent_start" }));
    const createdAt = new Date(clock.current).toISOString();
    const expiresAt = new Date(clock.current + 1_800_000).toISOString();
    host.syncPlanningState({ sessionId: "s1", state: "awaiting_approval", kind: "plan", proposal: {
      id: "p", sessionId: "s1", turnId: "t", toolCallId: "c", kind: "plan", title: "Plan", question: "Go?",
      markdown: "Work", plan: "Work", status: "pending", version: 1, createdAt, updatedAt: createdAt, expiresAt,
    } });
    host.ingest(envelope("s1", "t", { type: "agent_end", messageIds: [] }));
    clock.current += 121_000;
    expect((await host.attach(approver, { sessionId: "s1" })).snapshot?.pendingApprovals).toMatchObject([{ id: "p", expiresAt }]);
    clock.current += 1_679_000;
    expect(host.pendingApprovals("s1")).toEqual([]);
  });

  it("relays asktool answers with skip semantics", async () => {
    const { host, runtime, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", {
        type: "asktool_request",
        request: { requestId: "ask_1", sessionId: "s1", toolCallId: "c9", questions: [{ question: "Which?", options: ["a", "b"], multiSelect: true }, { question: "Why?", options: [] }] },
      }),
    );
    const raised = received.find((event) => event.kind === "input.requested")!;
    expect((raised.payload as { questions: unknown[] }).questions).toHaveLength(2);
    expect(host.getTurn("rt_1").status).toBe("waiting_input");
    await expect(host.respondInput(controller, { inputId: "ask_1", answers: [["a"]], context: { requestId: "r" } })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await host.respondInput(controller, { inputId: "ask_1", answers: [["a", "b"], null], context: { requestId: "r" } });
    expect(runtime.inputs).toEqual([{ requestId: "ask_1", sessionId: "s1", answers: [["a", "b"], null] }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("input.resolved");
  });
});

describe("AgentHost attach and subscribe", () => {
  it("preserves whole-turn tool actions on attach and history pages", async () => {
    const { host, sessions } = build();
    const historyTurns = [{ turnId: "t", partialBefore: true, partialAfter: false, steps: 4, toolActions: ["edit", "read"] }] satisfies RacpHistoryTurn[];
    sessions.history = async () => ({ items: [], hasMore: true, nextCursor: "older", historyTurns });
    const attached = await host.attach(viewer, { sessionId: "s1", deferContextUsage: true });
    expect(attached.snapshot?.historyTurns).toEqual(historyTurns);
    const page = await host.history(viewer, { sessionId: "s1", projection: "messages" });
    expect(page.historyTurns).toEqual(historyTurns);
  });

  it("replays from a cursor or reports a resync, and paginates history", async () => {
    const { host, sessions } = build();
    sessions.items = [{ id: "old", turnId: "t0", itemType: "message", status: "completed", createdAt: "2026-09-09T00:00:00.000Z", content: {} }];
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const epoch = host.hub.stream("s1").epoch;
    const attached = await host.attach(viewer, { sessionId: "s1", after: { epoch, sequence: 1 } });
    expect(attached.replayComplete).toBe(true);
    expect(attached.snapshot?.items.map((item) => item.id)).toEqual(["old"]);
    const stale = await host.attach(viewer, { sessionId: "s1", after: { epoch: "gone", sequence: 1 }, includeSnapshot: false });
    expect(stale.replayComplete).toBe(false);
    expect(stale.resyncReason).toBe("epoch");
    expect(stale.snapshot).toBeUndefined();
    await expect(host.attach(viewer, { sessionId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(host.attach(viewer, { sessionId: "s1", role: "controller" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const page = await host.history(viewer, { sessionId: "s1", limit: 500 });
    expect(page.items).toHaveLength(1);
    expect(page.revision).toBeGreaterThan(0);
  });

  it("publishes host-scope session changes", () => {
    const { host } = build();
    const kinds: string[] = [];
    host.subscribe(viewer, { scope: "host" }, { deliver: (event) => kinds.push(event.kind), close: () => {} });
    host.publishSessionChange("session.created", summary("s2"));
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    expect(kinds).toEqual(["session.created", "session.changed"]);
  });

  it("delivers an ephemeral catch-up snapshot when deltas arrive between attach and subscribe", async () => {
    const { host } = build();
    const reply = { id: "reply-1", role: "assistant" as const, content: "", status: "streaming" as const, createdAt: "2026-01-01T00:00:00Z" };
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: reply }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", stream: "delta", message: reply, deltaText: "Hello " }));
    const attached = await host.attach(viewer, { sessionId: "s1", includeSnapshot: true });
    expect((attached.snapshot?.activeItems[0]?.content as { content?: string })?.content).toBe("Hello ");
    // This delta arrives in the RTT window between session/attach and events/subscribe.
    host.ingest(envelope("s1", "rt_1", { type: "message_update", stream: "delta", message: reply, deltaText: "missed " }));
    const delivered: RacpEventEnvelope[] = [];
    const sub = host.subscribe(
      viewer,
      { scope: "session", sessionId: "s1", after: attached.snapshot?.cursor },
      { deliver: (event) => delivered.push(event), close: () => {} },
    );
    expect(sub.replayComplete).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      kind: "item.delta",
      turnId: "rt_1",
      afterSequence: attached.snapshot?.cursor.sequence,
      payload: {
        itemType: "message",
        itemId: "reply-1",
        event: { type: "message_update", message: { id: "reply-1", content: "Hello missed " } },
      },
    });
    expect(delivered[0]?.sequence).toBeUndefined();
    // Subsequent live deltas still flow in order after the catch-up snapshot.
    host.ingest(envelope("s1", "rt_1", { type: "message_update", stream: "delta", message: reply, deltaText: "world" }));
    expect(delivered).toHaveLength(2);
    expect(delivered[1]?.payload).toMatchObject({ event: { type: "message_update", stream: "delta", deltaText: "world" } });
    // After message_end clears activeItems, a later resume emits no stale catch-up delta.
    host.ingest(envelope("s1", "rt_1", { type: "message_end", message: { ...reply, content: "Hello missed world", status: "complete" } }));
    const afterEnd = await host.attach(viewer, { sessionId: "s1", includeSnapshot: true });
    const later: RacpEventEnvelope[] = [];
    host.subscribe(viewer, { scope: "session", sessionId: "s1", after: afterEnd.snapshot?.cursor }, { deliver: (e) => later.push(e), close: () => {} });
    expect(later).toEqual([]);
  });
});

describe("AgentHost queue extras", () => {
  it("retains a restored queue admission key in reconnect snapshots", async () => {
    const store = new MemoryQueueStore();
    await store.push({ id: "restored", sessionId: "s1", content: "saved", principalSubject: "desktop", effectivePermissionMode: "ask", inputHash: "hash", createdAt: 1, idempotencyKey: "mobile-message" });
    const { host } = build({ queueStore: store });
    await host.start();
    const attached = await host.attach(viewer, { sessionId: "s1", includeSnapshot: true });
    expect(attached.snapshot?.queuedTurns[0]).toMatchObject({ id: "restored", idempotencyKey: "mobile-message", queuedInput: { text: "saved" } });
  });
  it("streams complete desktop queue mutations without a renderer listener", async () => {
    const { host, runtime } = build();
    let busy = true;
    (runtime as RuntimePort).isBusy = () => busy;
    const events: RacpEventEnvelope[] = [];
    host.subscribe(viewer, { scope: "session", sessionId: "s1" }, { deliver: (event) => events.push(event), close: () => {} });
    const latestQueue = () => events.filter((event) => event.kind === "session.changed")
      .map((event) => event.payload as { queuedTurns?: Array<{ id: string; queuedInput?: { text: string } }> })
      .filter((payload) => payload.queuedTurns).at(-1)?.queuedTurns;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    expect(latestQueue()?.map((turn) => turn.id)).toEqual([first.turn.id, second.turn.id]);
    await host.editQueuedTurn(owner, first.turn.id, "edited");
    expect(events.filter((event) => event.kind === "turn.queued").at(-1)?.payload).toMatchObject({ turn: { queuedInput: { text: "edited" } } });
    expect(latestQueue()?.every((turn) => turn.queuedInput === undefined)).toBe(true);
    await host.reorderTurn(owner, second.turn.id, "up");
    expect(latestQueue()?.map((turn) => turn.id)).toEqual([second.turn.id, first.turn.id]);
    await host.cancelTurn(owner, first.turn.id);
    expect(latestQueue()?.map((turn) => turn.id)).toEqual([second.turn.id]);
    busy = false; host.kick("s1");
    await vi.waitFor(() => expect(runtime.prompts.map((request) => request.content)).toEqual(["two"]));
    expect(latestQueue()).toEqual([]);
  });
  it("prioritizes a queued turn, reports queue changes, and respects runtime busy state", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    expect(first.turn.status).toBe("queued");
    expect(runtime.prompts).toHaveLength(0);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, second.turn.id]);

    const moved = await host.prioritizeTurn(owner, second.turn.id);
    expect(moved.queuePosition).toBe(1);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one"]);
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);
    await expect(host.prioritizeTurn(viewer, first.turn.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Promotion is one-way: the Host refuses a second click instead of moving it.
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id]);
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
  });


  it("reorders plain queued turns and guards the operation like prioritize", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });

    await expect(host.reorderTurn(viewer, third.turn.id, "up")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await host.reorderTurn(owner, first.turn.id, "up")).toEqual({ moved: false });
    expect(await host.reorderTurn(owner, third.turn.id, "up")).toEqual({ moved: true });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["one", "three", "two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, third.turn.id, second.turn.id]);

    // A promoted entry keeps its place at the head of the priority block.
    await host.prioritizeTurn(owner, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);
    expect(host.queueEntries("s1")[0]?.priority).toBe(1);
    expect(await host.reorderTurn(owner, second.turn.id, "down")).toEqual({ moved: false });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    await expect(host.reorderTurn(owner, second.turn.id, "down")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("queues behind a pending contract approval and drains when planning leaves it", async () => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "p1", title: "T", question: "?" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const queued = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "later" }, context: { requestId: "r" } });
    expect(queued.turn.status).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    host.ingest(envelope("s1", undefined, { type: "planning_state", state: "inactive" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["later"]);
  });
});

describe("immediate queued sends steer the existing turn", () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const start = (host: AgentHost, text: string) => host.startTurn(owner, {
    sessionId: "s1", admission: "queue", input: { text }, context: { requestId: text },
  });

  it("promoted but unsent input can be canceled or retried without stopping the active turn", async () => {
    const { host, runtime } = build();
    const active = await start(host, "active");
    const canceled = await start(host, "cancel me");
    await host.prioritizeTurn(owner, canceled.turn.id);
    expect(host.queueEntries("s1")[0]).toMatchObject({ queueStatus: "promoted", priority: 1 });
    await host.cancelTurn(owner, canceled.turn.id);
    expect(host.queueEntries("s1")).toEqual([]);
    const retry = await start(host, "retry me");
    await host.prioritizeTurn(owner, retry.turn.id);
    runtime.refuseSteers = true;
    expect((await host.sendQueuedNow(owner, retry.turn.id, active.turn.id)).delivery).toBe("queued");
    expect(host.queueEntries("s1")[0]?.queueStatus).toBe("promoted");
    runtime.refuseSteers = false;
    expect((await host.sendQueuedNow(owner, retry.turn.id, active.turn.id)).delivery).toBe("steered");
    expect((await host.sendQueuedNow(owner, retry.turn.id, active.turn.id)).delivery).toBe("steered");
    expect(runtime.steers.filter((row) => row.content === "retry me")).toHaveLength(1);
    expect(host.getTurn(active.turn.id).status).toBe("running");
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("inflight and ambiguous receipts reject cancellation; explicit refusal unlocks promoted input", async () => {
    const { host, runtime } = build();
    await start(host, "active");
    const selected = await start(host, "selected");
    await host.prioritizeTurn(owner, selected.turn.id);
    let reject!: (error: Error) => void;
    runtime.steer = vi.fn(() => new Promise<{ accepted: boolean }>((_resolve, fail) => { reject = fail; }));
    const sending = host.sendQueuedNow(owner, selected.turn.id);
    const failed = expect(sending).rejects.toThrow("ACK lost");
    await tick();
    expect(host.queueEntries("s1")[0]?.queueStatus).toBe("sending");
    await expect(host.cancelTurn(owner, selected.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    reject(new Error("ACK lost"));
    await failed;
    expect(host.queueEntries("s1")[0]?.queueStatus).toBe("ambiguous");
    await expect(host.cancelTurn(owner, selected.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    runtime.steer = vi.fn(async () => ({ accepted: false }));
    await host.sendQueuedNow(owner, selected.turn.id);
    expect(host.queueEntries("s1")[0]?.queueStatus).toBe("promoted");
    await host.cancelTurn(owner, selected.turn.id);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("restored priority-only records remain retractable and rejected persistence preserves input", async () => {
    class Store extends MemoryQueueStore {
      fail = true;
      async remove(id: string) { if (this.fail) throw new Error("disk full"); return super.remove(id); }
    }
    const store = new Store();
    await store.push({ id: "legacy", sessionId: "s1", content: "legacy draft", priority: 1,
      principalSubject: "desktop", effectivePermissionMode: "ask", inputHash: "legacy", createdAt: 1,
      attachments: [{ kind: "image", path: "x.png", name: "x.png" }] });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    expect(host.queueEntries("s1")[0]?.queueStatus).toBe("promoted");
    await expect(host.cancelTurn(owner, "legacy")).rejects.toThrow("disk full");
    expect(host.queueEntries("s1")[0]).toMatchObject({ content: "legacy draft", attachments: [{ path: "x.png" }] });
    expect(await store.listAll()).toHaveLength(1);
    store.fail = false;
    await host.cancelTurn(owner, "legacy");
    expect(await store.listAll()).toEqual([]);
    expect(runtime.prompts).toEqual([]);
  });

  it("delivers selected attachments with stable ID, preserves active turn and ordinary FIFO, never stops", async () => {
    const { host, runtime } = build();
    const active = await start(host, "active");
    await start(host, "ordinary");
    const attachments = [{ kind: "image" as const, name: "x.png", path: "x.png", mimeType: "image/png", inlineData: "YWJj" }];
    const selected = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "selected", attachments, userMessageId: "client-id" }, context: { requestId: "selected" },
    });
    expect((await host.sendQueuedNow(owner, selected.turn.id, active.turn.id)).delivery).toBe("steered");
    expect(runtime.steers).toMatchObject([{ turnId: active.turn.id, content: "selected", sessionMessageId: "client-id", attachments }]);
    expect(host.getTurn(active.turn.id).status).toBe("running");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
    expect(host.queueEntries("s1").map((row) => row.content)).toEqual(["ordinary"]);
    host.endTurn("s1", active.turn.id, "completed");
    await tick();
    expect(runtime.prompts.map((row) => row.content)).toEqual(["active", "ordinary"]);
  });
  it("resolves an unknown steer target itself but never steers when told there is none", async () => {
    // The renderer may not have learned the current turn id yet while the
    // session is already running. `undefined` means "I do not know, resolve it",
    // and `null` means "there is deliberately no turn to steer into". Collapsing
    // the two made Ctrl+Enter park the first queued message instead of sending
    // it.
    const { host, runtime } = build();
    const active = await start(host, "active");
    const unknown = await start(host, "unknown target");
    expect((await host.sendQueuedNow(owner, unknown.turn.id)).delivery).toBe("steered");
    expect(runtime.steers).toMatchObject([{ turnId: active.turn.id, content: "unknown target" }]);
    expect(host.queueEntries("s1")).toEqual([]);

    const refused = await start(host, "no target");
    expect((await host.sendQueuedNow(owner, refused.turn.id, null)).delivery).toBe("queued");
    expect(host.queueEntries("s1").map((row) => row.content)).toEqual(["no target"]);
    expect(host.getTurn(active.turn.id).status).toBe("running");
  });

  it("serializes concurrent selected messages in click FIFO and coalesces duplicate clicks", async () => {
    const { host, runtime } = build();
    const active = await start(host, "active");
    const a = await start(host, "a"), b = await start(host, "b");
    let release!: () => void;
    runtime.steer = vi.fn(async (request) => {
      runtime.steers.push(request);
      if (request.content === "a") await new Promise<void>((resolve) => { release = resolve; });
      return { accepted: true };
    });
    const first = host.sendQueuedNow(owner, a.turn.id, active.turn.id);
    const duplicate = host.sendQueuedNow(owner, a.turn.id, active.turn.id);
    const second = host.sendQueuedNow(owner, b.turn.id, active.turn.id);
    await tick();
    expect(runtime.steers.map((row) => row.content)).toEqual(["a"]);
    release();
    await Promise.all([first, duplicate, second]);
    expect(runtime.steers.map((row) => row.content)).toEqual(["a", "b"]);
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("retains the original row on persistence failure; retries cleanup only even after turn end", async () => {
    class Store extends MemoryQueueStore {
      fail = false;
      async remove(id: string) { if (this.fail) throw new Error("disk full"); return super.remove(id); }
    }
    const store = new Store();
    const { host, runtime } = build({ queueStore: store });
    const active = await start(host, "active");
    const selected = await start(host, "selected");
    store.fail = true;
    expect(await host.sendQueuedNow(owner, selected.turn.id)).toMatchObject({ delivery: "steered", cleanupPending: true });
    expect((await store.listAll()).map((row) => row.content)).toEqual(["selected"]);
    expect(host.queueEntries("s1")[0]?.queueStatus).toBe("delivered");
    await expect(host.cancelTurn(owner, selected.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    host.endTurn("s1", active.turn.id, "completed");
    await tick();
    expect(runtime.prompts).toHaveLength(1);
    store.fail = false;
    expect((await host.sendQueuedNow(owner, selected.turn.id)).delivery).toBe("steered");
    expect(runtime.steers).toHaveLength(1);
    expect(host.queueEntries("s1")).toEqual([]);
    await expect(host.cancelTurn(owner, selected.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    await host.sendQueuedNow(owner, selected.turn.id);
    expect(runtime.steers).toHaveLength(1);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("holds unknown send outcomes and retries the same ID/old target without dispatching a new turn", async () => {
    const { host, runtime } = build();
    const active = await start(host, "active"), selected = await start(host, "selected");
    runtime.steer = vi.fn().mockRejectedValueOnce(new Error("lost acknowledgement")).mockResolvedValue({ accepted: true });
    await expect(host.sendQueuedNow(owner, selected.turn.id)).rejects.toThrow("lost acknowledgement");
    host.endTurn("s1", active.turn.id, "completed");
    await tick();
    expect(runtime.prompts).toHaveLength(1);
    await host.sendQueuedNow(owner, selected.turn.id, "new-renderer-id");
    expect(runtime.steer).toHaveBeenLastCalledWith(expect.objectContaining({ turnId: active.turn.id, sessionMessageId: selected.turn.id }));
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("does not fold a later promoted row into the first queued turn", async () => {
    const { host, runtime } = build();
    const active = await start(host, "active");
    const head = await start(host, "head"), selected = await start(host, "selected");
    await host.prioritizeTurn(owner, head.turn.id);
    await host.prioritizeTurn(owner, selected.turn.id);

    host.endTurn("s1", active.turn.id, "completed");
    await tick();
    await tick();
    expect(runtime.prompts.map((row) => row.content)).toEqual(["active", "head"]);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1").map((row) => row.content)).toEqual(["selected"]);
    expect(host.getTurn(head.turn.id).status).toBe("running");

    host.ingest(envelope("s1", "rt_2", { type: "agent_end", messageIds: [] }));
    await tick();
    await tick();
    expect(runtime.prompts.map((row) => row.content)).toEqual(["active", "head", "selected"]);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(host.getTurn(selected.turn.id).status).toBe("running");
  });

  it.each([null, "stale"])("missing/stale target %s leaves normal queued input without steering", async (target) => {
    const { host, runtime } = build();
    await start(host, "active");
    const selected = await start(host, "selected");
    expect((await host.sendQueuedNow(owner, selected.turn.id, target)).delivery).toBe("queued");
    expect(host.queueEntries("s1")[0]!.priority).toBeUndefined();
    expect(runtime.steers).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("starts a queued row as a fresh turn when an idle host receives a stale target", async () => {
    const { host, runtime } = build();
    const selected = await start(host, "selected");
    host.endTurn("s1", "rt_1", "completed");
    await tick();
    expect((await host.sendQueuedNow(owner, selected.turn.id, "stale")).delivery).toBe("started");
    await tick();
    expect(runtime.prompts.map((row) => row.content)).toEqual(["selected"]);
    expect(runtime.steers).toEqual([]);
  });

  it("turn ending during attachment IO refuses steering and keeps input for the normal next turn", async () => {
    const { host, runtime } = build();
    const active = await start(host, "active"), selected = await start(host, "selected");
    runtime.steer = vi.fn(async () => {
      host.endTurn("s1", active.turn.id, "completed");
      host.ingest(envelope("s1", "new-turn", { type: "agent_start" }));
      await tick();
      return { accepted: false };
    });
    expect((await host.sendQueuedNow(owner, selected.turn.id, active.turn.id)).delivery).toBe("queued");
    expect(host.queueEntries("s1")[0]!.content).toBe("selected");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("steering unavailable and pending Plan approval never discard input or grant approval", async () => {
    const { host, runtime, approvals } = build();
    const active = await start(host, "active"), selected = await start(host, "selected");
    runtime.refuseSteers = true;
    expect((await host.sendQueuedNow(owner, selected.turn.id)).delivery).toBe("queued");
    host.ingest(envelope("s1", active.turn.id, { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "p1", title: "T", question: "?" }));
    await expect(host.sendQueuedNow(owner, selected.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(approvals.contract).toEqual([]);
    expect(approvals.tool).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });
});

describe("local continue authorizes only its restored queue", () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  async function restored() {
    const store = new MemoryQueueStore();
    for (const [id, sessionId, content] of [["q1", "s1", "first"], ["q2", "s1", "second"], ["q3", "s2", "other"]]) {
      await store.push({ id: id!, sessionId: sessionId!, content: content!, principalSubject: "desktop",
        effectivePermissionMode: "ask", inputHash: content!, createdAt: 1 });
    }
    const f = build({ queueStore: store, local: true });
    f.sessions.summaries.set("s2", summary("s2"));
    await f.host.start();
    f.host.queueEntries("s1");
    return f;
  }

  it.each(["interrupted", "failed"] as const)("%s -> local continue -> terminal dispatches FIFO exactly once", async (status) => {
    const { host, runtime } = await restored();
    host.ingest(envelope("s1", "original", { type: "agent_start" }));
    host.endTurn("s1", "original", status);
    await tick();
    expect(runtime.prompts).toEqual([]);
    // Renderer prompts bypass startTurn/isBusy: reproduce the old missing hook.
    const continued = await runtime.prompt({ sessionId: "s1", content: "continue", effectivePermissionMode: "ask", principal: owner });
    host.ingest(envelope("s1", continued.turnId, { type: "agent_start" }));
    host.endTurn("s1", continued.turnId, "completed");
    await tick();
    expect(runtime.prompts.map((p) => p.content)).toEqual(["continue"]);
    expect(host.queueEntries("s1")).toHaveLength(2); // the pre-fix deadlock
    // Positive ACK may arrive after the fast terminal: don't resurrect it.
    host.resumeQueueAfterLocalPrompt(owner, "s1", continued.turnId);
    host.resumeQueueAfterLocalPrompt(owner, "s1", continued.turnId);
    await tick();
    expect(runtime.prompts.map((p) => p.content)).toEqual(["continue", "first"]);
    host.ingest(envelope("s1", continued.turnId, { type: "agent_end", messageIds: [] }));
    host.endTurn("s1", continued.turnId, "completed");
    host.kick("s1");
    await tick();
    expect(runtime.prompts).toHaveLength(2);
    host.endTurn("s1", "rt_2", "completed");
    await tick();
    expect(runtime.prompts.map((p) => p.content)).toEqual(["continue", "first", "second"]);
    expect(host.queueEntries("s2")).toHaveLength(1);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("ACK before agent_start reserves the continued turn until owner settlement", async () => {
    const { host, runtime } = await restored();
    host.resumeQueueAfterLocalPrompt(owner, "s1", "continued");
    await tick();
    expect(runtime.prompts).toEqual([]);
    host.ingest(envelope("s1", "continued", { type: "agent_start" }));
    host.endTurn("s1", "continued", "completed");
    await tick();
    expect(runtime.prompts.map((p) => p.content)).toEqual(["first"]);
  });

  it.each(["kick", "old settlement"])("ACK before agent_start during an unfinished held drain (%s) keeps its own identity", async (trigger) => {
    const { host, runtime } = await restored();
    if (trigger === "kick") host.kick("s1");
    else host.endTurn("s1", "old", "interrupted");
    // No await: drain() sets draining synchronously and cannot leave its
    // admission await before this authoritative local ACK arrives.
    host.resumeQueueAfterLocalPrompt(owner, "s1", "continued");
    expect(host.getTurn("continued").status).toBe("running");
    expect(host.getTurn("q1").status).toBe("queued");
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual(["q1", "q2"]);
    host.ingest(envelope("s1", "continued", { type: "agent_start" }));
    await tick();
    expect(runtime.prompts).toEqual([]);
    expect(host.getTurn("q1").status).toBe("queued");
    host.ingest(envelope("s1", "continued", { type: "agent_end", messageIds: [] }));
    host.endTurn("s1", "continued", "completed");
    await tick();
    expect(runtime.prompts.map((p) => p.content)).toEqual(["first"]);
    expect(host.getTurn("q1").status).toBe("running");
    host.ingest(envelope("s1", "continued", { type: "agent_end", messageIds: [] }));
    host.endTurn("s1", "continued", "completed");
    await tick();
    expect(runtime.prompts.map((p) => p.content)).toEqual(["first"]);
    host.endTurn("s1", "rt_1", "completed");
    host.endTurn("s1", "rt_1", "completed");
    await tick();
    expect(runtime.prompts.map((p) => p.content)).toEqual(["first", "second"]);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(host.queueEntries("s2")).toHaveLength(1);
  });

  it("local ACK still resolves an established runtime alias instead of reserving a second turn", async () => {
    const { host, runtime } = await restored();
    await host.attach(owner, { sessionId: "s1" });
    await tick();
    expect(runtime.prompts.map((p) => p.content)).toEqual(["first"]);
    expect(host.getTurn("q1").status).toBe("running");
    // Reload remaining fake persisted records held, keeping the established
    // rt_1 -> q1 mapping. The ACK must recognize the current owner by alias.
    await host.start();
    host.kick("s1");
    host.resumeQueueAfterLocalPrompt(owner, "s1", "rt_1");
    expect(() => host.getTurn("rt_1")).toThrow();
    host.endTurn("s1", "rt_1", "completed");
    await tick();
    expect(host.getTurn("q1").status).toBe("completed");
    expect(runtime.prompts.map((p) => p.content)).toEqual(["first", "second"]);
  });

  it("failed continue, observation, kick and terminal events do not release restored work", async () => {
    const { host, runtime } = await restored();
    runtime.failNext = true;
    await expect(runtime.prompt({ sessionId: "s1", content: "continue", effectivePermissionMode: "ask", principal: owner })).rejects.toThrow();
    await host.attach(viewer, { sessionId: "s1" });
    host.kick("s1");
    host.endTurn("s1", "unknown", "failed");
    expect(() => host.resumeQueueAfterLocalPrompt(controller, "s1", "continued")).toThrow();
    expect(() => host.resumeQueueAfterLocalPrompt({ ...owner }, "s1", "continued")).toThrow();
    await tick();
    expect(runtime.prompts).toEqual([]);
    expect(host.queueEntries("s1")).toHaveLength(2);
  });

  it("pendingPlan is not approved by a prompt ACK and stays held after planning clears", async () => {
    const { host, runtime, approvals } = await restored();
    host.ingest(envelope("s1", "continued", { type: "agent_start" }));
    host.ingest(envelope("s1", "continued", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "p", title: "Plan", question: "?" }));
    host.resumeQueueAfterLocalPrompt(owner, "s1", "continued");
    host.endTurn("s1", "continued", "completed");
    host.ingest(envelope("s1", undefined, { type: "planning_state", state: "inactive" }));
    await tick();
    expect(runtime.prompts).toEqual([]);
    expect(approvals.contract).toEqual([]);
    expect(approvals.tool).toEqual([]);
  });

  it("a continue ACK does not erase an uncertain steering receipt", async () => {
    const { host, runtime } = await restored();
    host.ingest(envelope("s1", "old", { type: "agent_start" }));
    runtime.steer = vi.fn().mockRejectedValueOnce(new Error("unknown ACK")).mockResolvedValue({ accepted: true });
    await expect(host.sendQueuedNow(owner, "q1", "old")).rejects.toThrow("unknown ACK");
    host.endTurn("s1", "old", "interrupted");
    host.ingest(envelope("s1", "continued", { type: "agent_start" }));
    host.resumeQueueAfterLocalPrompt(owner, "s1", "continued");
    host.endTurn("s1", "continued", "completed");
    await tick();
    expect(runtime.prompts).toEqual([]);
    await host.sendQueuedNow(owner, "q1", "continued");
    expect(runtime.steer).toHaveBeenLastCalledWith(expect.objectContaining({ turnId: "old", sessionMessageId: "q1" }));
    await tick();
    expect(runtime.prompts).toEqual([]); // the ACK did not secretly clear held either
  });
});

it("a main turn ending keeps delegate approvals and never makes an idle session busy", async () => {
  const { host, approvals, received } = build();
  host.ingest(envelope("s1", "main", { type: "agent_start" }));
  host.ingest(envelope("s1", "main", { type: "tool_permission_request", request: {
    requestId: "root", sessionId: "s1", toolCallId: "root-call", toolName: "Bash",
    argsPreview: {}, risk: "high", reason: "root",
  } }));
  host.ingest({ ...envelope("s1", "main", { type: "tool_permission_request", request: {
    requestId: "child", sessionId: "s1", toolCallId: "child-call", toolName: "Write",
    argsPreview: {}, risk: "high", reason: "child", parentToolCallId: "task",
  } }), parentToolCallId: "task" });
  host.ingest(envelope("s1", "main", { type: "agent_end", messageIds: [] }));
  expect(host.pendingApprovals("s1").map((approval) => approval.id)).toEqual(["child"]);
  expect((await host.snapshot("s1")).session.status).toBe("idle");
  expect(received.filter((event) => event.kind === "approval.resolved").map((event) => (event.payload as { approvalId: string }).approvalId)).toEqual(["root"]);
  const result = await host.respondApproval(approver, { approvalId: "child", decision: "allow-once", context: { requestId: "r" } });
  expect(result).toMatchObject({ approvalId: "child", status: "resolved", decision: "allow-once" });
  expect((await host.snapshot("s1")).session.status).toBe("idle");
  expect(approvals.tool).toEqual([{ requestId: "child", decision: "allow-once" }]);
});

it("a delegate permission request does not mark a running main turn as waiting", async () => {
  const { host } = build();
  host.ingest(envelope("s1", "main", { type: "agent_start" }));
  host.ingest({ ...envelope("s1", "main", { type: "tool_permission_request", request: {
    requestId: "child", sessionId: "s1", toolCallId: "child-call", toolName: "Write",
    argsPreview: {}, risk: "high", reason: "child", parentToolCallId: "task",
  } }), parentToolCallId: "task" });
  expect(host.getTurn("main").status).toBe("running");
  expect((await host.snapshot("s1")).session.status).toBe("running");
  expect(host.pendingApprovals("s1").map((approval) => approval.id)).toEqual(["child"]);
});

it("a late continue terminal cannot cancel the next turn's approval", async () => {
  const { host, approvals, received } = build();
  host.ingest(envelope("s1", "continued", { type: "agent_start" }));
  host.endTurn("s1", "continued", "completed");
  host.ingest(envelope("s1", "next", { type: "agent_start" }));
  host.ingest(envelope("s1", "next", { type: "tool_permission_request", request: {
    requestId: "next-approval", sessionId: "s1", toolCallId: "c", toolName: "Bash",
    argsPreview: {}, risk: "high", reason: "requires approval",
  } }));
  host.ingest(envelope("s1", "continued", { type: "agent_end", messageIds: [] }));
  host.endTurn("s1", "continued", "completed");
  expect(host.getTurn("next").status).toBe("waiting_approval");
  expect((await host.snapshot("s1")).session.status).toBe("waiting_permission");
  expect(received.filter((e) => e.kind === "approval.resolved")).toEqual([]);
  expect(approvals.tool).toEqual([]);
});

describe("queued dispatch identity before runtime ACK", () => {
  it("early agent_start belongs to the dequeued record, never the next reorderable queue head", async () => {
    const { host, runtime, received } = build({ local: true });
    const send = (text: string) => host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text }, context: { requestId: text } });
    const active = await send("active");
    const first = await send("first");
    const second = await send("second");
    const third = await send("third");
    let acknowledge!: () => void;
    runtime.prompt = async (request) => {
      runtime.prompts.push(request);
      host.ingest(envelope("s1", "dispatch-runtime", { type: "agent_start" }));
      await new Promise<void>((resolve) => { acknowledge = resolve; });
      return { turnId: "dispatch-runtime" };
    };
    host.ingest(envelope("s1", active.turn.id, { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf("function"));
    try {
      expect(host.getTurn(first.turn.id).status).toBe("running");
      expect(host.getTurn(second.turn.id).status).toBe("queued");
      expect(received.filter((event) => event.kind === "turn.started").at(-1)?.turnId).toBe(first.turn.id);
      expect(await host.reorderTurn(owner, second.turn.id, { sessionId: "s1", targetId: third.turn.id, placement: "after" })).toEqual({ moved: true });
      expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([third.turn.id, second.turn.id]);
      await expect(host.reorderTurn(owner, first.turn.id, "down")).rejects.toMatchObject({ code: "CONFLICT" });
    } finally { acknowledge(); }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.getTurn(first.turn.id).status).toBe("running");
    expect(host.getTurn(second.turn.id).status).toBe("queued");
  });
});

it("queued terminal before prompt ACK does not resurrect the finished task or steal its successor", async () => {
  const { host, runtime } = build({ local: true });
  const send = (text: string) => host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text }, context: { requestId: text } });
  const active = await send("active");
  const first = await send("first");
  const second = await send("second");
  const third = await send("third");
  let acknowledge!: () => void;
  runtime.prompt = async (request) => {
    runtime.prompts.push(request);
    if (request.content === "first") {
      host.ingest(envelope("s1", "fast-runtime", { type: "agent_start" }));
      host.ingest(envelope("s1", "fast-runtime", { type: "agent_end", messageIds: [] }));
      await new Promise<void>((resolve) => { acknowledge = resolve; });
      return { turnId: "fast-runtime" };
    }
    return { turnId: `runtime-${request.content}` };
  };
  host.ingest(envelope("s1", active.turn.id, { type: "agent_end", messageIds: [] }));
  await vi.waitFor(() => expect(acknowledge).toBeTypeOf("function"));
  expect(host.getTurn(first.turn.id).status).toBe("completed");
  expect(host.getTurn(second.turn.id).status).toBe("queued");
  acknowledge();
  await vi.waitFor(() => expect(host.getTurn(second.turn.id).status).toBe("running"));
  expect(host.getTurn(first.turn.id).status).toBe("completed");
  expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([third.turn.id]);
  host.ingest(envelope("s1", "fast-runtime", { type: "agent_end", messageIds: [] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(host.getTurn(second.turn.id).status).toBe("running");
  expect(runtime.prompts.map((request) => request.content)).toEqual(["active", "first", "second"]);
});

it("the last dequeued task keeps its queue identity when agent_start precedes ACK", async () => {
  const { host, runtime, received } = build();
  const active = await host.startTurn(owner, { sessionId: "s1", input: { text: "active" }, context: { requestId: "last-active" } });
  const last = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "last" }, context: { requestId: "last" } });
  runtime.prompt = async () => {
    host.ingest(envelope("s1", "last-runtime", { type: "agent_start" }));
    return { turnId: "last-runtime" };
  };
  host.ingest(envelope("s1", active.turn.id, { type: "agent_end", messageIds: [] }));
  await vi.waitFor(() => expect(host.getTurn(last.turn.id).status).toBe("running"));
  expect(received.filter((event) => event.kind === "turn.started").at(-1)?.turnId).toBe(last.turn.id);
  expect(host.queueEntries("s1")).toEqual([]);
  host.ingest(envelope("s1", "last-runtime", { type: "agent_end", messageIds: [] }));
  expect(host.getTurn(last.turn.id).status).toBe("completed");
});

describe("collaboration input identity", () => {
  const send = (host: AgentHost, text: string, id?: string) => host.startTurn(owner, {
    sessionId: "s1", admission: "queue", input: {text, ...(id ? {sessionMessageId:id} : {})}, context: {requestId:"test-steer"},
  });
  it("steers by a separate ledger ID, preserves ordinary IDs and avoids duplicate sends", async () => {
    const {host,runtime}=build();
    await send(host,"active");
    const extra=await send(host,"correction","ledger-1");
    expect((await host.sendQueuedNow(owner,extra.turn.id)).delivery).toBe("steered");
    expect(runtime.steers[0]).toMatchObject({collaborationMessageId:"ledger-1",turnId:"rt_1"});
    expect(runtime.steers[0].sessionMessageId).toBeUndefined();
    await host.sendQueuedNow(owner,extra.turn.id);
    expect(runtime.steers).toHaveLength(1);
    expect(host.queueEntries("s1")).toHaveLength(0);
  });
  it("queued collaboration and refused steering drain without an edit ID", async () => {
    const {host,runtime}=build();
    await send(host,"active");
    const extra=await send(host,"correction","ledger-2");
    runtime.refuseSteers=true;
    expect((await host.sendQueuedNow(owner,extra.turn.id)).delivery).toBe("queued");
    host.endTurn("s1","rt_1","completed");
    await vi.waitFor(() => expect(runtime.prompts).toHaveLength(2));
    expect(runtime.prompts[1]).toMatchObject({sessionMessageId:"ledger-2",content:"correction"});
    expect(runtime.prompts[1].userMessageId).toBeUndefined();
  });
});


describe("AgentHost session activity", () => {
  it("projects bounded live session activity and notifies host subscribers across sessions", async () => {
    const { host, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    const events: RacpEventEnvelope[] = [];
    host.subscribe(viewer, { scope: "host" }, { deliver: event => events.push(event), close: () => {} });
    host.ingest(envelope("s1", "a", { type: "agent_start" }));
    host.ingest(envelope("s2", "b", { type: "agent_start" }));
    host.ingest(envelope("s1", "a", { type: "message_start", message: message("m1", "") }));
    for (const deltaText of ["正在核对 ", "手机列表"]) host.ingest(envelope("s1", "a", {
      type: "message_update", stream: "delta", message: message("m1", ""), deltaText,
    }));
    expect((await host.snapshot("s1")).session.activity).toEqual({ kind: "assistant", text: "正在核对 手机列表" });
    expect((await host.snapshot("s2")).session.activity).toBeUndefined();
    const before = events.length;
    host.ingest(envelope("s1", "a", { type: "message_update", stream: "delta", message: message("m1", ""), deltaThinking: "private reasoning" }));
    expect(events).toHaveLength(before);
    for (let i = 0; i < 6; i++) host.ingest(envelope("s2", "b", {
      type: "tool_start", toolCallId: "c" + i, toolName: "Read", args: { path: "src/file.ts", token: "SECRET", content: "PRIVATE" },
    }));
    host.ingest(envelope("s2", "b", { type: "tool_end", toolCallId: "c5", result: "PRIVATE RESULT", isError: true }));
    const activity = (await host.snapshot("s2")).session.activity;
    expect(activity?.kind).toBe("tools");
    if (activity?.kind !== "tools") throw new Error("expected tools");
    expect(activity.tools.map(tool => tool.id)).toEqual(["c2", "c3", "c4", "c5"]);
    expect(activity.tools[3]).toMatchObject({ status: "error", toolArgs: { path: "src/file.ts" } });
    expect(JSON.stringify(events)).not.toMatch(/SECRET|PRIVATE|private reasoning/);
    expect(events.filter(event => event.kind === "session.activity").map(event => event.sessionId)).toContain("s2");
    host.ingest(envelope("s1", "a", { type: "message_end", message: message("m1", "x".repeat(300) + "最新进展", "complete") }));
    const final = (await host.snapshot("s1")).session.activity;
    expect(final?.kind === "assistant" && final.text.length).toBe(240);
    expect(final?.kind === "assistant" && final.text.endsWith("最新进展")).toBe(true);
    host.ingest(envelope("s1", "next", { type: "agent_start" }));
    expect((await host.snapshot("s1")).session.activity).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ kind: "session.activity", payload: { sessionId: "s1", activity: null } });
  });
});


describe("provider reconnect snapshots", () => {
  const status = (activity?: import('@asterdesk/shared').AgentActivity) => ({sessionId:'s1',isRunning:true,pendingToolConfirmations:0,activity});
  it("keeps both retry phases for reattach and ignores child or old-turn states", async () => {
    const {host}=build();host.ingest(envelope('s1','t',{type:'agent_start'}));
    const retry={phase:'retrying' as const,attempt:1,since:1000};
    host.ingest(envelope('s1','t',{type:'status',status:status(retry)}));
    expect((await host.snapshot('s1')).providerReconnect).toEqual({attempt:1,since:1000});
    host.ingest({...envelope('s1','t',{type:'status',status:status()}),parentToolCallId:'delegate'});
    host.ingest(envelope('s1','old',{type:'status',status:status()}));
    expect((await host.snapshot('s1')).providerReconnect).toEqual({attempt:1,since:1000});
    host.ingest(envelope('s1','t',{type:'status',status:status({phase:'waiting-model',retryAttempt:2,since:2000})}));
    expect((await host.snapshot('s1')).providerReconnect).toEqual({attempt:2,since:2000});
    host.ingest(envelope('s1','t',{type:'status',status:status()}));
    expect((await host.snapshot('s1')).providerReconnect).toBeUndefined();
  });
  it("clears only on fresh response content and on terminal settlement", async () => {
    const {host}=build();host.ingest(envelope('s1','t',{type:'agent_start'}));
    const begin=()=>host.ingest(envelope('s1','t',{type:'status',status:status({phase:'retrying',attempt:1,since:1000})}));
    begin();host.ingest(envelope('s1','t',{type:'message_start',message:message('m','')}));
    expect((await host.snapshot('s1')).providerReconnect).toBeDefined();
    host.ingest(envelope('s1','t',{type:'message_update',stream:'delta',message:message('m',''),deltaThinking:'resumed'}));
    expect((await host.snapshot('s1')).providerReconnect).toBeUndefined();
    begin();host.ingest(envelope('s1','t',{type:'agent_end',messageIds:[]}));
    expect((await host.snapshot('s1')).providerReconnect).toBeUndefined();
  });
});


describe("ordinary provider waiting snapshots and catalogue", () => {
  const status = (activity?: import('@asterdesk/shared').AgentActivity) => ({sessionId:'s1',isRunning:true,pendingToolConfirmations:0,activity});
  it("publishes current waiting/retry activity while retaining the underlying tool preview", async () => {
    const {host}=build();const events: RacpEventEnvelope[]=[];
    host.subscribe(viewer,{scope:'host'},{deliver:event=>events.push(event),close:()=>{}});
    host.ingest(envelope('s1','t',{type:'agent_start'}));
    host.ingest(envelope('s1','t',{type:'tool_start',toolCallId:'read',toolName:'Read',args:{path:'file.ts'}}));
    host.ingest(envelope('s1','t',{type:'status',status:status({phase:'waiting-model',since:1000})}));
    let snapshot=await host.snapshot('s1');
    expect(snapshot.providerWaiting).toEqual({since:1000});expect(snapshot.providerReconnect).toBeUndefined();
    expect(snapshot.session.activity).toEqual({kind:'provider',phase:'waiting-model',since:1000});
    expect(events.at(-1)).toMatchObject({kind:'session.activity',payload:{activity:{kind:'provider',phase:'waiting-model',since:1000}}});
    host.ingest({...envelope('s1','t',{type:'status',status:status()}),parentToolCallId:'child'});
    host.ingest(envelope('s1','old',{type:'status',status:status()}));
    host.ingest(envelope('s1','t',{type:'message_start',message:message('m','')}));
    expect((await host.snapshot('s1')).providerWaiting).toEqual({since:1000});
    host.ingest(envelope('s1','t',{type:'status',status:status({phase:'waiting-model',retryAttempt:2,since:1500})}));
    snapshot=await host.snapshot('s1');expect(snapshot.providerWaiting).toBeUndefined();
    expect(snapshot.session.activity).toEqual({kind:'provider',phase:'retrying',attempt:2,since:1500});
    host.ingest(envelope('s1','t',{type:'status',status:status({phase:'waiting-model',since:1800})}));
    host.ingest(envelope('s1','t',{type:'message_update',stream:'delta',message:message('m',''),deltaThinking:'fresh'}));
    snapshot=await host.snapshot('s1');expect(snapshot.providerWaiting).toBeUndefined();
    expect(snapshot.session.activity?.kind).toBe('tools');
    expect(events.at(-1)).toMatchObject({kind:'session.activity',payload:{activity:{kind:'tools'}}});
  });
  it("preserves waiting on old output and clears it at settlement without resurrection", async () => {
    const {host}=build();host.ingest(envelope('s1','t',{type:'agent_start'}));
    const waiting={phase:'waiting-model' as const,since:Date.parse('2026-09-10T00:00:00.900Z')};
    const begin=()=>host.ingest(envelope('s1','t',{type:'status',status:status(waiting)}));
    begin();
    host.ingest({...envelope('s1','t',{type:'message_update',stream:'delta',message:message('m',''),deltaText:'old'}),ts:waiting.since-1});
    expect((await host.snapshot('s1')).providerWaiting).toEqual({since:waiting.since});
    host.ingest(envelope('s1','t',{type:'message_update',stream:'delta',message:message('m',''),deltaText:'new'}));
    expect((await host.snapshot('s1')).providerWaiting).toBeUndefined();
    begin();host.ingest(envelope('s1','t',{type:'agent_end',messageIds:[]}));
    expect((await host.snapshot('s1')).providerWaiting).toBeUndefined();
    begin();expect((await host.snapshot('s1')).providerWaiting).toBeUndefined();
  });
});
