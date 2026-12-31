import { afterEach, expect, it, vi } from "vitest";
import { RequestPrefixDiagnostics, requestPrefixDiagnosticsFromEnvironment } from "./request-prefix-diagnostics.js";

afterEach(() => vi.unstubAllEnvs());
const state = { mode: "agent" as const, activeTools: 0, generation: 0 };
const identity = ["private-provider", "openai-completions", "private-model", "https://private.invalid"];
const usage = { input: 5, output: 2, cacheRead: 100, cacheWrite: 0, totalTokens: 107,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function fixture() {
  const records: Record<string, unknown>[] = [];
  const diagnostic = new RequestPrefixDiagnostics(line => records.push(JSON.parse(line.slice(line.indexOf("{")))));
  return { diagnostic, records };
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
