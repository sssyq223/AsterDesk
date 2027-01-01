import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compareWire, readReplayTurn } from "./replay-session-cache.mjs";

const promptAt = "2026-12-31T18:15:00.734Z";
function message(id, role, createdAt, meta = {}) {
  return { type: "message", message: { id, role, createdAt, meta, blocks: [{ type: "text", text: "synthetic" }] } };
}

test("restores a checkpoint grouped after messages and excludes later turns/child rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "asterdesk-cache-replay-"));
  try {
    const path = join(directory, "fixture.jsonl");
    const checkpoint = { type: "compaction", id: "checkpoint", throughMessageId: "boundary",
      summary: "synthetic checkpoint", createdAt: "2026-12-31T18:00:00.000Z" };
    const records = [
      message("old", "user", "2026-12-30T18:00:00.000Z"),
      message("boundary", "assistant", "2026-12-31T17:59:00.000Z"),
      message("prompt", "user", promptAt),
      message("child", "assistant", promptAt, { parentToolCallId: "child-owner" }),
      ...[1, 2, 3].map(index => message(`reply-${index}`, "assistant", promptAt)),
      message("later-user", "user", "2026-12-31T18:20:00.000Z"),
      message("later-reply", "assistant", "2026-12-31T18:20:01.000Z"),
      checkpoint,
      { ...checkpoint, id: "future", createdAt: "2026-12-31T18:30:00.000Z" },
    ];
    await writeFile(path, records.map(record => JSON.stringify(record)).join("\n"));
    const snapshot = await readReplayTurn(path, promptAt, 3);
    assert.equal(snapshot.checkpoint.id, "checkpoint");
    assert.deepEqual(snapshot.history.map(row => row.id), ["boundary"]);
    assert.equal(snapshot.prompt.id, "prompt");
    assert.deepEqual(snapshot.rounds.map(round => round.assistant.id), ["reply-1", "reply-2", "reply-3"]);
    await writeFile(path, '{"private-fragment":');
    await assert.rejects(readReplayTurn(path, promptAt, 3), error => {
      assert.equal(error.message, "Transcript contains invalid JSON");
      return true;
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("compares append-only input, instruction rewrites, tools and affinity independently", () => {
  const before = { input: [{ role: "system", content: "original" }], tools: [], prompt_cache_key: "fixture" };
  const appended = { ...before, input: [...before.input, { role: "user", content: "continue" }] };
  assert.deepEqual(compareWire(before, appended), {
    previousItems: 1, sharedItems: 1, firstChangedItem: null, sharedCharsInChangedItem: null,
    oldPrefixUnchanged: true, toolsUnchanged: true, cacheKeyUnchanged: true,
  });
  const changed = compareWire(before, {
    input: [{ role: "system", content: "replacement" }], tools: [{ name: "new-tool" }], prompt_cache_key: "other",
  });
  assert.equal(changed.sharedItems, 0);
  assert.equal(changed.firstChangedItem, 0);
  assert.equal(changed.oldPrefixUnchanged, false);
  assert.equal(changed.toolsUnchanged, false);
  assert.equal(changed.cacheKeyUnchanged, false);
});
