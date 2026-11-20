import { describe, expect, it } from "vitest";
import { CompactionPresentation } from "./compaction-presentation.js";
import type { ContextCompactionProgress } from "@asterdesk/shared";

describe("compaction presentation lifecycle", () => {
  it("keeps the first anchor through failures, newer messages and runtime reload", async () => {
    const saved: ContextCompactionProgress[] = [];
    const save = async (p: ContextCompactionProgress) => { saved.push(p); };
    const slot = new CompactionPresentation(save);
    const first = slot.begin("first-tail");
    slot.fail();
    const retry = slot.begin("newer-tail");
    expect(retry).toEqual({ ...first, attempt: 2 });
    await slot.beforeCheckpoint();
    expect(saved.map(p => [p.phase, p.attempt])).toEqual([["running", 1], ["failed", 1], ["running", 2]]);
    const restored = new CompactionPresentation(save, saved.at(-1));
    expect(restored.current?.phase).toBe("interrupted");
    expect(restored.begin("even-newer-tail")).toEqual({ ...first, attempt: 3 });
    await restored.beforeCheckpoint();
    restored.complete();
    const next = restored.begin("next-cycle");
    expect(next.id).not.toBe(first.id);
    expect(next.throughMessageId).toBe("next-cycle");
    expect(next.attempt).toBe(1);
    await restored.beforeCheckpoint();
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
    slot.fail(true);
    let flushed = false;
    const flushing = slot.beforeCheckpoint().then(() => { flushed = true; });
    await Promise.resolve();
    expect(flushed).toBe(false);
    expect(saved).toEqual([]);
    release();
    await flushing;
    expect(saved).toEqual(["running", "interrupted"]);
  });
});
