import { afterEach, describe, expect, it, vi } from "vitest";
import { CompactionPresentation } from "./compaction-presentation.js";
import type { ContextCompactionProgress } from "@asterdesk/shared";

describe("compaction presentation lifecycle", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("keeps the first anchor through failures, newer messages and runtime reload", async () => {
    vi.useFakeTimers();
    const firstStart = "2026-12-29T16:00:00.000Z";
    const retryStart = "2026-12-29T16:01:00.000Z";
    const restoredStart = "2026-12-29T16:02:00.000Z";
    vi.setSystemTime(new Date(firstStart));
    const saved: ContextCompactionProgress[] = [];
    const save = async (p: ContextCompactionProgress) => { saved.push(p); };
    const slot = new CompactionPresentation(save);
    const first = slot.begin("first-tail");
    expect(first).toHaveProperty("startedAt", firstStart);
    vi.setSystemTime(new Date(retryStart));
    expect(slot.fail()).toEqual({ ...first, phase: "failed" });
    const retry = slot.begin("newer-tail");
    expect(retry).toEqual({ ...first, attempt: 2, startedAt: retryStart });
    await slot.beforeCheckpoint();
    expect(saved.map(p => [p.phase, p.attempt, p.startedAt])).toEqual([
      ["running", 1, firstStart], ["failed", 1, firstStart], ["running", 2, retryStart],
    ]);
    const restored = new CompactionPresentation(save, saved.at(-1));
    expect(restored.current).toEqual({ ...retry, phase: "interrupted" });
    vi.setSystemTime(new Date(restoredStart));
    expect(restored.begin("even-newer-tail")).toEqual({ ...first, attempt: 3, startedAt: restoredStart });
    await restored.beforeCheckpoint();
    restored.complete();
    const next = restored.begin("next-cycle");
    expect(next.id).not.toBe(first.id);
    expect(next.throughMessageId).toBe("next-cycle");
    expect(next.attempt).toBe(1);
    expect(next).toHaveProperty("startedAt", restoredStart);
    await restored.beforeCheckpoint();
  });

  it("preserves identity and timing while prepared, and interrupts a restored memory-only draft", async () => {
    const saved: ContextCompactionProgress[] = [];
    const slot = new CompactionPresentation(async p => { saved.push(p); });
    expect(slot.prepared()).toBeUndefined();
    const first = slot.begin("tail");
    expect(slot.prepared()).toEqual({ ...first, phase: "prepared" });
    expect(slot.prepared()).toEqual({ ...first, phase: "prepared" });
    await slot.beforeCheckpoint();
    expect(saved).toEqual([first, { ...first, phase: "prepared" }]);
    const restored = new CompactionPresentation(async () => {}, saved.at(-1));
    expect(restored.current).toEqual({ ...first, phase: "interrupted" });
    expect(restored.prepared()).toBeUndefined();
    expect(restored.begin("new-tail")).toMatchObject({ id: first.id, throughMessageId: "tail", attempt: 2, phase: "running" });
    slot.fail();
    expect(slot.prepared()).toBeUndefined();
    await slot.beforeCheckpoint();
  });

  it("publishes a memory-only preview and strips it from storage, interruption and restoration", async () => {
    const saved: ContextCompactionProgress[] = [];
    const slot = new CompactionPresentation(async p => { saved.push(p); });
    const first = slot.begin("tail");
    const preview = { summary: "Readable draft" };
    const ready = slot.prepared(preview);
    expect(ready).toEqual({ ...first, phase: "prepared", preview });
    await slot.beforeCheckpoint();
    expect(saved).toEqual([first, { ...first, phase: "prepared" }]);
    expect(new CompactionPresentation(async () => {}, ready).current).toEqual({ ...first, phase: "interrupted" });
    expect(slot.fail(true)).toEqual({ ...first, phase: "interrupted" });
    expect(ready?.preview).toEqual(preview); // Already emitted snapshots are immutable.
    expect(slot.begin("new-tail")).not.toHaveProperty("preview");
    await slot.beforeCheckpoint();
    expect(JSON.stringify(saved)).not.toContain(preview.summary);
  });

  it("waits for ordered pending writes before the checkpoint can settle the slot", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const saved: string[] = [];
    const slot = new CompactionPresentation(async p => {
      if (p.phase === "running") await gate;
      saved.push(p.phase);
    });
    slot.begin("tail");
    expect(slot.prepared()).toMatchObject({ phase: "prepared", throughMessageId: "tail", attempt: 1 });
    slot.fail(true);
    let flushed = false;
    const flushing = slot.beforeCheckpoint().then(() => { flushed = true; });
    await Promise.resolve();
    expect(flushed).toBe(false);
    expect(saved).toEqual([]);
    release();
    await flushing;
    expect(saved).toEqual(["running", "prepared", "interrupted"]);
  });
});
