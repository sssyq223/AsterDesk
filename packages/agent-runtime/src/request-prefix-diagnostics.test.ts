import { afterEach, expect, it, vi } from "vitest";
import { RequestPrefixDiagnostics, requestPrefixDiagnosticsFromEnvironment } from "./request-prefix-diagnostics.js";

afterEach(() => vi.unstubAllEnvs());
const state = { mode: "agent" as const, activeTools: 0, generation: 0 };
const identity = ["private-provider", "openai-completions", "private-model", "https://private.invalid"];
const usage = { input: 5, output: 2, cacheRead: 100, cacheWrite: 0, totalTokens: 107,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function fixture() {
  const records: Record<string, unknown>[] = [];
  const details: Record<string, unknown>[] = [], lines: string[] = [];
  const diagnostic = new RequestPrefixDiagnostics(line => {
    lines.push(line);
    const record = JSON.parse(line.slice(line.indexOf("{")));
    (record.kind === "request-fields" || record.kind === "message-diff" ? details : records).push(record);
  });
  return { diagnostic, records, details, lines };
}
const system = { role: "system", content: "PRIVATE SYSTEM" };
const user = { role: "user", content: "PRIVATE USER" };
const body = (messages = [system, user], tools: unknown[] = []) => JSON.stringify({ messages, tools, secret: "PRIVATE KEY" });

it("compares final wire messages, distinguishes appends and edits, and correlates usage", () => {
  const { diagnostic, records } = fixture();
  diagnostic.request(body(), identity, state);
  const request = diagnostic.request(body([system, user, { role: "assistant", content: "answer" }]), identity, state);
  diagnostic.response(request, 200);
  diagnostic.usage(request, usage, "stop");
  expect(records[0]).toMatchObject({ comparison: null, messageCount: 2 });
  expect(records[1]).toMatchObject({ comparison: { previousRequest: 1, complete: true, systemChanged: false, toolsChanged: false,
    previousMessages: 2, sharedMessages: 2, firstChangedMessage: null } });
  expect(records[2]).toMatchObject({ kind: "response", request, status: 200 });
  expect(records[3]).toMatchObject({ kind: "usage", request, input: 5, cacheRead: 100, outcome: "stop" });
  diagnostic.request(body([{ ...system, content: "changed" }, user], [{ name: "secret-tool" }]), identity, state);
  expect(records[4]).toMatchObject({ comparison: { systemChanged: true, toolsChanged: true, sharedMessages: 0, firstChangedMessage: 0 } });
  diagnostic.dispose();
});

it.each(["messages", "input", "contents"])("inspects %s without leaking content or caller metadata", field => {
  const { diagnostic, records } = fixture();
  diagnostic.request(JSON.stringify({ [field]: [user], tools: [{ description: "SECRET SCHEMA" }],
    instructions: "SECRET INSTRUCTIONS", system: "SECRET SYSTEM", systemInstruction: "SECRET GEMINI",
    prompt_cache_key: "SECRET AFFINITY", headers: { authorization: "SECRET HEADER" } }), identity,
  { ...state, reduction: { applied: true, originalTokens: 50, reducedTokens: 30, toolResultsShortened: 1, thinkingBlocksRemoved: 0 } });
  diagnostic.usage(1, usage, "SECRET STOP REASON");
  const output = JSON.stringify(records);
  expect(output).not.toMatch(/SECRET|PRIVATE|private|authorization|instructions|prompt_cache_key/);
  expect(records[0]).toMatchObject({ inspected: true, state: { reduction: { applied: true } } });
  expect(records[1]).toMatchObject({ outcome: "other" });
  diagnostic.dispose();
});

it("resets comparison on transport identity changes or uninspectable bodies", () => {
  const { diagnostic, records } = fixture();
  diagnostic.request(body(), identity, state);
  diagnostic.request(body(), [...identity, "new-provider"], state);
  for (const invalid of ["not json", "[]", JSON.stringify({ input: "text" }), new Uint8Array(1), " ".repeat(16 * 1024 * 1024 + 1)]) {
    diagnostic.request(invalid, identity, state);
    diagnostic.request(body(), identity, state);
    expect(records.at(-2)).toMatchObject({ inspected: false });
    expect(records.at(-1)).toMatchObject({ comparison: null });
  }
  expect(records[1]).toMatchObject({ comparison: null });
  diagnostic.dispose();
});

it("bounds retained fingerprints and reports incomplete comparisons", () => {
  const { diagnostic, records } = fixture();
  const large = JSON.stringify({ input: Array.from({ length: 4097 }, () => user) });
  diagnostic.request(large, identity, state);
  diagnostic.request(large, identity, state);
  expect(records[1]).toMatchObject({ messageCount: 4097, comparison: { complete: false, sharedMessages: 4096 } });
  diagnostic.dispose();
});

it("uses isolated keyed fingerprints and retires state on disposal", () => {
  const first = fixture(), second = fixture();
  first.diagnostic.request(body(), identity, state);
  second.diagnostic.request(body(), identity, state);
  expect(first.records[0].system).not.toEqual(second.records[0].system);
  expect(first.records[0].runtime).not.toBe(second.records[0].runtime);
  first.diagnostic.dispose();
  first.diagnostic.request(body(), identity, state);
  first.diagnostic.usage(1, usage, "stop");
  expect(first.records).toHaveLength(1);
  second.diagnostic.dispose();
});

it("is disabled by default and a failing sink cannot break execution", () => {
  vi.stubEnv("ASTERDESK_REQUEST_DIAGNOSTICS", "0");
  expect(requestPrefixDiagnosticsFromEnvironment()).toBeUndefined();
  const diagnostic = new RequestPrefixDiagnostics(() => { throw new Error("closed"); });
  expect(() => diagnostic.request(body(), identity, state)).not.toThrow();
  expect(() => diagnostic.response(1, undefined)).not.toThrow();
  diagnostic.dispose();
});

it("detects message deletion and does not invent a changed index beyond the inspection bound", () => {
  const { diagnostic, records } = fixture();
  diagnostic.request(body(), identity, state);
  diagnostic.request(body([system]), identity, state);
  expect(records[1]).toMatchObject({ comparison: { sharedMessages: 1, firstChangedMessage: 1 } });
  const large = JSON.stringify({ input: Array.from({ length: 4097 }, () => user) });
  diagnostic.request(large, identity, state);
  diagnostic.request(large, identity, state);
  expect(records.at(-1)).toMatchObject({ comparison: { complete: false, previousMessages: 4097, firstChangedMessage: null } });
  diagnostic.dispose();
});

it("allows only finite nonnegative numeric usage metadata", () => {
  const { diagnostic, records } = fixture();
  const malformed = { ...usage, output: Number.NaN, cacheRead: -1, cacheWrite: Number.POSITIVE_INFINITY };
  Reflect.set(malformed, "input", "PRIVATE PROVIDER VALUE");
  diagnostic.usage(1, malformed, "stop");
  expect(records[0]).toMatchObject({ input: null, output: null, cacheRead: null, cacheWrite: null });
  expect(JSON.stringify(records)).not.toContain("PRIVATE");
  diagnostic.dispose();
});

it("separates appended system updates from changes to previously sent systems", () => {
  const { diagnostic, details } = fixture();
  diagnostic.request(body(), identity, state);
  const update = { role: "developer", content: 'Updated system prompt section "asterdesk.prompt.project":\n\nPRIVATE RULE' };
  diagnostic.request(body([system, user, update]), identity, state);
  expect(details.at(-1)).toMatchObject({ kind: "request-fields", request: 2, changed: [],
    systems: { previous: 1, current: 2, shared: 1, historicalChanged: false } });
  diagnostic.request(body([system, user, { ...update, content: 'Removed system prompt section "asterdesk.prompt.project".' }]), identity, state);
  expect(details).toContainEqual(expect.objectContaining({ kind: "request-fields", request: 3,
    systems: { previous: 2, current: 2, shared: 1, historicalChanged: true } }));
  expect(details.at(-1)).toMatchObject({ kind: "message-diff", index: 2, changed: ["content"],
    before: { role: "developer", sections: ["project"] }, after: { role: "developer", sections: ["project"] } });
  expect(JSON.stringify(details)).not.toMatch(/PRIVATE|asterdesk\.prompt/);
  diagnostic.dispose();
});

it("identifies message movement, deletion and changed tool-result fields", () => {
  const { diagnostic, details } = fixture();
  const result = { type: "function_call_output", call_id: "PRIVATE CALL", output: "PRIVATE RESULT" };
  diagnostic.request(JSON.stringify({ input: [system, user, result] }), identity, state);
  diagnostic.request(JSON.stringify({ input: [system, user, { role: "developer", content: "PRIVATE UPDATE" }, result] }), identity, state);
  expect(details.at(-1)).toMatchObject({ kind: "message-diff", index: 2, movedTo: 3,
    before: { type: "function_call_output" }, after: { role: "developer" } });
  diagnostic.request(JSON.stringify({ input: [system, user, { role: "developer", content: "PRIVATE UPDATE" }, { ...result, output: "short" }] }), identity, state);
  expect(details.at(-1)).toMatchObject({ kind: "message-diff", index: 3, changed: ["output"], movedTo: null });
  diagnostic.request(JSON.stringify({ input: [system, user] }), identity, state);
  expect(details.at(-1)).toMatchObject({ kind: "message-diff", index: 2, after: null });
  expect(JSON.stringify(details)).not.toContain("PRIVATE");
  diagnostic.dispose();
});

it("detects every top-level field change, including unknown fields, without emitting keys or values", () => {
  const { diagnostic, details } = fixture();
  const payload = { input: [user], prompt_cache_key: "PRIVATE AFFINITY", reasoning: { effort: "high" },
    instructions: "PRIVATE INSTRUCTIONS", privateUnknownKey: "PRIVATE VALUE" };
  diagnostic.request(JSON.stringify(payload), identity, state);
  diagnostic.request(JSON.stringify({ ...payload, prompt_cache_key: "different", reasoning: { effort: "low" },
    instructions: "changed", privateUnknownKey: "changed" }), identity, state);
  expect(details.at(-1)).toMatchObject({ kind: "request-fields", changed: ["instructions", "affinity", "reasoning", "other"] });
  expect(JSON.stringify(details)).not.toMatch(/PRIVATE|privateUnknownKey|prompt_cache_key|effort/);
  diagnostic.dispose();
});

it("bounds complete diagnostic lines below the desktop log string limit", () => {
  const { diagnostic, lines } = fixture();
  const reduction = { applied: true, originalTokens: 9999999, reducedTokens: 9999998,
    toolResultsShortened: 4096, thinkingBlocksRemoved: 4096 };
  const messages = Array.from({ length: 100 }, () => user);
  diagnostic.request(body(messages), identity, { ...state, reduction });
  diagnostic.request(body([{ ...system, content: "private" }, ...messages]), identity, { ...state, reduction });
  for (const line of lines) {
    expect(line.trimEnd().length).toBeLessThanOrEqual(1024);
    expect(() => JSON.parse(line.slice(line.indexOf("{")))).not.toThrow();
  }
  diagnostic.dispose();
});

it("compares final transport headers without exposing names, values or external role/type names", () => {
  const { diagnostic, details, lines } = fixture();
  const payload = JSON.stringify({ input: [{ role: "PRIVATE ROLE", type: "PRIVATE TYPE", privateField: "PRIVATE VALUE" }] });
  diagnostic.request(payload, identity, state, new Headers({ authorization: "PRIVATE AUTH", session_id: "PRIVATE ROUTE", "x-private-header": "PRIVATE HEADER" }));
  diagnostic.request(payload, identity, state, new Headers({ authorization: "changed", session_id: "changed", "x-private-header": "changed" }));
  expect(details.at(-1)).toMatchObject({ changed: ["headerAuth", "headerRouting", "headerOther"] });
  diagnostic.request(JSON.stringify({ input: [{ role: "user", type: "message" }] }), identity, state);
  expect(details.at(-1)).toMatchObject({ before: { role: "other", type: "other" }, changed: ["role", "type", "other"] });
  expect(lines.join("")).not.toMatch(/PRIVATE|authorization|session_id|x-private-header|privateField/);
  diagnostic.dispose();
});

it("compares a frozen summary against its own dispatch without disturbing newer turns", () => {
  const { diagnostic, records, lines } = fixture();
  const first = diagnostic.request(body(), identity, state);
  const baseline = diagnostic.baseline(first);
  const next = diagnostic.request(body([system]), identity, state);
  const branch = JSON.stringify({ messages: [system, { ...user, content: "PRIVATE EDIT" }],
    prompt_cache_key: "PRIVATE AFFINITY", tools: [{ name: "PRIVATE TOOL" }] });
  diagnostic.compaction(branch, { authorization: "PRIVATE TOKEN" }, baseline, 120_000);
  expect(records.at(-1)).toMatchObject({ kind: "compaction-prefix", previousRequest: first, previousInput: 120_000,
    sharedMessages: 1, previousMessages: 2, affinityChanged: true, toolsChanged: true,
    changed: expect.arrayContaining(["headerAuth", "affinity", "tools"]) });
  diagnostic.compaction("invalid", undefined, baseline);
  expect(records.at(-1)).toMatchObject({ inspected: false });
  diagnostic.request(body(), identity, state);
  expect(records.at(-1)).toMatchObject({ comparison: { previousRequest: next } });
  expect(lines.join("")).not.toContain("PRIVATE");
  diagnostic.dispose();
});

it("separates output ceilings and SDK timeout hints from formats and unrelated headers", () => {
  const { diagnostic, records, lines } = fixture();
  const first = diagnostic.request(body(), identity, state);
  const branch = JSON.stringify({ ...JSON.parse(body()), parallel_tool_calls: true, max_output_tokens: 13107 });
  diagnostic.compaction(branch, { "x-stainless-timeout": "120" }, diagnostic.baseline(first));
  expect(records.at(-1)).toMatchObject({ changed: ["parallelTools", "outputLimit", "sdkTimeout"] });
  expect(lines.join("")).not.toContain("x-stainless-timeout");
  diagnostic.dispose();
});
