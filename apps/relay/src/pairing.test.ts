import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  claimPair,
  constantTimeTextEqual,
  createPairState,
  hashToken,
  pairingExpired,
  tokenValid,
} from "./pairing";

describe("relay pairing", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000); });
  afterEach(() => vi.useRealTimers());
  it("allows one guest to claim a live pair", async () => {
    const hostTokenHash = await hashToken("host-token");
    const guestTokenHash = await hashToken("guest-token");
    const pending = createPairState({ hostPublicKey: "host-key", hostTokenHash, now: 1_000, ttlMs: 60_000 });
    const claimed = claimPair(pending, {
      guestPublicKey: "guest-key",
      guestTokenHash,
      deviceName: "phone",
      clientDeviceId: "mobiledevice123456",
      previousPairId: "previouspair123456",
      now: 2_000,
    });

    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.state).toMatchObject({
      phase: "paired",
      hostPublicKey: "host-key",
      guestPublicKey: "guest-key",
      deviceName: "phone",
      clientDeviceId: "mobiledevice123456",
      previousPairId: "previouspair123456",
    });
    await expect(tokenValid(claimed.state, "host", "host-token")).resolves.toBe(true);
    await expect(tokenValid(claimed.state, "guest", "guest-token")).resolves.toBe(true);
    await expect(tokenValid(claimed.state, "host", "guest-token")).resolves.toBe(false);
  });

  it("rejects expired and repeated claims", async () => {
    const pending = createPairState({
      hostPublicKey: "host-key",
      hostTokenHash: await hashToken("host-token"),
      now: 1_000,
      ttlMs: 100,
    });
    expect(pairingExpired(pending, 1_100)).toBe(true);
    expect(claimPair(pending, {
      guestPublicKey: "guest-key",
      guestTokenHash: await hashToken("guest-token"),
      deviceName: "phone",
      now: 1_100,
    })).toMatchObject({ ok: false, status: 410 });

    const live = createPairState({ ...pending, now: 2_000, ttlMs: 100 });
    const first = claimPair(live, {
      guestPublicKey: "guest-key",
      guestTokenHash: await hashToken("guest-token"),
      deviceName: "phone",
      now: 2_050,
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(claimPair(first.state, {
        guestPublicKey: "other-key",
        guestTokenHash: await hashToken("other-token"),
        deviceName: "other",
        now: 2_060,
      })).toMatchObject({ ok: false, status: 409 });
    }
  });

  it("compares digests without accepting length or value mismatches", () => {
    expect(constantTimeTextEqual("abc", "abc")).toBe(true);
    expect(constantTimeTextEqual("abc", "abd")).toBe(false);
    expect(constantTimeTextEqual("abc", "ab")).toBe(false);
    expect(constantTimeTextEqual(undefined, "abc")).toBe(false);
  });

  it("rejects a paired device after its authorization expires", async () => {
    const token = "guest-token";
    const pending = createPairState({
      hostPublicKey: "host-key",
      hostTokenHash: await hashToken("host-token"),
      deviceExpiresAt: Date.now() - 1,
    });
    const claimed = claimPair(pending, {
      guestPublicKey: "guest-key",
      guestTokenHash: await hashToken(token),
      deviceName: "手机",
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    await expect(tokenValid(claimed.state, "guest", token)).resolves.toBe(false);
  });
});


describe("paired device retention", () => {
  const retention = 30 * 24 * 60 * 60 * 1000;
  const pairedAt = Date.UTC(2026, 11, 1);
  afterEach(() => vi.useRealTimers());

  async function paired(deviceExpiresAt?: number) {
    return {
      ...createPairState({ hostPublicKey: "host-key", hostTokenHash: await hashToken("host-token"), now: pairedAt - 1_000 }),
      phase: "paired" as const,
      pairedAt,
      guestPublicKey: "guest-key",
      guestTokenHash: await hashToken("guest-token"),
      ...(deviceExpiresAt === undefined ? {} : { deviceExpiresAt }),
    };
  }

  it.each(["explicit", "legacy"])("reopens %s paired devices after invitation expiry, but not at retention expiry", async (kind) => {
    vi.useFakeTimers();
    const state = await paired(kind === "explicit" ? pairedAt + retention : undefined);
    vi.setSystemTime(pairedAt + 11 * 60 * 1000);
    expect(pairingExpired(state)).toBe(false);
    await expect(tokenValid(state, "host", "host-token")).resolves.toBe(true);
    await expect(tokenValid(state, "guest", "guest-token")).resolves.toBe(true);
    vi.setSystemTime(pairedAt + retention);
    expect(pairingExpired(state)).toBe(true);
    await expect(tokenValid(state, "host", "host-token")).resolves.toBe(false);
    await expect(tokenValid(state, "guest", "guest-token")).resolves.toBe(false);
  });

  it("uses explicit device expiry rather than extending it to the legacy fallback", async () => {
    const state = await paired(pairedAt + 60_000);
    expect(pairingExpired(state, pairedAt + 60_000)).toBe(true);
  });

  it("assigns a bounded default retention on the first claim", async () => {
    const pending = createPairState({ hostPublicKey: "host-key", hostTokenHash: "host-hash", now: pairedAt });
    const result = claimPair(pending, { guestPublicKey: "guest-key", guestTokenHash: "guest-hash", deviceName: "phone", now: pairedAt + 1_000 });
    expect(result).toMatchObject({ ok: true, state: { deviceExpiresAt: pairedAt + 1_000 + retention } });
  });

  it("rejects a repeated claim after invitation expiry without mutating the paired credentials", async () => {
    const state = await paired();
    const original = structuredClone(state);
    expect(claimPair(state, { guestPublicKey: "other-key", guestTokenHash: "other-hash", deviceName: "other", now: pairedAt + 11 * 60 * 1000 })).toMatchObject({ ok: false, status: 409 });
    expect(state).toEqual(original);
  });
});
