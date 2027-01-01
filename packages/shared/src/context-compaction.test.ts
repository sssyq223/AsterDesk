import { describe, expect, it } from "vitest";
import type { ContextCompactionRecord } from "./types.js";
import {
  compactionProgressMark,
  mergeCompactionMark,
  transcriptCompactionMarks,
  checkpointFallback,
  checkpointGeneration,
  checkpointSummarized,
  contextCompactionMark,
  estimateSummaryTokens,
} from "./context-compaction.js";

function record(
  overrides: Partial<ContextCompactionRecord> = {},
): ContextCompactionRecord {
  return {
    id: "checkpoint-1",
    summary: "a".repeat(400),
    throughMessageId: "m9",
    tokensBefore: 120_000,
    createdAt: "2026-08-06T00:00:00.000Z",
    ...overrides,
  };
}

describe("checkpointGeneration", () => {
  it("reads the counter stamped inside the opaque details value", () => {
    expect(checkpointGeneration({ generation: 4 })).toBe(4);
  });

  it("treats a checkpoint without a counter as the first one", () => {
    expect(checkpointGeneration(undefined)).toBe(1);
    expect(checkpointGeneration(null)).toBe(1);
    expect(checkpointGeneration({})).toBe(1);
    expect(checkpointGeneration({ generation: 0 })).toBe(1);
    expect(checkpointGeneration({ generation: "3" })).toBe(1);
    expect(checkpointGeneration("details")).toBe(1);
  });
});

describe("checkpointSummarized", () => {
  it("only the fresh-window family reports an unsummarized rollover", () => {
    expect(checkpointSummarized({ strategy: "fresh_window" })).toBe(false);
    expect(checkpointSummarized({ strategy: "summary" })).toBe(true);
    expect(checkpointSummarized(undefined)).toBe(true);
    expect(checkpointSummarized("details")).toBe(true);
  });
});

describe("contextCompactionMark", () => {
  it("describes one compaction for its transcript row and the inspector", () => {
    expect(contextCompactionMark(record({ details: { generation: 3 } }))).toEqual({
      id: "checkpoint-1",
      summary: "a".repeat(400),
      throughMessageId: "m9",
      generation: 3,
      summaryTokens: 100,
      summarized: true,
    });
  });

  it("keeps the retained-message anchor for bounded transcript placement", () => {
    expect(
      contextCompactionMark(record({ firstKeptMessageId: "m10" })),
    ).toHaveProperty("firstKeptMessageId", "m10");
  });

  it("marks a rollover checkpoint as carrying no real summary", () => {
    expect(
      contextCompactionMark(record({ details: { strategy: "fresh_window" } }))
        .summarized,
    ).toBe(false);
  });

  it("flags the retained-tail recovery so the row does not present it as a summary", () => {
    const mark = contextCompactionMark(
      record({
        details: {
          generation: 2,
          fallback: "retained_tail",
          failureCode: "CONTEXT_COMPACTION_FAILED",
        },
      }),
    );
    expect(mark.fallback).toBe("retained_tail");
    expect(mark.generation).toBe(2);
    // Any other value stays absent rather than leaking into the event.
    expect(
      contextCompactionMark(record({ details: { fallback: "something_else" } })),
    ).not.toHaveProperty("fallback");
    expect(contextCompactionMark(record({ details: { generation: 1 } }))).not.toHaveProperty(
      "fallback",
    );
  });
});

describe("checkpointFallback", () => {
  it("only recognizes the retained-tail recovery family", () => {
    expect(checkpointFallback({ fallback: "retained_tail" })).toBe("retained_tail");
    expect(checkpointFallback({ fallback: "other" })).toBeUndefined();
    expect(checkpointFallback({})).toBeUndefined();
    expect(checkpointFallback(undefined)).toBeUndefined();
    expect(checkpointFallback("details")).toBeUndefined();
  });
});

describe("estimateSummaryTokens", () => {
  it("rounds up so a short summary never estimates to zero", () => {
    expect(estimateSummaryTokens("")).toBe(0);
    expect(estimateSummaryTokens("ab")).toBe(1);
    expect(estimateSummaryTokens("abcde")).toBe(2);
  });
});


