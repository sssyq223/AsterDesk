import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Entry } from "./pi-runtime-types.js";
import { clearPreCompactionUsage, checkpointUsageEntries } from "./compaction-usage.js";
import { estimateDurableContextTokens } from "./request-context-reduction.js";

function assistant(tokens = 145_466): Extract<AgentMessage, { role: "assistant" }> {
  return { role: "assistant", content: [{ type: "text", text: "Retained task evidence." }],
    api: "openai-completions", provider: "local", model: "local", timestamp: 10,
    stopReason: "stop", usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0,
      totalTokens: tokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
function entry(id: string, timestamp: number, message: AgentMessage = assistant()): Entry {
  return { type: "message", id, seq: 0, parentId: null, timestamp, message } as Entry;
}
const checkpoint = { throughMessageId: "snapshot", createdAt: new Date(20).toISOString(),
  details: { usageInvalidThroughMessageId: "installed" } };

describe("compaction usage generations", () => {
  it("invalidates old usage in a copy without changing text, thinking, tools or billing history", () => {
    const message = assistant();
    const original = structuredClone(message);
    const clean = clearPreCompactionUsage(message);
    expect(clean).not.toBe(message);
    if (clean.role !== "assistant") throw new Error("assistant role changed");
    expect(clean.content).toBe(message.content);
    expect(message).toEqual(original);
    expect(estimateDurableContextTokens([message])).toBeGreaterThanOrEqual(145_466);
    expect(estimateDurableContextTokens([clean])).toBeLessThan(100);
  });
  it("uses the installation boundary, not merely the asynchronous snapshot boundary", () => {
    const entries = [entry("snapshot", 10), entry("installed", 30), entry("next-generation", 40, assistant(300))];
    const original = structuredClone(entries);
    const result = checkpointUsageEntries(entries, checkpoint);
    expect(estimateDurableContextTokens(result.slice(0, 2).map(e => (e as any).message))).toBeLessThan(100);
    expect(result[2]).toBe(entries[2]);
    expect(estimateDurableContextTokens([(result[2] as any).message])).toBeGreaterThanOrEqual(300);
    expect(entries).toEqual(original);
  });
  it("supports old checkpoints without discarding newer valid request usage", () => {
    const entries = [entry("snapshot", 10), entry("inflight", 20), entry("new", 30)];
    const result = checkpointUsageEntries(entries, { ...checkpoint, details: undefined });
    expect(result[0]).not.toBe(entries[0]);
    expect(result[1]).not.toBe(entries[1]);
    expect(result[2]).toBe(entries[2]);
  });
  it("falls back conservatively when an installation marker is missing from history", () => {
    const entries = [entry("snapshot", 10), entry("new", 30)];
    const result = checkpointUsageEntries(entries, checkpoint);
    expect(result[0]).not.toBe(entries[0]);
    expect(result[1]).toBe(entries[1]);
  });
  it("keeps tool calls and failed results intact and paired", () => {
    const call = { ...assistant(), content: [{ type: "toolCall" as const, id: "call", name: "Bash", arguments: { command: "test" } }] };
    const failure: AgentMessage = { role: "toolResult", toolCallId: "call", toolName: "Bash",
      content: [{ type: "text", text: "Command failed; fix required." }], isError: true, timestamp: 20 };
    const clean = clearPreCompactionUsage(call);
    if (clean.role !== "assistant") throw new Error("assistant role changed");
    expect(clean.content).toBe(call.content);
    expect(clearPreCompactionUsage(failure)).toBe(failure);
    const entries = [entry("snapshot", 10, call), entry("installed", 20, failure)];
    const result = checkpointUsageEntries(entries, checkpoint);
    expect(result[1]).toBe(entries[1]);
  });
  it("invalidates an old request arriving after installation without clearing the next request", () => {
    const entries = [entry("snapshot", 10), entry("installed", 30), entry("inflight", 50), entry("fresh", 60, assistant(25_000))];
    const saved = { ...checkpoint, details: { ...checkpoint.details, usageInvalidMessageIds: ["inflight"] } };
    const result = checkpointUsageEntries(entries, saved);
    expect((result[2] as any).message.usage.input).toBe(0);
    expect(result[3]).toBe(entries[3]);
    expect((entries[2] as any).message.usage.input).toBe(145_466);
  });
});
