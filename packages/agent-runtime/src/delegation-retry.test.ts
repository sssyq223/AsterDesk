import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskToolRequest, UiMessage } from "@asterdesk/shared";
import { DelegationChainRegistry } from "./delegation-chain.js";
import { rebuildChainsFromTranscript, type DelegationChain } from "./delegation-history.js";
import { DelegationRetryGate, diagnosticCode, nextFailureStreak } from "./delegation-retry.js";

const failure = { error: { code: "SUBAGENT_NO_REPORT" } };
const streak = { code: "SUBAGENT_NO_REPORT", count: 3 };
function chain(): DelegationChain {
  return { delegateSessionId: "first", agentName: "explorer", toolCallIds: ["call"],
    delegationIds: ["first", "latest"], latestDelegationId: "latest", latestStatus: "failed",
    failureStreak: streak, readFiles: [], readLineCount: 0, lastActivityAt: 1 };
}
afterEach(() => vi.useRealTimers());

describe("specific diagnostic failure streaks", () => {
  it.each(["SUBAGENT_NO_REPORT", "SUBAGENT_OUTPUT_TRUNCATED", "SUBAGENT_CONTEXT_OVERFLOW",
    "MUTATION_RETRY_BUDGET_EXHAUSTED", "PROVIDER_RATE_LIMITED", "PROVIDER_UNAUTHORIZED",
    "MODEL_NOT_CONFIGURED", "CONTEXT_COMPACTION_FAILED", "CONTEXT_TOO_LARGE",
    "SUBAGENT_RUNTIME_INTERRUPTED", "HOST_OVERLOADED", "HOST_UNAVAILABLE", "TIMEOUT",
    "SUBAGENT_TIMEOUT", "SUBAGENT_IDLE_TIMEOUT", "SUBAGENT_DURATION_TIMEOUT"])("accepts explicit diagnostic %s only", (code) => {
    expect(diagnosticCode({ reportKind: "diagnostic", error: { code } })).toBe(code);
    expect(diagnosticCode({ error: { code } })).toBe(code === "SUBAGENT_NO_REPORT" ? code : undefined);
    for (const reportKind of ["partial", "final", "unknown", null]) {
      expect(diagnosticCode({ reportKind, error: { code } })).toBeUndefined();
    }
  });
  it.each([undefined, null, {}, "SUBAGENT_NO_REPORT", { error: "SUBAGENT_NO_REPORT" },
    { reportKind: "diagnostic", error: { code: "PROVIDER_ERROR" } },
    { reportKind: "diagnostic", error: { code: "FUTURE_ERROR" } }])("ignores non-specific data %j", (result) => {
    expect(diagnosticCode(result)).toBeUndefined();
  });
  it("counts the same cause, resets on a new cause, and clears nonfailures", () => {
    expect(nextFailureStreak(streak, "timed_out", streak.code)?.count).toBe(4);
    expect(nextFailureStreak(streak, "failed", "PROVIDER_RATE_LIMITED")).toEqual({ code: "PROVIDER_RATE_LIMITED", count: 1 });
    for (const status of ["completed", "stopped", "aborted", "interrupted", "running", undefined]) {
      expect(nextFailureStreak(streak, status, streak.code)).toBeUndefined();
    }
    expect(nextFailureStreak(streak, "failed", "UNKNOWN")).toBeUndefined();
    expect(nextFailureStreak(streak, "failed")).toBeUndefined();
  });
  it("updates live registry state across resumes through any historic handle", () => {
    const registry = new DelegationChainRegistry();
    let resumedFrom: DelegationChain | undefined;
    for (let index = 1; index <= 3; index++) {
      registry.start({ delegateSessionId: "first", delegationId: "del-" + index,
        toolCallId: "call-" + index, agentName: "explorer", originalTask: "Check", objective: "Check", resumedFrom });
      registry.settle("first", "failed", diagnosticCode(failure));
      resumedFrom = registry.lookup("del-1");
      expect(resumedFrom?.failureStreak).toEqual({ ...streak, count: index });
    }
    expect(registry.lookup("del-3")).toBe(resumedFrom);
    registry.settle("first", "completed");
    expect(registry.lookup("del-1")?.failureStreak).toBeUndefined();
  });
  it("rebuilds ancestor resumes in transcript order rather than DFS or timestamp order", () => {
    const rows: UiMessage[] = [1, 2, 3, 4].map(index => ({
      id: "row-" + index, role: "tool", content: "", toolName: "Task", toolCallId: "call-" + index,
      createdAt: new Date(10_000 - index).toISOString(),
      toolArgs: { agent: "explorer", task: "Check", ...(index > 1 ? { resume: index === 4 ? "del-2" : "del-1" } : {}) },
      toolResult: { details: { delegationId: "del-" + index, status: index === 3 ? "completed" : "failed", ...failure } },
    }));
    const rebuilt = rebuildChainsFromTranscript([...rows, rows[3]]);
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt[0].delegationIds).toEqual(["del-1", "del-2", "del-3", "del-4"]);
    expect(rebuilt[0].failureStreak).toEqual({ ...streak, count: 1 });
    const registry = new DelegationChainRegistry(); registry.hydrate(rebuilt);
    expect(registry.lookup("del-1")).toBe(registry.lookup("del-4"));
  });
});

describe("one-shot delegation confirmation", () => {
  function setup() {
    const gate = new DelegationRetryGate();
    const controller = new AbortController();
    let answer!: (answers: Array<string[] | null>) => void;
    const ask = vi.fn((_request: AskToolRequest, signal: AbortSignal) => new Promise<Array<string[] | null>>(resolve => {
      answer = resolve;
      signal.addEventListener("abort", () => resolve([null]), { once: true });
    }));
    const input = { sessionId: "session", toolCallId: "retry", chain: chain(), signal: controller.signal, ask };
    return { gate, controller, ask, input, answer: (value: Array<string[] | null>) => answer(value) };
  }
  it("reserves before asking and never reuses an approval for the same settled run", async () => {
    const s = setup();
    const pending = s.gate.approve(s.input);
    expect(await s.gate.approve({ ...s.input, chain: { ...s.input.chain } })).toBe(false);
    expect(s.ask).toHaveBeenCalledTimes(1);
    s.answer([["Retry just this once"]]); expect(await pending).toBe(true);
    expect(await s.gate.approve(s.input)).toBe(false);
    s.gate.newUserTurn();
    const next = s.gate.approve(s.input); s.answer([["Retry just this once"]]); expect(await next).toBe(true);
  });
  it.each([[null], [[]], [["Do not retry"]], [["custom reply"]], [["Retry just this once", "other"]], []].map(answers => ({ answers })))("denies ambiguous or skipped answers $answers", async ({ answers }) => {
    const s = setup(); const pending = s.gate.approve(s.input);
    s.answer(answers); expect(await pending).toBe(false);
    expect(await s.gate.approve(s.input)).toBe(false);
  });
  it.each(["cancel", "mode", "new user"])("denies stale approval after %s", async action => {
    const s = setup(); const pending = s.gate.approve(s.input);
    if (action === "cancel") s.controller.abort();
    else if (action === "mode") s.gate.invalidate();
    else s.gate.newUserTurn();
    s.answer([["Retry just this once"]]); expect(await pending).toBe(false);
  });
  it("expires after five minutes, rejects a late answer, and clears its timer", async () => {
    vi.useFakeTimers(); const s = setup(); const pending = s.gate.approve(s.input);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    s.answer([["Retry just this once"]]); expect(await pending).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(await s.gate.approve(s.input)).toBe(false);
  });
});
