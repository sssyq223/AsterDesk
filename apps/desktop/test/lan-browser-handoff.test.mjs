import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { LanBrowserHandoff } = await import("../electron/main/lan-browser-handoff.ts");

test("browser handoff is random, one-use and bounded by both clocks", () => {
  let now = Date.parse("2026-12-07T00:00:00Z");
  const handoff = new LanBrowserHandoff(() => now);
  const first = handoff.issue("invitation-hash");
  assert.match(first.id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.expiresAt, now + 120_000);
  assert.equal(handoff.take("unknown"), null);
  assert.equal(handoff.take(first.id), "invitation-hash");
  assert.equal(handoff.take(first.id), null);
  const short = handoff.issue("short", new Date(now + 1000).toISOString());
  now += 1000;
  assert.equal(handoff.take(short.id), null);
  const expired = handoff.issue("expired");
  now += 120_000;
  assert.equal(handoff.take(expired.id), null);
  const cleared = handoff.issue("cleared"); handoff.clear();
  assert.equal(handoff.take(cleared.id), null);
});

test("browser handoff retains bounded memory for repeated invitation opens", () => {
  const handoff = new LanBrowserHandoff(() => 0);
  const oldest = handoff.issue("old");
  let newest;
  for (let i = 0; i < 128; i++) newest = handoff.issue(String(i));
  assert.equal(handoff.take(oldest.id), null);
  assert.equal(handoff.take(newest.id), "127");
});
