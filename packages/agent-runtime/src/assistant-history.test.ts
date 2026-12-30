import { describe, expect, it, vi } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { AssistantHistory } from "./assistant-history.js";

const match = { role: "user", messageId: "choice", text: "second option", createdAt: 1797272945000,
  revision: "b".repeat(64), truncated: false };
const before = { ...match, role: "assistant", messageId: "options", text: "Oak or Cedar?" };
const valid = { hits: [{ match, before }], hasMore: false };
function fixture(response: unknown = valid) {
  const history = new AssistantHistory();
  const call = vi.fn().mockResolvedValue(response);
  const tool = history.tool({ call }, "local", () => true);
  return { history, call, run: (input: object, signal?: AbortSignal) => tool.execute("call", input, signal) };
}

describe("assistant source recall", () => {
  it.each([{}, { query: "" }, { query: "a", messageId: "b" }, { query: "a", sessionId: "worker" },
    { query: "a\nb" }, { query: "x".repeat(129) }, { messageId: " a" }, { query: "a", limit: 6 }])(
    "rejects invalid or unscoped arguments %j", async args => {
      const f = fixture();
      await expect(f.run(args)).rejects.toThrow("invalid_history_query");
      expect(f.call).not.toHaveBeenCalled();
    });
  it("expands overlapping source windows only once, excluding replay and durable receipts", async () => {
    const f = fixture({ ...valid, hits: [...valid.hits, { match: before, after: match }] });
    const receipt = await f.run({ query: "second" });
    expect(f.call).toHaveBeenCalledWith("assistant.history.search", { sessionId: "local", query: "second", limit: 3 });
    const context: Context = { messages: [{ role: "toolResult", toolCallId: "call", toolName: "AssistantHistory",
      timestamp: 1, isError: false, content: receipt.content }] };
    const projected = JSON.stringify(f.history.project(context));
    expect(projected.match(/Oak or Cedar/g)).toHaveLength(1);
    expect(projected.match(/second option/g)).toHaveLength(1);
    expect(projected).toContain(new Date(match.createdAt).toISOString());
    expect(JSON.stringify(context)).not.toContain("Cedar");
    // Within the same turn, multi-step tool calls still retain the expanded history
    // until clear() resets the turn state.
    expect(JSON.stringify(f.history.project(context))).toContain("Oak or Cedar");
    f.history.clear();
    expect(f.history.project(context)).toBe(context);
  });
  it.each([{ hits: [], hasMore: true }, { hits: [], hasMore: false }])("distinguishes incomplete and empty pages", async page => {
    const result = await fixture(page).run({ messageId: "missing" });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(page) }]);
  });
  it.each([{ ...match, role: "toolResult" }, { ...match, messageId: "wrong" }, { ...match, revision: "" },
    { ...match, text: "z".repeat(4001) }, { ...match, createdAt: NaN }])("rejects corrupt or foreign evidence", async row => {
    await expect(fixture({ hits: [{ match: row }], hasMore: false }).run({ messageId: "choice" })).rejects.toThrow("history_unavailable");
  });
  it("rejects >600-char hits on query search while allowing up to 4000-char messageId reads", async () => {
    const longHit = { ...match, text: "z".repeat(601) };
    await expect(fixture({ hits: [{ match: longHit }], hasMore: false }).run({ query: "z" })).rejects.toThrow("history_unavailable");
    await expect(fixture({ hits: [{ match: longHit }], hasMore: false }).run({ messageId: "choice" })).resolves.toBeDefined();
  });
  it("returns classified errors without exposing arbitrary Host details", async () => {
    const f = fixture();
    f.call.mockRejectedValueOnce(Object.assign(new Error("private"), { data: { errorCode: "PERMISSION_DENIED" } }));
    await expect(f.run({ messageId: "choice" })).rejects.toThrow(/^\{"error":"permission_denied"\}$/);
  });
  it.each(["abort", "end"])("releases pending reads on %s even before the Host returns", async action => {
    const f = fixture();
    const signal = new AbortController();
    let finish!: (data: unknown) => void;
    f.call.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const pending = f.run({ query: "second" }, signal.signal);
    if (action === "abort") signal.abort(); else f.history.clear();
    await expect(pending).rejects.toThrow("cancelled");
    finish(valid);
    const empty = { messages: [] };
    expect(f.history.project(empty)).toBe(empty);
  });
  it("caps lookups across follow-ups and resets only at a new turn", async () => {
    const f = fixture();
    for (let i = 0; i < 4; i++) await f.run({ query: "second" });
    await expect(f.run({ query: "second" })).rejects.toThrow("history_budget");
    expect(f.call).toHaveBeenCalledTimes(4);
    f.history.clear();
    await f.run({ query: "second" });
    expect(f.call).toHaveBeenCalledTimes(5);
  });
  it("declines an oversized expansion as a whole", async () => {
    const row = (i: number) => ({ ...match, messageId: String(i), text: "𐐀".repeat(600) });
    const f = fixture({ hits: Array.from({ length: 5 }, (_, i) => ({ match: row(i), before: row(i + 5), after: row(i + 10) })), hasMore: false });
    const response = await f.run({ query: "second", limit: 5 });
    expect(JSON.stringify(response)).toContain("history_budget");
    expect(JSON.stringify(response)).not.toContain("𐐀");
  });
});
