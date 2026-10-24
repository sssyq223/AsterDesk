import { describe, expect, it } from "vitest";
import {
  extractCompactionMemoryCandidates,
  hasDurableMemorySignal,
  stripCompactionMemoryEnvelope,
} from "./memory-compaction.js";

describe("pre-compaction durable memory envelope", () => {
  it("keeps structured create/update/conflict/skip decisions", () => {
    const summary = `<durable_memory>${JSON.stringify([
      { decision: "create", scope: "project", kind: "decision", confidence: 0.9, title: "Release gate", content: "Run tests before release", reason: "stable procedure" },
      { decision: "update", scope: "project", kind: "constraint", confidence: 0.8, title: "Runtime boundary", content: "Host derives project scope", memoryId: "m-1", expectedRevision: 2 },
      { decision: "conflict", scope: "project", kind: "fact", title: "Conflict", content: "Needs review", reason: "two current values" },
      { decision: "skip", scope: "project", reason: "temporary status" },
    ])}</durable_memory>`;
    expect(extractCompactionMemoryCandidates(summary).map((item) => item.decision)).toEqual([
      "create", "update", "conflict", "skip",
    ]);
    expect(hasDurableMemorySignal(summary)).toBe(true);
  });

  it("does not persist ordinary summaries or sensitive values", () => {
    expect(extractCompactionMemoryCandidates("A normal checkpoint with no envelope")).toEqual([]);
    const secret = `<durable_memory>${JSON.stringify({
      decision: "create", scope: "project", title: "Credentials", content: "password=not-for-memory",
    })}</durable_memory>`;
    expect(extractCompactionMemoryCandidates(secret)).toEqual([]);
  });

  it("bounds candidates and removes the provider envelope from the checkpoint", () => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      decision: "create", scope: "project", kind: "fact", title: `Fact ${index}`, content: "stable",
    }));
    const summary = `Keep this checkpoint.\n\n<durable_memory>${JSON.stringify(items)}</durable_memory>`;
    const candidates = extractCompactionMemoryCandidates(summary);
    expect(candidates).toHaveLength(8);
    expect(stripCompactionMemoryEnvelope(summary)).toBe("Keep this checkpoint.");
  });

  it("routes global proposals without silently changing their scope", () => {
    const [candidate] = extractCompactionMemoryCandidates(
      `<durable_memory>${JSON.stringify({ decision: "create", scope: "global", kind: "preference", title: "Theme", content: "Use dark theme", confidence: 0.95 })}</durable_memory>`,
    );
    expect(candidate.scope).toBe("global");
    expect(candidate.decision).toBe("create");
  });
});
