import assert from "node:assert/strict";
import test from "node:test";
import { LanPairingCode } from "../electron/main/lan-pairing-code.ts";

test("short codes are single-use, normalize typed digits, and never outlive their invitation", () => {
  let now = Date.parse("2026-12-07T00:00:00Z");
  const codes = new LanPairingCode(() => now);
  const issued = codes.issue("invitation");
  assert.match(issued.code, /^\d{6}$/);
  assert.equal(Date.parse(issued.codeExpiresAt), now + 300_000);
  const fullwidth = [...issued.code].map(digit => String.fromCharCode(digit.charCodeAt(0) + 0xfee0)).join(" - ");
  assert.equal(codes.redeem(fullwidth), "invitation");
  assert.equal(codes.redeem(issued.code), null);
  const expiring = codes.issue("short-invitation", new Date(now + 1000).toISOString());
  now += 1000;
  assert.equal(codes.redeem(expiring.code), null);
  const bounded = codes.issue("permanent-invitation");
  now += 300_000;
  assert.equal(codes.redeem(bounded.code), null);
});

test("five incorrect guesses lock only the current code, while a new invitation resets the budget", () => {
  const codes = new LanPairingCode();
  const first = codes.issue("first");
  for (const invalid of [null, {}, 123456, "", "12345", "1234567", "abcdef"]) assert.equal(codes.redeem(invalid), null);
  const wrong = first.code === "000000" ? "000001" : "000000";
  for (let attempt = 0; attempt < 5; attempt++) assert.equal(codes.redeem(wrong), null);
  assert.equal(codes.redeem(first.code), null);
  const next = codes.issue("next");
  assert.equal(codes.redeem(next.code), "next");
});

test("malformed input does not consume guesses, and rotation replaces the underlying invitation", () => {
  const codes = new LanPairingCode();
  codes.issue("previous");
  const current = codes.issue("current");
  for (let attempt = 0; attempt < 10; attempt++) assert.equal(codes.redeem("not a code"), null);
  assert.equal(codes.redeem(current.code), "current");
});
