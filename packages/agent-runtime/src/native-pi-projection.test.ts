import { describe, expect, it } from "vitest";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { nativePiProjection } from "./native-pi-projection.js";

function entries(version: number | string, body: object[]) {
  return parseSessionEntries([
    { type: "session", version, id: "projection", cwd: process.cwd(), timestamp: "2026-12-02T00:00:00Z" },
    ...body,
  ].map(entry => JSON.stringify(entry)).join("\n"));
}

describe("native Pi read-only projection", () => {
  it("keeps SDK v1 compaction references aligned with stable display IDs and leaves input untouched", () => {
    const input = entries("1.0.0", [
      { type: "message", timestamp: "2026-12-02T00:00:01Z", message: { role: "user", content: "before" } },
      { type: "message", timestamp: "2026-12-02T00:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "retained" }] } },
      { type: "compaction", timestamp: "2026-12-02T00:00:03Z", summary: "summary", firstKeptEntryIndex: 2, tokensBefore: 10, retainedTail: ["opaque"] },
      { type: "future_entry", timestamp: "2026-12-02T00:00:04Z", opaque: { untouched: true } },
    ]);
    const original = structuredClone(input);
    const first = nativePiProjection(process.cwd(), input);
    const second = nativePiProjection(process.cwd(), input);
    const branch = first.getBranch();
    expect(branch).toEqual(second.getBranch());
    expect(branch[2]).toMatchObject({ firstKeptEntryId: branch[1].id, retainedTail: ["opaque"] });
    expect(branch[3]).toMatchObject({ opaque: { untouched: true }, parentId: branch[2].id });
    expect(first.buildSessionContext().messages).toEqual(second.buildSessionContext().messages);
    expect(input).toEqual(original);
  });

  it("preserves v2 native tree IDs and active branch while upgrading hook roles only in memory", () => {
    const input = entries(2, [
      { type: "message", id: "root", parentId: null, message: { role: "user", content: "question" } },
      { type: "message", id: "sibling", parentId: "root", message: { role: "assistant", content: [] } },
      { type: "message", id: "active", parentId: "root", message: { role: "hookMessage", content: "context" } },
    ]);
    const original = structuredClone(input);
    const manager = nativePiProjection(process.cwd(), input);
    expect(manager.getBranch().map(entry => entry.id)).toEqual(["root", "active"]);
    expect(manager.getEntry("active")).toMatchObject({ message: { role: "custom" } });
    expect(input).toEqual(original);
  });
});