describe("stable compaction presentation", () => {
  const progress = { version: 1 as const, id: "slot", throughMessageId: "first-tail", phase: "running" as const, attempt: 1 };
  it("projects the current attempt timestamp and leaves legacy timestamps absent", () => {
    const startedAt = "2026-12-29T16:00:00.000Z";
    const mark = compactionProgressMark({ ...progress, startedAt });
    expect(mark).toHaveProperty("startedAt", startedAt);
    expect(transcriptCompactionMarks([], { ...progress, startedAt })).toEqual([mark]);
    expect(compactionProgressMark(progress)).not.toHaveProperty("startedAt");
    expect(contextCompactionMark(record())).not.toHaveProperty("startedAt");
  });
  it("projects only a prepared preview, preserves enrichment across durable echoes, and clears it on terminal transitions", () => {
    const preview = { summary: "Ready to read, not installed" };
    const ready = { ...progress, phase: "prepared" as const, preview };
    const mark = compactionProgressMark(ready);
    expect(mark).toMatchObject({ phase: "prepared", preview, generation: 0, summaryTokens: 0, summarized: false });
    expect(mark).not.toHaveProperty("summary");
    const echo = compactionProgressMark({ ...progress, phase: "prepared" });
    expect(mergeCompactionMark([mark], echo)).toEqual([mark]);
    for (const phase of ["running", "failed", "interrupted"] as const) {
      const next = compactionProgressMark({ ...ready, phase, attempt: 2 });
      expect(next).not.toHaveProperty("preview");
      expect(mergeCompactionMark([mark], next)).toEqual([next]);
    }
    const installed = contextCompactionMark(record({ details: { presentation: progress } }));
    expect(mergeCompactionMark([mark], installed)).toEqual([installed]);
    expect(mergeCompactionMark([installed], mark)).toEqual([installed]);
  });
  it("projects the original display anchor without changing model coverage", () => {
    const checkpoint = record({ throughMessageId: "new-tail", firstKeptMessageId: "kept", details: { presentation: progress } });
    const mark = contextCompactionMark(checkpoint);
    expect(mark.id).toBe("slot");
    expect(mark.throughMessageId).toBe("first-tail");
    expect(mark.firstKeptMessageId).toBeUndefined();
    expect(checkpoint.throughMessageId).toBe("new-tail");
    expect(checkpoint.firstKeptMessageId).toBe("kept");
    expect(transcriptCompactionMarks([mark], progress)).toEqual([mark]);
  });
  it("orders prepared progress between running and terminal states within an attempt", () => {
    const running = compactionProgressMark(progress);
    const prepared = compactionProgressMark({ ...progress, phase: "prepared" });
    expect(mergeCompactionMark([running], prepared)).toEqual([prepared]);
    expect(mergeCompactionMark([prepared], running)).toEqual([prepared]);
    for (const phase of ["failed", "interrupted"] as const) {
      const terminal = compactionProgressMark({ ...progress, phase });
      expect(mergeCompactionMark([prepared], terminal)).toEqual([terminal]);
      expect(mergeCompactionMark([terminal], prepared)).toEqual([terminal]);
      const retry = compactionProgressMark({ ...progress, attempt: 2 });
      expect(mergeCompactionMark([terminal], retry)).toEqual([retry]);
      expect(mergeCompactionMark([retry], prepared)).toEqual([retry]);
    }
    const done = contextCompactionMark(record({ details: { presentation: progress } }));
    expect(mergeCompactionMark([prepared], done)).toEqual([done]);
    expect(mergeCompactionMark([done], prepared)).toEqual([done]);
    expect(transcriptCompactionMarks([done], { ...progress, phase: "prepared" })).toEqual([done]);
  });
  it("installs the matching presentation before considering an older receipt at the same boundary", () => {
    const pending = { ...progress, id: "pending", throughMessageId: "t11", phase: "prepared" as const };
    const old = contextCompactionMark(record({ id: "old-slot", throughMessageId: "t11", details: { generation: 1 } }));
    const prepared = compactionProgressMark(pending);
    const installed = contextCompactionMark(record({ throughMessageId: "t11", details: { generation: 1, presentation: pending } }));
    const merged = mergeCompactionMark([old, prepared], installed);
    expect(merged).toEqual([old, installed]);
    expect(mergeCompactionMark(merged, prepared)).toEqual([old, installed]);
    expect(transcriptCompactionMarks(merged, pending)).toEqual([old, installed]);
    expect(mergeCompactionMark([old], installed)).toEqual([installed]);
  });
  it("merges stale snapshots without moving, reopening or duplicating a row", () => {
    const running = compactionProgressMark(progress);
    const failed = compactionProgressMark({ ...progress, phase: "failed" });
    const retry = compactionProgressMark({ ...progress, attempt: 2 });
    const later = contextCompactionMark(record({ id: "later" }));
    expect(mergeCompactionMark([failed, later], running)).toEqual([failed, later]);
    expect(mergeCompactionMark([failed, later], retry)).toEqual([retry, later]);
    expect(mergeCompactionMark([retry, later], failed)).toEqual([retry, later]);
    const done = contextCompactionMark(record({ details: { presentation: progress } }));
    expect(mergeCompactionMark([retry, later], done)).toEqual([done, later]);
    expect(mergeCompactionMark([done, later], retry)).toEqual([done, later]);
  });
});
