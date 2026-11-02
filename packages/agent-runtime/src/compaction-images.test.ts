import { describe, expect, it } from "vitest";
import type { Entry } from "@earendil-works/pi-agent-core";
import type { ContextCompactionRecord } from "@asterdesk/shared";
import { contextImageRef, resolveContextImage, retainCompactionImages } from "./compaction-images.js";
import { buildSessionContext } from "./session-context.js";

const image = { type: "image", data: "YWJj", mimeType: "image/png" } as const;
const user = (id: string, pictures = true): Extract<Entry, { type: "message" }> => ({ type: "message", id, seq: 0, parentId: null, timestamp: 1,
  message: { role: "user", timestamp: 1, content: [{ type: "text", text: id }, ...(pictures ? [image] : [])] } });
const message = (entry: Entry): any => (entry as any).message;
const images = (value: unknown) => (JSON.stringify(value).match(/"type":"image"/g) ?? []).length;
const checkpoint = (entries: Entry[]): ContextCompactionRecord => ({ id: "cp", summary: "Unchanged summary", tokensBefore: 1000,
  createdAt: new Date(1).toISOString(), throughMessageId: entries.at(-1)!.id,
  retainedTail: structuredClone(entries.map(message)), details: { summaryRequestMode: "cached_suffix", retainedTailShape: "recent_window",
    retainedUserMessages: structuredClone(entries.filter(e => message(e).role === "user").map(message)), reasoning: "unchanged" } });
const stats = (cp: ContextCompactionRecord): any => (cp.details as any).imageRetention;

