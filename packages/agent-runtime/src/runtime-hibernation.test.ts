import { describe, expect, it, vi } from "vitest";
import { DesktopAgentRuntime } from "./runtime.js";

function runtime() {
  return new DesktopAgentRuntime({
    sessionId: "fixture", mode: "agent", thinkingLevel: "off",
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "https://invalid.example", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: vi.fn(), onNotification: () => () => {} }, onEvent: vi.fn(),
  });
}

describe("runtime hibernation eligibility", () => {
  it("reports bounded metadata without rebuilding context or exposing payloads", async () => {
    const instance = runtime();
    vi.spyOn(instance, "getStatus").mockImplementation(() => { throw new Error("expensive status must not run"); });
    try {
      expect(instance.getMemoryDiagnostics()).toMatchObject({
        sessionId: "fixture", retainedDelegations: 0, retainedCommand: false,
        activeRun: false, backgroundCompaction: "none", canHibernate: true,
      });
      Reflect.set(instance, "lastCompactionRequest", { context: { messages: [{ content: "secret payload" }] } });
      Reflect.set(instance, "hasRetainedCommand", true);
      const sample = instance.getMemoryDiagnostics();
      expect(sample).toMatchObject({ requestMessages: 1, retainedCommand: true, canHibernate: false });
      expect(JSON.stringify(sample)).not.toContain("secret payload");
      expect(Object.values(sample).every((value) => ["string", "number", "boolean"].includes(typeof value))).toBe(true);
    } finally { await instance.dispose(); }
  });

  it("releases a restored idle runtime, but not a disposed runtime", async () => {
    const instance = runtime();
    expect(instance.getStatus().isRunning).toBe(false);
    expect(instance.canHibernate()).toBe(true);
    await instance.dispose();
    expect(instance.canHibernate()).toBe(false);
  });

  // Exercise the real predicate with independently held lifecycle states; some
  // of these deliberately remain live after public isRunning becomes false.
  it.each([
    ["active run", "activeRun", Promise.resolve({ turnId: "turn" })],
    ["foreground compaction", "compactionInProgress", true],
    ["pending compaction", "pendingModelCompaction", true],
    ["background compaction", "backgroundCompaction", { state: "running" }],
    ["completed cached compaction", "backgroundCompaction", { state: "completed", result: { summary: "cached" } }],
    ["steering", "pendingSteering", new Map([[{}, "message"]])],
    ["steering continuation", "steeringContinuation", true],
    ["Ask waiter", "pendingAskTools", new Map([["ask", {}]])],
    ["active tool", "activeToolCalls", new Map([["tool", {}]])],
    ["running delegate", "delegations", new Map([["delegate", { status: "running" }]])],
    ["completed resumable delegate", "delegations", new Map([["delegate", { status: "completed" }]])],
    ["retained command result", "hasRetainedCommand", true],
    ["provider retry", "providerRetryWaitActive", true],
    ["pending goal continuation", "pendingGoalContinuation", true],
    ["pending assistant dispatch", "pendingAssistantDispatch", { sessionId: "B", messageId: "message" }],
    ["pending approval", "pendingPlanId", "plan"],
    ["trusted extension state", "extensionRunner", {}],
  ])("retains %s", async (_label, field, value) => {
    const instance = runtime();
    const target = field === "delegations" ? (instance as unknown as { scheduler: { records: unknown } }).scheduler : instance;
    const key = field === "delegations" ? "records" : (field as string);
    const original = Reflect.get(target, key);
    try {
      Reflect.set(target, key, value);
      expect(instance.canHibernate()).toBe(false);
      Reflect.set(target, key, original);
      expect(instance.canHibernate()).toBe(true);
    } finally {
      Reflect.set(target, key, original);
      await instance.dispose();
    }
  });
});
