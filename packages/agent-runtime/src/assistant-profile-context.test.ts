import { describe, expect, it } from "vitest";
import { loadAssistantProfileContext, parseAssistantProfileContext } from "./assistant-profile-context.js";
import type { RuntimeHost } from "./host-client.js";
const source = { id: "source", revision: 1, scope: "project", kind: "fact", status: "active", title: "Project", content: "A project changed.", updatedAt: 1 };
const input = () => ({ version: 1, existingProfile: [], sources: [{ ...source }], truncated: false });
describe("assistant profile context", () => {
  it("loads the session-bound RPC and copies the versioned snapshot", async () => {
    const value = input();
    const host = { call: async (method: string, params: unknown, timeout?: number) => {
      expect([method, params, timeout]).toEqual(["memory.assistantProfileContext", { sessionId: "assistant" }, 3000]);
      return value;
    } } as RuntimeHost;
    const result = await loadAssistantProfileContext(host, "assistant");
    value.sources[0].content = "changed";
    expect(result?.sources[0].content).toBe(source.content);
  });
  it("degrades on missing RPC and malformed responses", async () => {
    expect(await loadAssistantProfileContext({ call: async () => { throw Error("unavailable"); } } as RuntimeHost, "assistant")).toBeUndefined();
    expect(parseAssistantProfileContext({ ...input(), version: 2 })).toBeUndefined();
    expect(parseAssistantProfileContext({ ...input(), sources: {} })).toBeUndefined();
  });
  it("drops stale, duplicate, profile-derived and global source records", () => {
    const value = { ...input(), sources: [source, source, { ...source, id: "stale", revision: 0 },
      { ...source, id: "global", scope: "global" }, { ...source, id: "profile", profileSection: "recent_activity" }] };
    const result = parseAssistantProfileContext(value);
    expect(result?.sources.map(item => item.id)).toEqual(["source"]);
    expect(result?.truncated).toBe(true);
  });
  it("keeps whole records within record and character bounds", () => {
    const result = parseAssistantProfileContext({ ...input(), sources: Array.from({ length: 100 }, (_, i) => ({ ...source, id: String(i), content: "x".repeat(1000) })) });
    expect(result?.sources.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(result).length).toBeLessThan(49_000);
    expect(result?.sources.every(item => item.content.length === 1000)).toBe(true);
    expect(result?.truncated).toBe(true);
  });
});
