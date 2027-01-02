import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, type PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import { DEFAULT_CONTEXT_STRATEGY } from "@asterdesk/shared";
import { type MessageEntry } from "./pi-runtime-types.js";
import type { AgentEventEnvelope, ContextCompactionProgress, ContextCompactionRecord, UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime, estimateRestoredContext } from "./runtime.js";
import { SubagentContext } from "./subagent-context.js";
import { TrustedExtensionRunner } from "./extensions/runner.js";
import { backgroundCompactionLimit, contextBudget, summaryBudget } from "./context-compaction-policy.js";
import { ContextCompactionController } from "./context-compaction.js";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { buildProviderModel, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";
import { genericModelConfig } from "./model-capabilities.js";
import { delegateEntry, parseDelegateContext, newerDelegateContext, validDelegateContext, MAX_DELEGATE_CONTEXT_BYTES } from "./delegate-context.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function response(text = "Complete fixture summary", finish = "stop"): Response {
  return new Response(`data: ${JSON.stringify({ id: "summary", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\ndata: {"id":"summary","choices":[{"index":0,"delta":{},"finish_reason":"${finish}"}]}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } });
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanups.splice(0)) await close(); vi.restoreAllMocks(); });
function profileDraft<T extends { profileSection?: string; kind?: string }>(topics: T[] = []) {
  return JSON.stringify({ chapters: {
    work_learning: topics.filter(item => item.profileSection === "work_learning"),
    personal: topics.filter(item => item.profileSection === "personal"),
    stable_preferences: topics.filter(item => item.profileSection === "stable_preferences"),
    current_focus: topics.filter(item => item.profileSection === "current_focus"),
    recent_activity: topics.filter(item => item.profileSection === "recent_activity"),
  }, openItems: topics.filter(item => item.kind === "open_item") });
}

function actor(kind: "main" | "child", options: {
  summary?: () => Promise<Response>; profile?: () => Promise<Response>; persist?: () => Promise<void>; assistant?: boolean; input?: string;
  reconcile?: (params: unknown) => Promise<unknown>;
  progressSave?: (progress: ContextCompactionProgress) => Promise<void>;
  compaction?: ContextCompactionRecord;
  contextStrategy?: string; window?: number; projectRules?: string; modelId?: string; apiStyle?: string; maxTokens?: number;
} = {}) {
  const modelId = options.modelId ?? "model";
  const provider: RuntimeProviderConfig = { id: "fixture", name: "Fixture", modelId, apiKey: "fixture-only",
    apiStyle: options.apiStyle ?? "openai-chat", authKind: "api_key_and_base_url", baseUrl: "https://fixture.invalid/v1", supportsReasoning: false,
    supportedThinkingLevels: ["off"], modelConfig: { ...genericModelConfig(modelId, "https://fixture.invalid/v1"), contextWindow: options.window ?? 32_000, maxTokens: options.maxTokens ?? 4_000 } };
  const model = buildProviderModel(provider);
  const entries: MessageEntry[] = [];
  entries.push(delegateEntry(entries, "input", { role: "user", content: "Preserve goal", timestamp: 1 }));
  entries.push(delegateEntry(entries, "evidence", { role: "assistant", content: [{ type: "text", text: "x".repeat(62_000) }],
    api: model.api, provider: model.provider, model: model.id, stopReason: "stop", usage, timestamp: 2 }));
  vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) =>
    String(init?.body).includes("five-chapter personal assistant profile")
      ? options.profile?.() ?? Promise.resolve(response(profileDraft()))
      : options.summary?.() ?? Promise.resolve(response()));
  const writes: ContextCompactionRecord[] = [];
  const events: AgentEventEnvelope["event"][] = [];
  const progressWrites: ContextCompactionProgress[] = [];
  if (kind === "child") {
    const agent = new Agent({ initialState: { model, messages: [] }, streamFn: () => { throw new Error("Unexpected foreground request"); } });
    const child = new SubagentContext({ owner: "task", sessionId: "fixture-session", agent, entries,
      enabled: true, strategy: "summary", signal: new AbortController().signal,
      binding: () => ({ model, provider, models: createProviderModels(provider, model), sessionId: "fixture-session" }),
      persist: async (checkpoint) => { await options.persist?.(); writes.push(checkpoint); } });
    cleanups.push(() => child.close());
    return { controller: child.controller, entries: child.entries, model, provider, writes,
      checkpoint: () => child.checkpoint, stop: () => child.close(), changeConfig: () => child.invalidate() };
  }
  const history: UiMessage[] = [{ id: "input", role: "user", content: options.input ?? "Preserve goal", createdAt: "2026-10-01T00:00:00Z" },
    { id: "evidence", role: "assistant", content: "x".repeat(62_000), status: "complete", createdAt: "2026-10-01T00:00:01Z" }];
  const runtime = new DesktopAgentRuntime({ sessionId: "fixture-session", mode: "agent", provider, thinkingLevel: "off", history,
    compaction: options.compaction, assistantCoordinator: options.assistant, assistantHistoryRecall: options.assistant, contextStrategy: options.contextStrategy,
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { onNotification: () => () => {}, call: async <T = unknown>(method: string, params?: unknown) => {
      if (method === "project.instructions.resolve" && options.projectRules) {
        return { entries: [{ source: "AGENTS.md", content: options.projectRules }] } as T;
      }
      if (method === "memory.compactionReconcile") return await options.reconcile?.(params) as T;
      if (method === "session.setCompactionProgress") {
        const progress = (params as { progress: ContextCompactionProgress }).progress;
        await options.progressSave?.(progress);
        progressWrites.push(progress);
      }
      if (method === "session.appendCompaction") {
        await options.persist?.(); writes.push((params as { compaction: ContextCompactionRecord }).compaction);
      }
      return undefined as T;
    } }, onEvent: envelope => { events.push(envelope.event); } });
  const internal = runtime as unknown as { contextCompaction: ContextCompactionController; fullEntries: MessageEntry[];
    activeCompaction?: ContextCompactionRecord; model: typeof model };
  cleanups.push(() => runtime.dispose());
  return { runtime, events, progressWrites, controller: internal.contextCompaction, entries: internal.fullEntries, model: internal.model, provider, writes,
    checkpoint: () => internal.activeCompaction, stop: () => runtime.abort(), changeConfig: () => runtime.setCompactionSettings({ enabled: false, reserveTokens: 0, keepRecentTokens: 0 }) };
}
const turn = { toolResults: [], message: undefined } as unknown as PrepareNextTurnContext;

it("discloses a prepared background draft after settlement, drains progress, then installs at the next boundary", async () => {
  const entered = deferred<void>(), summary = deferred<Response>();
  const saving = deferred<void>(), saved = deferred<void>();
  const secretSummary = "Prepared fixture summary is readable before installation";
  const f = actor("main", { summary: () => { entered.resolve(); return summary.promise; },
    progressSave: async progress => {
      if (progress.phase === "prepared") { saving.resolve(); await saved.promise; }
    } });
  if (!f.runtime) throw new Error("Expected main runtime");
  f.controller.maybeStartBackgroundCompaction("completed_turn");
  await entered.promise;
  const start = f.events?.find(e => e.type === "compaction_start");
  if (start?.type !== "compaction_start") throw new Error("Expected start event");
  expect(f.runtime.getStatus().isRunning).toBe(false);
  const generation = f.runtime.getStatus().contextGeneration;
  const job = f.controller.backgroundCompaction!;
  f.entries.push(delegateEntry(f.entries, "live-tail", { role: "user", content: "new unsummarized goal", timestamp: 3 }));
  summary.resolve(response(secretSummary));
  await job.promise;
  expect(f.runtime.getStatus().compactionProgress).toEqual({ ...start.progress, phase: "prepared", preview: { summary: secretSummary } });
  expect(f.runtime.getStatus().isRunning).toBe(false);
  expect(f.runtime.getStatus().contextGeneration).toBe(generation);
  expect(f.events).toContainEqual(expect.objectContaining({ type: "status", status: expect.objectContaining({
    isRunning: false, compactionProgress: { ...start.progress, phase: "prepared", preview: { summary: secretSummary } },
  }) }));
  expect(f.events?.filter(e => e.type === "compaction_end")).toEqual([]);
  expect(JSON.stringify(f.events)).toContain(secretSummary);
  expect(JSON.stringify(f.entries)).not.toContain(secretSummary);
  expect(vi.mocked(globalThis.fetch).mock.calls).toHaveLength(1);
  expect(f.writes).toEqual([]);
  expect(f.checkpoint()).toBeUndefined();
  let installed = false;
  const pending = f.controller.prepareNextTurnWithoutExtensions(turn).then(result => { installed = true; return result; });
  try {
    await saving.promise;
    expect(installed).toBe(false);
    expect(f.writes).toEqual([]);
  } finally { saved.resolve(); }
  const next = await pending;
  expect(f.progressWrites?.map(p => p.phase)).toEqual(["running", "prepared"]);
  expect(JSON.stringify(f.progressWrites)).not.toContain(secretSummary);
  expect(f.writes).toHaveLength(1);
  expect(f.checkpoint()?.throughMessageId).toBe("evidence");
  expect(JSON.stringify(next.context?.messages)).toContain("new unsummarized goal");
  expect(f.runtime.getStatus().compactionProgress).toBeUndefined();
  expect(f.events?.filter(e => e.type === "compaction_end")).toHaveLength(1);
});

it.each(["stop", "dispose", "config", "model", "generation", "abort", "replacement", "failure"] as const)(
  "does not disclose prepared for a %s background result", async change => {
    const entered = deferred<void>(), summary = deferred<Response>();
    const f = actor("main", { summary: () => { entered.resolve(); return summary.promise; } });
    if (!f.runtime) throw new Error("Expected main runtime");
    f.controller.maybeStartBackgroundCompaction();
    await entered.promise;
    const job = f.controller.backgroundCompaction!;
    if (change === "stop") await f.stop();
    else if (change === "dispose") await f.runtime.dispose();
    else if (change === "config") f.changeConfig();
    else if (change === "model") f.model.contextWindow = 24_000;
    else if (change === "generation") job.generation = -1;
    else if (change === "abort") job.abort.abort();
    else if (change === "replacement") f.controller.backgroundCompaction = { ...job };
    summary.resolve(response("private draft", change === "failure" ? "length" : "stop"));
    await job.promise;
    expect(f.events?.filter(e => e.type === "status" && e.status.compactionProgress?.phase === "prepared")).toEqual([]);
    expect(f.progressWrites?.some(p => p.phase === "prepared")).toBe(false);
    expect(f.writes).toEqual([]);
  });

it.each(["stop", "dispose", "config"] as const)("interrupts an already prepared draft on %s without installing it", async change => {
  const f = actor("main");
  if (!f.runtime) throw new Error("Expected main runtime");
  f.controller.maybeStartBackgroundCompaction();
  await f.controller.backgroundCompaction!.promise;
  const prepared = f.runtime.getStatus().compactionProgress;
  expect(prepared?.phase).toBe("prepared");
  if (change === "stop") await f.stop();
  else if (change === "dispose") await f.runtime.dispose();
  else f.changeConfig();
  expect(f.runtime.getStatus().compactionProgress).toMatchObject({ id: prepared?.id, phase: "interrupted" });
  expect(f.runtime.getStatus().compactionProgress).not.toHaveProperty("preview");
  expect(f.writes).toEqual([]);
});

it.each([undefined, DEFAULT_CONTEXT_STRATEGY, "plugin:missing/notes"])(
  "installs a prepared native checkpoint through the real prompt boundary with selection %s", async contextStrategy => {
    // Explicit baseline: a previous native/default-fallback boundary prepared this frozen snapshot.
    const f = actor("main", { contextStrategy });
    if (!f.runtime) throw new Error("Expected main runtime");
    f.controller.maybeStartBackgroundCompaction("completed_turn");
    await f.controller.backgroundCompaction!.promise;
    const prepared = f.runtime.getStatus().compactionProgress;
    expect(prepared?.phase).toBe("prepared");
    expect(f.writes).toEqual([]);
    const generation = f.runtime.getStatus().contextGeneration;
    await f.runtime.prompt("NEW_TASK_AFTER_PREPARED_CHECKPOINT");
    expect(f.writes).toHaveLength(1);
    expect(f.checkpoint()?.throughMessageId).toBe("evidence");
    expect(f.runtime.getStatus().contextGeneration).toBeGreaterThan(generation ?? 0);
    expect(f.runtime.getStatus().compactionProgress).toBeUndefined();
    expect(f.runtime.getMemoryDiagnostics().historyEntries).toBeGreaterThanOrEqual(2);
    const body = String(vi.mocked(globalThis.fetch).mock.calls.at(-1)?.[1]?.body);
    expect(body).toContain("Complete fixture summary");
    expect(body).toContain("NEW_TASK_AFTER_PREPARED_CHECKPOINT");
    expect(body).not.toContain("x".repeat(62_000));
    expect(f.events?.filter(e => e.type === "compaction_end" && e.ok)).toHaveLength(1);
  });

it.each(["abort", "dispose"] as const)("%s during native fallback's prepared-progress drain never installs or dispatches", async action => {
  const saving = deferred<void>(), release = deferred<void>(), installing = deferred<void>();
  const f = actor("main", { contextStrategy: "plugin:missing/notes", progressSave: async progress => {
    if (progress.phase === "prepared") { saving.resolve(); await release.promise; }
  } });
  if (!f.runtime) throw new Error("Expected main runtime");
  f.controller.maybeStartBackgroundCompaction("completed_turn");
  await f.controller.backgroundCompaction!.promise;
  await saving.promise;
  const install = f.controller.installBackgroundCompactionIfReady.bind(f.controller);
  vi.spyOn(f.controller, "installBackgroundCompactionIfReady").mockImplementation((wait, signal) => {
    installing.resolve();
    return install(wait, signal);
  });
  const pending = f.runtime.prompt("CANCELLED_FALLBACK_TASK");
  try {
    await installing.promise;
    await f.runtime[action]();
    expect(f.writes).toEqual([]);
  } finally { release.resolve(); }
  await pending;
  expect(f.writes).toEqual([]);
  expect(f.checkpoint()).toBeUndefined();
  expect(vi.mocked(globalThis.fetch).mock.calls).toHaveLength(1); // Only the earlier background summary.
  expect(f.events?.filter(e => e.type === "compaction_end" && e.ok)).toEqual([]);
});

it.each([false, true])("waits at main prompt preflight for the pending checkpoint before sending the new user request (Stop=%s)", async stop => {
  const entered = deferred<void>(), waiting = deferred<void>(), summary = deferred<Response>();
  let calls = 0;
  const f = actor("main", { summary: () => {
    if (++calls === 1) { entered.resolve(); return summary.promise; }
    return Promise.resolve(response("Foreground completed"));
  } });
  if (!f.runtime) throw new Error("Expected main runtime");
  f.controller.maybeStartBackgroundCompaction("completed_turn");
  await entered.promise;
  const liveTail = "Preserve evidence appended after the frozen snapshot. ".repeat(200);
  f.entries.push(delegateEntry(f.entries, "live-tail", { role: "user", content: liveTail, timestamp: 3 }));
  const install = f.controller.installBackgroundCompactionIfReady.bind(f.controller);
  vi.spyOn(f.controller, "installBackgroundCompactionIfReady").mockImplementation((wait, signal) => {
    if (wait) waiting.resolve();
    return install(wait, signal);
  });
  let settled = false;
  const pending = f.runtime.prompt("Continue with the preserved evidence.").then(result => { settled = true; return result; });
  try {
    await waiting.promise;
    expect(settled).toBe(false);
    expect(f.writes).toHaveLength(0);
    expect(calls).toBe(1);
    if (stop) {
      await f.runtime.abort();
      await pending;
      expect(settled).toBe(true);
      expect(f.writes).toHaveLength(0);
      expect(calls).toBe(1);
    }
  } finally { summary.resolve(response()); }
  await pending;
  if (stop) {
    expect(f.writes).toHaveLength(0);
    expect(calls).toBe(1);
    return;
  }
  expect(f.writes).toHaveLength(1);
  expect(f.checkpoint()?.throughMessageId).toBe("evidence");
  expect(calls).toBe(2);
  const body = JSON.parse(String(vi.mocked(globalThis.fetch).mock.calls.at(-1)?.[1]?.body));
  expect(JSON.stringify(body)).toContain(liveTail);
  expect(JSON.stringify(body)).toContain("Continue with the preserved evidence.");
  expect(JSON.stringify(body)).not.toContain("x".repeat(62_000));
});

it.each(["main", "child"] as const)("retains %s budget warnings through owner rebuilds and removes them on actual checkpoint installation", async kind => {
  const f = actor(kind);
  f.entries.splice(0, f.entries.length);
  f.entries.push(delegateEntry(f.entries, "small-goal", { role: "user", content: "Continue the active goal", timestamp: 1 }));
  const budget = { tokens: 119_720, hardLimit: 139_616, requestHeadroom: 16_384, keepRecentTokens: 20_000 };
  const initial = (await f.controller.prepareNextTurnWithoutExtensions(turn)).context!;
  const first = f.controller.withContextBudgetReminder(initial, budget);
  const continued = (await f.controller.prepareNextTurnWithoutExtensions(turn)).context!;
  expect(continued.messages).toEqual(first.messages);
  expect(getCurrentSystemPrompt(continued.messages)).toContain("Start closing out");
  f.controller.withContextBudgetReminder(continued, { ...budget, tokens: 138_616 });
  const final = (await f.controller.prepareNextTurnWithoutExtensions(turn)).context!;
  expect(final.messages.filter(message => message.role === "system" && message.sections?.context_budget)).toHaveLength(2);
  expect(getCurrentSystemPrompt(final.messages)).toContain("the next request compacts this conversation");
  expect(f.entries.every(entry => entry.message.role !== "system")).toBe(true);
  expect(await f.controller.runCompaction("manual", false)).toBe(true);
  const after = (await f.controller.prepareNextTurnWithoutExtensions(turn)).context!;
  expect(getCurrentSystemPrompt(after.messages)).not.toContain("<context_budget>");
  expect(f.controller.contextReminderClaimed).toBe(false);
  expect(f.controller.contextFallbackReminderClaimed).toBe(false);
  expect(f.writes).toHaveLength(1);
});


describe.each(["manual", "background"] as const)("assistant %s reconciliation user path", (path) => {
  const input = "I studied literature. Short answers work best for me.";
  const candidates = [
    { scope: "global", kind: "fact", profileSection: "work_learning", title: "Education", content: "Studied literature", evidence: "I studied literature." },
    { scope: "global", kind: "preference", profileSection: "stable_preferences", title: "Reply style", content: "Use short answers", evidence: "Short answers work best for me." },
  ];
  async function compact(f: ReturnType<typeof actor>) {
    if (path === "manual") {
      if (!f.runtime) throw new Error("Expected main runtime");
      await f.runtime.compactManually();
    } else {
      f.controller.maybeStartBackgroundCompaction();
      const job = f.controller.backgroundCompaction;
      expect(job).toBeDefined();
      await job?.promise;
      expect(await f.controller.installBackgroundCompactionIfReady(true)).toBe(true);
    }
    expect(f.writes).toHaveLength(1);
    expect(f.checkpoint()).toBeDefined();
  }

  it.each([
    { status: "saved", saved: 1, candidates: 1, duplicates: 0, rejected: 0 },
    { status: "unchanged", saved: 0, candidates: 0, duplicates: 2, rejected: 0 },
    { status: "rejected", saved: 0, candidates: 0, duplicates: 0, rejected: 2 },
  ])("submits natural user facts and records $status without leaking the envelope", async ({ status, ...counts }) => {
    const reconcile = vi.fn(async () => ({ ok: true, ...counts }));
    const f = actor("main", { assistant: true, input, reconcile,
      summary: async () => response("User background and reply style."),
      profile: async () => response(profileDraft(candidates)) });
    await compact(f);
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "fixture-session",
      checkpointId: f.writes[0].id, throughMessageId: f.writes[0].throughMessageId,
      candidates: candidates.map((item) => expect.objectContaining(item)),
      profileDiagnostics: { status: "completed", chunks: 1, failedChunks: 0 },
    }));
    expect(f.writes[0].summary).toBe("User background and reply style.");
    expect(f.writes[0].details).toMatchObject({ assistantMemoryReconciliation: { status, counts } });
    const request = String(vi.mocked(globalThis.fetch).mock.calls[0]?.[1]?.body);
    expect(request).toContain(input);
    expect(vi.mocked(globalThis.fetch).mock.calls).toHaveLength(2);
    const requests = vi.mocked(globalThis.fetch).mock.calls.map(([, options]) => JSON.parse(String(options?.body)));
    const profile = requests.find((body) => JSON.stringify(body).includes("work_learning"));
    const continuation = requests.find((body) => !JSON.stringify(body).includes("work_learning"));
    expect(profile).toBeDefined();
    expect(profile.tools).toBeUndefined();
    expect(JSON.stringify(profile)).toContain(input);
    expect(continuation).toBeDefined();
    expect(JSON.stringify(continuation)).not.toContain("durable_memory");
    expect(JSON.stringify(profile)).toContain("originalConversation");
  });

  it("still installs compaction when reconciliation fails, retaining only a safe error code", async () => {
    const f = actor("main", { assistant: true, input,
      reconcile: async () => { throw new Error("Private text must never be copied into diagnostics"); },
      summary: async () => response("Continue normally."),
      profile: async () => response(profileDraft(candidates)) });
    await compact(f);
    expect(f.writes[0].summary).toBe("Continue normally.");
    expect(f.writes[0].details).toMatchObject({ assistantMemoryReconciliation: { status: "failed", error: "rpc_failed" } });
    expect(JSON.stringify(f.writes[0].details)).not.toContain("Private text");
  });

  it.each(["throw", "malformed"])("installs an unchanged continuation after profile %s with safe diagnostics", async (failure) => {
    vi.useFakeTimers();
    const reconcile = vi.fn();
    const f = actor("main", { assistant: true, input, reconcile,
      summary: async () => response("CONTINUATION ONLY"),
      profile: async () => {
        if (failure === "throw") throw new Error("PRIVATE provider detail");
        return response("PRIVATE malformed profile");
      } });
    const pending = compact(f);
    await vi.runAllTimersAsync();
    await pending;
    vi.useRealTimers();
    expect(reconcile).not.toHaveBeenCalled();
    expect(f.writes[0].summary).toBe("CONTINUATION ONLY");
    expect(f.writes[0].details).toMatchObject({ assistantProfileExtraction: {
      status: "failed", failedChunks: 1, candidateCount: 0,
      error: failure === "throw" ? "provider_failed" : "invalid_response",
    } });
    expect(JSON.stringify(f.writes[0].details)).not.toContain("PRIVATE");
  });

  it("starts two independent owned requests before either finishes, then cancels without writes", async () => {
    const summaryEntered = deferred<void>(), profileEntered = deferred<void>();
    const summary = deferred<Response>(), profile = deferred<Response>();
    const reconcile = vi.fn();
    const f = actor("main", { assistant: true, input, reconcile,
      summary: () => { summaryEntered.resolve(); return summary.promise; },
      profile: () => { profileEntered.resolve(); return profile.promise; } });
    const pending = path === "manual" ? f.controller.runCompaction("manual", false) : (() => {
      f.controller.maybeStartBackgroundCompaction();
      return f.controller.backgroundCompaction!.promise;
    })();
    await Promise.all([summaryEntered.promise, profileEntered.promise]);
    const calls = vi.mocked(globalThis.fetch).mock.calls;
    expect(calls).toHaveLength(2);
    const profileRequest = calls.find(([, init]) => String(init?.body).includes("five-chapter"));
    expect(String(profileRequest?.[1]?.body)).toContain(input);
    expect(String(profileRequest?.[1]?.body)).not.toContain("CONTINUATION OUTPUT");
    await f.stop();
    expect(calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
    summary.resolve(response("CONTINUATION OUTPUT"));
    profile.resolve(response(profileDraft(candidates)));
    await pending;
    await Promise.resolve(); await Promise.resolve();
    expect(f.writes).toHaveLength(0);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("submits a successful empty extraction so Host can version the complete document", async () => {
    const reconcile = vi.fn(async () => ({ ok: true, saved: 0, candidates: 0, duplicates: 0, rejected: 0 }));
    const f = actor("main", { assistant: true, input, reconcile,
      summary: async () => response("No new information."), profile: async () => response(profileDraft()) });
    await compact(f);
    expect(reconcile).toHaveBeenCalledWith({ sessionId: "fixture-session",
      checkpointId: f.writes[0].id, throughMessageId: f.writes[0].throughMessageId,
      candidates: [], profileDiagnostics: { status: "completed", chunks: 1, failedChunks: 0 },
    });
    expect(f.writes[0].details).toMatchObject({ assistantMemoryReconciliation: { status: "unchanged",
      counts: { saved: 0, candidates: 0, duplicates: 0, rejected: 0 } } });
  });
});

it("manual /compact submits current focus and recent discussion alongside preferences without filling background", async () => {
  const quotes = ["I am focusing on AsterDesk.", "Companion Orb is another focus.",
    "I am looking for AI jobs in Hangzhou.", "How does iOS App Store review handle this API?", "Keep replies short."];
  const candidates = quotes.map((evidence, i) => ({
    scope: i === 4 ? "global" : "session", kind: i === 4 ? "preference" : "fact",
    profileSection: i === 4 ? "stable_preferences" : i === 3 ? "recent_activity" : "current_focus",
    title: ["AsterDesk", "Companion Orb", "Hangzhou AI job search", "Recently discussed iOS App Store review", "Reply style"][i],
    content: i === 3 ? "Recently discussed iOS App Store review" : evidence, evidence,
  }));
  const reconcile = vi.fn(async () => ({ ok: true, saved: 5, candidates: 0, duplicates: 0, rejected: 0 }));
  const f = actor("main", { assistant: true, input: quotes.join("\n"), reconcile,
    summary: async () => response("Current focus and discussion."),
    profile: async () => response(profileDraft(candidates)) });
  if (!f.runtime) throw Error("Expected main runtime");
  await f.runtime.compactManually();
  expect(f.writes).toHaveLength(1);
  expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({
    checkpointId: f.writes[0].id, candidates: expect.arrayContaining(candidates.map((item) => expect.objectContaining(item))),
  }));
  expect(f.writes[0].summary).not.toContain("durable_memory");
  const request = String(vi.mocked(globalThis.fetch).mock.calls.find(([, options]) => String(options?.body).includes("five-chapter"))?.[1]?.body);
  // Assert the versioned input contract, not retired prompt wording or model-side quotas.
  for (const field of ["originalConversation", "hostMemory"]) {
    expect(request).toContain(field);
  }
});

it.each([
  [312_000, 249_600, 280_800],
  [128_000, 102_400, 111_616],
  [32_000, 15_200, 16_000],
])("starts early enough for the %i token window", (contextWindow, start, hardLimit) => {
  const budget = contextBudget({ contextWindow }, []);
  expect(backgroundCompactionLimit(budget)).toBe(start);
  expect(budget.hardLimit).toBe(hardLimit);
});

function writeCallResponse(input: number) {
  const tool = { index: 0, id: "write", type: "function", function: { name: "Write",
    arguments: JSON.stringify({ path: "/fixture/new.ts", content: "fixture" }) } };
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [tool] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: input, completion_tokens: 93, total_tokens: input + 93 } },
  ];
  return new Response(
    chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

function responsesReply(round: number, input = round === 1 ? 122_913 : 162_000) {
  const item = round === 2 ? { type: "function_call", id: "fc-search", call_id: "call-search", name: "ToolSearch",
    arguments: JSON.stringify({ query: "Write" }), status: "completed" } : round === 1 ? { type: "function_call", id: "fc-write", call_id: "call-write", name: "Write",
    arguments: JSON.stringify({ path: "/fixture/new.ts", content: "fixture" }), status: "completed" }
    : { type: "message", id: "msg-done", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "Rules reviewed.", annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "resp-test", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp-test", status: "completed", output: [item],
      usage: { input_tokens: input, output_tokens: 93, total_tokens: input + 93, input_tokens_details: { cached_tokens: 100 } } } },
  ];
  return new Response(events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}

it("keeps the full wire prefix above the working window while the 1M model is summarizing", async () => {
  const summary = deferred<Response>();
  vi.stubEnv("ASTERDESK_REQUEST_DIAGNOSTICS", "1");
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(chunk => { lines.push(String(chunk)); return true; });
  const prior = "UNIQUE_EARLIER_CHECKPOINT";
  const f = actor("main", { modelId: "gpt-6.1-sol", apiStyle: "responses", window: 156_000, maxTokens: 128_000,
    projectRules: "r".repeat(32_209), compaction: { id: "checkpoint", summary: prior, tokensBefore: 130_000,
      throughMessageId: "input", createdAt: "2026-10-01T00:00:00Z" } });
  if (!f.runtime) throw new Error("Expected main runtime");
  const budget = contextBudget(f.model, []);
  expect(backgroundCompactionLimit(budget)).toBe(124_800);
  expect(f.model.contextWindow).toBe(1_000_000);
  expect(f.runtime.getStatus().contextWindow).toBe(156_000);
  expect(estimateRestoredContext([], undefined, f.provider).contextWindow).toBe(156_000);
  expect(budget.hardLimit).toBe(872_000);
  expect(budget.keepRecentTokens).toBe(13_961);
  expect(summaryBudget(budget).requestHeadroom).toBe(16_384);
  const transport = vi.mocked(globalThis.fetch);
  let summaryBody = "";
  let normalHeaders: Headers | undefined;
  let summaryHeaders: Headers | undefined;
  const requests: { input: unknown[]; tools: unknown[] }[] = [];
  transport.mockImplementation(async (_url, init) => {
    const body = String(init?.body);
    if (body.includes("Summarize the conversation messages above")) {
      summaryHeaders = new Headers(init?.headers);
      summaryBody = body;
      return summary.promise;
    }
    normalHeaders ??= new Headers(init?.headers);
    requests.push(JSON.parse(body));
    return responsesReply(requests.length);
  });
  try {
    await f.runtime.prompt("Write the fixture after reviewing its rules.");
    expect(f.controller.backgroundCompaction).toBeDefined();
    expect(f.controller.backgroundCompaction?.result).toBeUndefined();
    expect(f.writes).toHaveLength(0);
    expect(requests).toHaveLength(3);
    const { input: prefix, ...ordinary } = requests[0];
    const { input: branchInput, ...summaryOptions } = JSON.parse(summaryBody);
    expect(ordinary).toMatchObject({ max_output_tokens: 128_000, parallel_tool_calls: true });
    expect(summaryOptions).toEqual(ordinary);
    expect(summaryHeaders).toBeDefined();
    expect([...(summaryHeaders ?? [])]).toEqual([...(normalHeaders ?? [])]);
    expect(branchInput.slice(0, prefix.length)).toEqual(prefix);
    expect(summaryBody.split(prior)).toHaveLength(2);
    for (const [index, next] of requests.slice(1).entries()) {
      const before = requests[index];
      expect(next.input.slice(0, before.input.length)).toEqual(before.input);
      expect(next.tools).toEqual(before.tools);
    }
    expect(JSON.stringify(requests[2].input)).toContain("asterdesk-instruction-review:");
    expect(f.events?.some(event => event.type === "error")).toBe(false);
    expect(f.events?.some(event => event.type === "status" && event.status.activity?.phase === "compacting")).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    summary.resolve(responsesReply(3));
    await f.controller.backgroundCompaction?.promise;
  }
  const records = lines.filter(line => line.startsWith("[agent-runtime] request-prefix "))
    .map(line => JSON.parse(line.slice(line.indexOf("{"))));
  const branch = records.find(record => record.kind === "compaction-prefix");
  expect(branch).toMatchObject({ inspected: true, complete: true, sharedMessages: requests[0].input.length,
    previousMessages: requests[0].input.length, previousRequest: 1, previousSummaryInPrefix: true, toolsChanged: false, affinityChanged: false });
  expect(records).toContainEqual(expect.objectContaining({ kind: "usage", request: branch.request, cacheRead: 100 }));
  expect(lines.join("")).not.toContain("Write the fixture");
  expect(lines.join("")).not.toContain(prior);
  expect(branch.changed).toEqual([]);
  expect(records.filter(record => record.kind === "request").at(-1).comparison.previousRequest)
    .toBe(records.filter(record => record.kind === "request")[1].request);
});

it("keeps the newest tool batch live when the prior Responses input already covers the checkpoint", async () => {
  const summary = deferred<Response>();
  const f = actor("main", { modelId: "gpt-6.1-sol", apiStyle: "responses", window: 156_000, maxTokens: 128_000,
    projectRules: "r".repeat(32_209) });
  if (!f.runtime) throw new Error("Expected main runtime");
  const requests: unknown[][] = [];
  let branch: unknown[] = [];
  vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
    const body = String(init?.body);
    if (body.includes("Summarize the conversation messages above")) {
      branch = JSON.parse(body).input;
      return summary.promise;
    }
    requests.push(JSON.parse(body).input);
    if (requests.length === 1) return responsesReply(2, 105_000);
    if (requests.length === 2) return responsesReply(1, 121_356);
    return responsesReply(3, 131_000);
  });
  try {
    await f.runtime.prompt("Find the tool, then review the project rules before writing.");
    expect(requests).toHaveLength(3);
    expect(branch.slice(0, -1)).toEqual(requests[1]);
    expect(JSON.stringify(branch)).not.toContain("asterdesk-instruction-review:");
    expect(JSON.stringify(requests[2])).toContain("asterdesk-instruction-review:");
  } finally {
    summary.resolve(responsesReply(3));
    await f.controller.backgroundCompaction?.promise;
  }
  expect(await f.controller.installBackgroundCompactionIfReady(false)).toBe(true);
  const next = await f.controller.prepareNextTurnWithoutExtensions(turn);
  expect(JSON.stringify(next.context?.messages)).toContain("asterdesk-instruction-review:");
  expect(next.context?.messages.filter(m => m.role === "toolResult" && m.toolName === "Write")).toHaveLength(1);
});

it("holds a pending summary at the 1M provider boundary and releases the wait on cancellation", async () => {
  const summary = deferred<Response>();
  const f = actor("main", { modelId: "gpt-6.1-sol", window: 156_000, maxTokens: 128_000, summary: () => summary.promise });
  if (!f.runtime) throw new Error("Expected main runtime");
  const append = (tokens: number) => f.entries.push(delegateEntry(f.entries, String(tokens), {
    role: "assistant", content: [{ type: "text", text: "fixture" }], api: f.model.api,
    provider: f.model.provider, model: f.model.id, stopReason: "stop", timestamp: tokens,
    usage: { ...usage, input: tokens, totalTokens: tokens },
  }));
  append(130_000);
  f.controller.maybeStartBackgroundCompaction();
  const job = f.controller.backgroundCompaction;
  expect(job).toBeDefined();
  append(872_000);
  const stop = new AbortController();
  const pending = f.controller.prepareNextTurnWithoutExtensions(turn, stop.signal);
  const activity = f.runtime.getStatus().activity;
  stop.abort();
  await expect(pending).rejects.toThrow();
  summary.resolve(response());
  await job?.promise;
  expect(activity?.phase).toBe("compacting");
  expect(f.runtime.getStatus().activity).toBeUndefined();
  expect(f.writes).toHaveLength(0);
});

it("shows a blocking wait when new project instructions push a tool continuation over the request limit", async () => {
  const f = actor("main", { window: 156_000, projectRules: "r".repeat(32_209) });
  if (!f.runtime) throw new Error("Expected main runtime");
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(writeCallResponse(122_913));
  await f.runtime.prompt("Write the fixture after reviewing its rules.");
  const start = f.events?.find(event => event.type === "compaction_start");
  expect(start).toMatchObject({ background: true, diagnostics: { contextUnits: 131_184, hardLimitUnits: 139_616 } });
  const phases = f.events?.flatMap(event => event.type === "status" ? [event.status.activity?.phase] : []) ?? [];
  expect(phases).toContain("compacting");
  expect(phases.slice(phases.indexOf("compacting") + 1)).toContain("waiting-model");
  expect(f.writes).toHaveLength(1);
  expect(f.runtime.getStatus().activity).toBeUndefined();
});

it("continues a 156k window after a large tool result while the background summary is pending", async () => {
  const summary = deferred<Response>();
  const f = actor("main", { window: 156_000, summary: () => summary.promise });
  f.entries.push(delegateEntry(f.entries, "call", { role: "assistant", content: [
    { type: "toolCall", id: "shell", name: "Bash", arguments: {} },
  ], api: f.model.api, provider: f.model.provider, model: f.model.id, stopReason: "toolUse",
    usage: { ...usage, input: 41_209, cacheRead: 81_704, output: 93, totalTokens: 123_006 }, timestamp: 3 }));
  f.entries.push(delegateEntry(f.entries, "result", { role: "toolResult", toolName: "Bash", toolCallId: "shell",
    content: [{ type: "text", text: "x".repeat(32_709) }], isError: true, timestamp: 4 }));
  f.controller.maybeStartBackgroundCompaction("active_turn");
  const job = f.controller.backgroundCompaction;
  try {
    expect(job).toBeDefined();
    const next = await f.controller.prepareNextTurnWithoutExtensions({ message: { stopReason: "toolUse" } });
    expect(next.context?.messages).toContainEqual(expect.objectContaining({ toolCallId: "shell" }));
    expect(f.runtime?.getStatus().activity?.phase).not.toBe("compacting");
    expect(job?.result).toBeUndefined();
  } finally {
    summary.resolve(response());
    await job?.promise;
  }
});

describe.each(["main", "child"] as const)("%s shared compaction lifecycle", (kind) => {
  it("waits for the pending checkpoint at the hard boundary and preserves the live reasoning/tool tail", async () => {
    const entered = deferred<void>(), summary = deferred<Response>();
    const f = actor(kind, { summary: () => { entered.resolve(); return summary.promise; } });
    f.controller.maybeStartBackgroundCompaction("active_turn");
    await entered.promise;
    const tailThinking = "Unsummarized live reasoning. ".repeat(40);
    const tailOutput = "Unsummarized live tool evidence. ".repeat(300);
    f.entries.push(delegateEntry(f.entries, "live-call", { role: "assistant", content: [
      { type: "thinking", thinking: tailThinking },
      { type: "toolCall", id: "live-read", name: "Read", arguments: { path: "fixture.txt" } },
    ], api: f.model.api, provider: f.model.provider, model: f.model.id, stopReason: "toolUse", usage, timestamp: 3 }));
    f.entries.push(delegateEntry(f.entries, "live-result", { role: "toolResult", toolName: "Read", toolCallId: "live-read",
      content: [{ type: "text", text: tailOutput }], isError: false, timestamp: 4 }));
    const before = structuredClone(f.entries);
    const install = vi.spyOn(f.controller, "installBackgroundCompactionIfReady");
    let settled = false;
    const pending = f.controller.prepareNextTurnWithoutExtensions(turn).then(result => { settled = true; return result; });
    const waiting = f.runtime?.getStatus().activity;
    try {
      expect(install).toHaveBeenCalledWith(true, undefined);
      expect(settled).toBe(false);
      expect(f.entries).toEqual(before);
    } finally { summary.resolve(response()); }
    const result = await pending;
    expect(f.writes).toHaveLength(1);
    if (f.runtime) {
      expect(waiting?.phase).toBe("compacting");
      expect(f.runtime.getStatus().activity).toBeUndefined();
    }
    expect(f.checkpoint()?.throughMessageId).toBe("evidence");
    expect(JSON.stringify(result.context?.messages)).toContain(tailThinking);
    expect(result.context?.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "live-read",
      content: [{ type: "text", text: tailOutput }] }));
    const continued = await f.controller.prepareNextTurnWithoutExtensions(turn);
    expect(continued.context?.messages.slice(0, result.context?.messages.length)).toEqual(result.context?.messages);
    expect(continued.context?.messages.filter(message => message.role !== "system"))
      .toEqual(result.context?.messages.filter(message => message.role !== "system"));
    expect(f.entries).toEqual(before);
  });

  it("retries the frozen range after growth and keeps newer messages outside the checkpoint", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    let attempt = 0;
    const f = actor(kind, { summary: async () => ++attempt === 1 ? response("partial", "length") : response() });
    f.controller.maybeStartBackgroundCompaction("active_turn");
    const first = f.controller.backgroundCompaction!;
    await first.promise;
    expect(first.result).toMatchObject({ ok: false, outputLimited: true });
    expect(await f.controller.installBackgroundCompactionIfReady(false)).toBe(false);
    expect(f.writes).toHaveLength(0);
    clock.mockReturnValue(1_800_000_006_000);
    f.controller.maybeStartBackgroundCompaction();
    expect(f.controller.backgroundCompaction).toBeUndefined();
    f.entries.push(delegateEntry(f.entries, "later", { role: "user", content: "newer follow-up", timestamp: 3 }));
    f.controller.maybeStartBackgroundCompaction("completed_turn");
    const retry = f.controller.backgroundCompaction!;
    await retry.promise;
    expect(retry.retentionMode).toBe("active_turn");
    expect(retry.snapshot.entries).toEqual(first.snapshot.entries);
    const body = String(vi.mocked(globalThis.fetch).mock.calls.at(-1)?.[1]?.body);
    expect(body).toContain("last summary hit the output limit");
    expect(body).not.toContain("newer follow-up");
    expect(await f.controller.installBackgroundCompactionIfReady(true)).toBe(true);
    expect(f.checkpoint()?.throughMessageId).toBe("evidence");
    const next = await f.controller.prepareNextTurnWithoutExtensions(turn);
    expect(JSON.stringify(next.context?.messages)).toContain("newer follow-up");
  });

  it("discards a failed snapshot when the owner changes during backoff", async () => {
    const f = actor(kind, { summary: async () => response("partial", "length") });
    f.controller.maybeStartBackgroundCompaction();
    await f.controller.backgroundCompaction!.promise;
    expect(await f.controller.installBackgroundCompactionIfReady(false)).toBe(false);
    f.controller.invalidate();
    f.entries.push(delegateEntry(f.entries, "fresh", { role: "user", content: "new context", timestamp: 4 }));
    f.controller.maybeStartBackgroundCompaction();
    const replacement = f.controller.backgroundCompaction!;
    await replacement.promise;
    expect(replacement.snapshot.throughMessageId).toBe("fresh");
    expect(replacement.snapshot.lengthRetry).toBeUndefined();
  });

  it("requires fresh growth after each failure and retires exhausted snapshots", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const f = actor(kind, { summary: async () => response("partial", "length") });
    for (let i = 0; i < 4; ++i) {
      f.controller.maybeStartBackgroundCompaction();
      const job = f.controller.backgroundCompaction!;
      await job.promise;
      expect(job.snapshot.throughMessageId).toBe("evidence");
      if (i >= 2) expect(job.snapshot.lengthRetry).toBe("chunks");
      f.controller.maybeStartBackgroundCompaction();
      clock.mockReturnValue(Date.now() + 30_000);
      f.controller.maybeStartBackgroundCompaction();
      expect(f.controller.backgroundCompaction).toBeUndefined();
      f.entries.push(delegateEntry(f.entries, "after-" + i, { role: "user", content: "more", timestamp: 4 + i }));
    }
    f.controller.maybeStartBackgroundCompaction();
    expect(f.controller.backgroundCompaction).toBeUndefined();
    expect(f.writes).toHaveLength(0);
    f.controller.invalidate();
    f.controller.maybeStartBackgroundCompaction();
    const fresh = f.controller.backgroundCompaction!;
    await fresh.promise;
    expect(fresh.snapshot.throughMessageId).toBe("after-3");
  });

  it("releases a hard-boundary Stop even when summary transport ignores abort and rejects late", async () => {
    const entered = deferred<void>(), summary = deferred<Response>();
    const f = actor(kind, { summary: () => { entered.resolve(); return summary.promise; } });
    f.controller.maybeStartBackgroundCompaction();
    await entered.promise;
    f.entries.push(delegateEntry(f.entries, "large-new-goal", { role: "user", content: "g".repeat(16_000), timestamp: 3 }));
    const signal = new AbortController();
    const done = f.controller.prepareNextTurnWithoutExtensions(turn, signal.signal);
    const rejected = expect(done).rejects.toThrow();
    signal.abort();
    await f.stop(); await rejected;
    expect(f.checkpoint()).toBeUndefined();
    summary.reject(new Error("late transport rejection"));
    await Promise.resolve(); await Promise.resolve();
    expect(f.writes).toHaveLength(0);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["model", "config", "generation"] as const)("fences a pending or ready draft after %s changes", async (change) => {
    for (const ready of [false, true]) {
      const entered = deferred<void>(), summary = deferred<Response>();
      const f = actor(kind, { summary: () => { entered.resolve(); return summary.promise; } });
      f.controller.maybeStartBackgroundCompaction();
      await entered.promise;
      const job = f.controller.backgroundCompaction!;
      if (ready) { summary.resolve(response()); await job.promise; }
      if (change === "model") f.model.contextWindow = 24_000;
      else if (change === "config") f.changeConfig();
      else job.generation = -1;
      const install = f.controller.installBackgroundCompactionIfReady(true);
      if (!ready) summary.resolve(response());
      expect(await install).toBe(false);
      await job.promise;
      expect(f.writes).toHaveLength(0);
      expect(f.checkpoint()).toBeUndefined();
      await f.stop();
      vi.restoreAllMocks();
    }
  });

  it("fences caller cancellation that lands during persistence without a separate actor Stop", async () => {
    const entered = deferred<void>(), release = deferred<void>();
    const f = actor(kind, { persist: async () => { entered.resolve(); await release.promise; } });
    f.controller.maybeStartBackgroundCompaction();
    await f.controller.backgroundCompaction!.promise;
    const signal = new AbortController();
    const done = f.controller.prepareNextTurnWithoutExtensions(turn, signal.signal);
    const rejected = expect(done).rejects.toThrow();
    await entered.promise;
    signal.abort(); release.resolve();
    await rejected;
    expect(f.checkpoint()).toBeUndefined();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("releases foreground Stop when the summary ignores abort", async () => {
    const entered = deferred<void>(), summary = deferred<Response>();
    const f = actor(kind, { summary: () => { entered.resolve(); return summary.promise; } });
    const done = f.controller.runCompaction("manual", false);
    await entered.promise;
    await f.stop();
    expect(await done).toBe(false);
    summary.resolve(response());
    await Promise.resolve(); await Promise.resolve();
    expect(f.checkpoint()).toBeUndefined();
    expect(f.writes).toHaveLength(0);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["stop", "model", "config"] as const)("does not activate or recover after %s during checkpoint persistence", async (change) => {
    const entered = deferred<void>(), release = deferred<void>();
    const f = actor(kind, { persist: async () => { entered.resolve(); await release.promise; } });
    f.controller.maybeStartBackgroundCompaction();
    await f.controller.backgroundCompaction!.promise;
    const install = f.controller.installBackgroundCompactionIfReady(true);
    await entered.promise;
    let stopped: Promise<void> | undefined;
    if (change === "stop") stopped = f.stop();
    else if (change === "model") f.model.contextWindow = 8_000;
    else f.changeConfig();
    release.resolve();
    expect(await install).toBe(false);
    await stopped;
    expect(f.checkpoint()).toBeUndefined();
    expect(f.writes).toHaveLength(1);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});

it.each([false, true])("keeps the same background draft across equivalent settings (ready=%s)", async (ready) => {
  const entered = deferred<void>(), summary = deferred<Response>();
  const f = actor("main", { summary: () => { entered.resolve(); return summary.promise; } });
  if (!f.runtime) throw new Error("Expected main runtime fixture");
  f.controller.maybeStartBackgroundCompaction();
  await entered.promise;
  const job = f.controller.backgroundCompaction!;
  if (ready) { summary.resolve(response()); await job.promise; }
  f.runtime.setCompactionSettings({ enabled: true, reserveTokens: 0, keepRecentTokens: 0 });
  f.runtime.setCompactionSettings();
  summary.resolve(response());
  await job.promise;
  expect(await f.controller.installBackgroundCompactionIfReady(false)).toBe(true);
  expect(f.writes).toHaveLength(1);
  expect(f.checkpoint()?.id).toBe(f.writes[0]?.id);
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});

describe("main extension-delayed compaction ownership", () => {
  const cases = (["manual", "background"] as const).flatMap((mode) =>
    (["stop", "config", "model"] as const).map((change) => ({ mode, change })),
  );
  it.each(cases)("fences delayed $mode admission after $change", async ({ mode, change }) => {
    const entered = deferred<void>(), release = deferred<void>(), providerStarted = deferred<void>(), providerRelease = deferred<Response>();
    const f = actor("main", { summary: () => { providerStarted.resolve(); return providerRelease.promise; } });
    if (!f.runtime) throw new Error("Expected main runtime fixture");
    const extensionHost = f.runtime as unknown as { extensionRunner: TrustedExtensionRunner;
      createExtensionBridge: () => ConstructorParameters<typeof TrustedExtensionRunner>[0]["bridge"] };
    const runner = new TrustedExtensionRunner({ specs: [], bridge: extensionHost.createExtensionBridge() });
    vi.spyOn(runner, "hasHandlers").mockImplementation((event) => event === "session_before_compact");
    vi.spyOn(runner, "emit").mockImplementation(async (event) => {
      if (event === "session_before_compact") { entered.resolve(); await release.promise; }
      return undefined;
    });
    extensionHost.extensionRunner = runner;
    if (mode === "background") f.controller.maybeStartBackgroundCompaction();
    const done = mode === "manual"
      ? f.runtime.compactManually().then(() => "completed" as const, () => "rejected" as const)
      : f.controller.backgroundCompaction!.promise.then(() => "settled" as const);
    try {
      await entered.promise;
      if (change === "stop") await f.runtime.abort();
      else if (change === "config") f.changeConfig();
      else f.model.contextWindow = 24_000;
      release.resolve();
      const outcome = await Promise.race([done, providerStarted.promise.then(() => "provider-started" as const)]);
      expect(outcome).toBe(mode === "manual" ? "rejected" : "settled");
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(f.checkpoint()).toBeUndefined();
      expect(f.writes).toHaveLength(0);
      await f.runtime.waitForSettlement();
      expect(f.runtime.getStatus().isRunning).toBe(false);
    } finally {
      release.resolve(); providerRelease.resolve(response());
      await f.runtime.abort(); await done;
    }
  });
});

describe("delegate persistence contract", () => {
  const entries = [delegateEntry([], "boundary", { role: "user", content: "goal", timestamp: 1 })];
  const envelope = () => ({ version: 1, delegateSessionId: "root", checkpoint: { id: "checkpoint", summary: "", throughMessageId: "boundary",
    tokensBefore: 0, createdAt: "2026-10-01T00:00:00Z", details: { generation: 1 } } });
  it("restores an empty summary with a safe integer count", () => {
    expect(parseDelegateContext(envelope(), "root", entries)?.checkpoint.summary).toBe("");
  });
  it.each([0.5, -1, Number.MAX_SAFE_INTEGER + 1])("rejects invalid tokensBefore %s", (tokens) => {
    const value = envelope(); value.checkpoint.tokensBefore = tokens;
    expect(parseDelegateContext(value, "root", entries)).toBeUndefined();
  });
  it.each(["2026-02-30T00:00:00Z", "2026-10-01T24:00:00Z", "2026-10-01"])("rejects a host-invalid checkpoint date %s", (date) => {
    const value = envelope(); value.checkpoint.createdAt = date;
    expect(validDelegateContext(value, "root")).toBe(false);
  });
  it("selects checkpoint generations from details instead of treating every record as generation one", () => {
    const older = { ...envelope(), version: 1 as const };
    older.checkpoint.details.generation = 8;
    const newer = { ...envelope(), version: 1 as const };
    newer.checkpoint.details.generation = 9;
    newer.checkpoint.createdAt = "2026-09-30T00:00:00Z";
    expect(newerDelegateContext(older, newer)).toBe(newer);
  });

  it("rejects oversized opaque child metadata before acknowledging persistence or activating", async () => {
    const f = actor("child");
    f.controller.maybeStartBackgroundCompaction();
    const job = f.controller.backgroundCompaction!;
    await job.promise;
    if (!job.result?.ok) throw new Error("fixture summary failed");
    job.result.checkpoint.details = { generation: 1, opaque: "x".repeat(MAX_DELEGATE_CONTEXT_BYTES) };
    expect(await f.controller.installBackgroundCompactionIfReady(true)).toBe(false);
    expect(f.writes).toHaveLength(0);
    expect(f.checkpoint()).toBeUndefined();
  });

  it("rejects an oversized UTF-8 envelope", () => {
    const value = envelope(); value.checkpoint.summary = "é".repeat(MAX_DELEGATE_CONTEXT_BYTES / 2);
    expect(validDelegateContext(value, "root")).toBe(false);
  });
});