describe("checkpoint image retention", () => {
  it("counts every original user, evicts the fourth-oldest in all copies, and is immutable", () => {
    const entries = [user("u1"), user("u2", false), user("u3"), user("u4")];
    const cp = checkpoint(entries);
    const before = structuredClone({ entries, cp });
    const result = retainCompactionImages(cp, entries);
    expect(images(result.retainedTail)).toBe(2);
    expect(images((result.details as any).retainedUserMessages)).toBe(2);
    expect(stats(result)).toMatchObject({ version: 1, retainedCount: 4, evictedCount: 2,
      retainedBase64Bytes: 16, evictedBase64Bytes: 8, throughMessageId: "u4", protectedUserIds: ["u2", "u3", "u4"] });
    expect(stats(result).evictedSources).toEqual([{ entryId: "u1", blockIndex: 1, ref: contextImageRef(image) }]);
    expect(JSON.stringify(result.retainedTail![0])).toContain("ViewImage");
    expect(result.summary).toBe(cp.summary);
    expect((result.details as any).reasoning).toBe("unchanged");
    expect({ entries, cp }).toEqual(before);
  });

  it("keeps exactly three user interactions, regardless of timestamps or assistant stops", () => {
    const entries = [user("u1"), user("u2"), user("u3")];
    expect(images(retainCompactionImages(checkpoint(entries), entries).retainedTail)).toBe(3);
    entries.push(user("u4"));
    expect(images(retainCompactionImages(checkpoint(entries), entries).retainedTail)).toBe(3);
  });

  it("unloads old user and screenshot together without breaking tool pairs or other blocks", () => {
    const call: Entry = { ...user("call", false), message: { role: "assistant", timestamp: 1,
      content: [{ type: "toolCall", id: "t", name: "ViewImage", arguments: { path: "real.png" } }],
      api: "openai-completions", provider: "local", model: "local", stopReason: "toolUse",
      usage: { input: 10 } } as any };
    const tool: Entry = { ...user("tool"), message: { role: "toolResult", toolCallId: "t", toolName: "ViewImage",
      timestamp: 1, content: [{ type: "text", text: "real.png" }, image], isError: false } };
    const entries = [user("u1"), call, tool, user("u2"), user("u3"), user("u4")];
    const cp = checkpoint(entries);
    delete (cp.retainedTail![1] as any).usage;
    const result = retainCompactionImages(cp, entries);
    expect(images(result.retainedTail)).toBe(3);
    expect((result.retainedTail![2] as any).toolCallId).toBe("t");
    expect((result.retainedTail![2] as any).content[0].text).toBe("real.png");
    const projected = buildSessionContext([{ type: "compaction", id: "cp", seq: 0, parentId: null,
      timestamp: 2, summary: result.summary, tokensBefore: 1000, retainedTail: result.retainedTail,
      details: result.details } as any]).messages;
    expect(projected.some((m: any) => m.role === "toolResult" && m.toolCallId === "t")).toBe(true);
    expect(images(projected)).toBe(3);
  });

  it("protects recent screenshots and explicit active-turn identity across steering users", () => {
    const entries = [user("active"), user("steer1"), user("steer2"), user("steer3")];
    expect(images(retainCompactionImages(checkpoint(entries), entries, "steer3", undefined, "active").retainedTail)).toBe(4);
    expect(images(retainCompactionImages(checkpoint(entries), entries, "steer3", undefined, "unknown").retainedTail)).toBe(4);
  });

  it("never processes post-snapshot originals or unknown boundaries", () => {
    const entries = [user("u1"), user("u2"), user("u3"), user("u4"), user("late")];
    const result = retainCompactionImages(checkpoint(entries), entries, "u4");
    expect(images(result.retainedTail!.at(-1))).toBe(1);
    expect(retainCompactionImages(checkpoint(entries), entries, "missing")).toEqual(checkpoint(entries));
  });

  it("keeps ambiguous same-time identical messages across old and recent turns", () => {
    const entries = [user("u1"), user("u2"), user("u3"), user("u4")];
    (entries[3] as any).message = structuredClone(message(entries[0]));
    const result = retainCompactionImages(checkpoint(entries), entries);
    expect(images(result.retainedTail)).toBe(4);
    expect(stats(result).evictedCount).toBe(0);
  });

  it("does not infer ownership of unmatched or truncated copies from an image hash", () => {
    const entries = [user("u1"), user("u2"), user("u3"), user("u4")];
    const cp = checkpoint(entries);
    cp.retainedTail = [{ ...message(entries[0]), content: [image] }];
    expect(images(retainCompactionImages(cp, entries).retainedTail)).toBe(1);
  });

  it("does not add back selector omissions, or unload on fallback/minimal rollover", () => {
    const entries = [user("u1"), user("u2"), user("u3"), user("u4")];
    const cp = checkpoint(entries);
    cp.retainedTail = [];
    cp.details = { summaryRequestMode: "text_fallback" };
    expect(images(retainCompactionImages(cp, entries))).toBe(0);
    cp.retainedTail = entries.map(message);
    cp.details = {};
    expect(retainCompactionImages(cp, entries)).toBe(cp);
  });

  it("JSON reload and later successful compaction age recent images without resurrecting old ones", () => {
    const entries = [user("u1"), user("u2"), user("u3"), user("u4")];
    const first = JSON.parse(JSON.stringify(retainCompactionImages(checkpoint(entries), entries)));
    entries.push(user("u5"));
    const secondInput = { ...first, throughMessageId: "u5", retainedTail: [...first.retainedTail, message(entries[4])] };
    const second = retainCompactionImages(secondInput, entries, "u5", first);
    expect(images(second.retainedTail)).toBe(3);
    expect(JSON.stringify(second.retainedTail![0])).toContain("Archived image source");
    expect(stats(second).evictedSources.map((s: any) => s.entryId)).toEqual(["u1", "u2"]);
    const fallback = checkpoint(entries);
    fallback.details = {};
    expect(images(retainCompactionImages(fallback, entries, "u5", second).retainedTail)).toBe(3);
  });

  it("new ViewImage results are owned by the current user, not the old hash", () => {
    const entries = [user("u1"), user("u2"), user("u3"), user("u4")];
    const first = retainCompactionImages(checkpoint(entries), entries);
    const loaded = resolveContextImage(contextImageRef(image), entries, 16 * 1024 * 1024)!;
    const tool = { ...user("reload"), message: { role: "toolResult", toolCallId: "new", timestamp: 1,
      toolName: "ViewImage", isError: false, content: [loaded] } } as Extract<Entry, { type: "message" }>;
    entries.push(tool);
    const result = retainCompactionImages(checkpoint(entries), entries, "reload", first);
    expect(images(result.retainedTail!.at(-1))).toBe(1);
  });

  it("matches canonical content despite property order and ignores assistant usage", () => {
    const assistant = { ...user("a"), message: { role: "assistant", timestamp: 1, content: [image], usage: { input: 100 } } } as any;
    const entries = [user("u1"), assistant, user("u2"), user("u3"), user("u4")];
    const cp = checkpoint(entries);
    const copy = cp.retainedTail![1] as any;
    copy.usage = undefined;
    copy.content = [{ mimeType: image.mimeType, data: image.data, type: "image" }];
    expect(images(retainCompactionImages(cp, entries).retainedTail)).toBe(3);
    expect(assistant.message.usage.input).toBe(100);
  });

  it("keeps images with no preceding user or duplicate source entry IDs", () => {
    const orphan = { ...user("orphan"), message: { role: "toolResult", toolCallId: "orphan", timestamp: 1,
      toolName: "ViewImage", content: [image], isError: false } } as any;
    const entries = [orphan, user("duplicate"), user("u2"), user("u3"), user("duplicate")];
    expect(images(retainCompactionImages(checkpoint(entries), entries).retainedTail)).toBe(5);
  });
});

describe("session-local context image recovery", () => {
  it("recovers exact original blocks after JSON reload without changing originals", () => {
    const entries = JSON.parse(JSON.stringify([user("u")]));
    const result = resolveContextImage(contextImageRef(image), entries, 3);
    expect(result).toEqual(image);
    expect(result).not.toBe(entries[0].message.content[1]);
    expect(resolveContextImage("normal.png", entries, 3)).toBeUndefined();
    expect(resolveContextImage("context-image.png", entries, 3)).toBeUndefined();
  });
  it.each(["context-image:", "context-image:../file.png", "context-image://" + "a".repeat(64),
    "CONTEXT-IMAGE:" + "a".repeat(64), " context-image:" + "a".repeat(64), "context-image:" + "a".repeat(65)])("rejects malformed scheme %s", ref => {
    expect(() => resolveContextImage(ref, [], 3)).toThrow("Invalid context-image");
  });
  it("reports missing and oversized originals", () => {
    expect(() => resolveContextImage(contextImageRef(image), [], 3)).toThrow("not found");
    expect(() => resolveContextImage(contextImageRef(image), [user("u")], 2)).toThrow("viewing limit");
  });
});
