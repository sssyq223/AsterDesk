export const RELAY_PROTOCOL = "asterdesk-relay.v1" as const;
export const PAIR_TTL_MS = 10 * 60 * 1000;
export const DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_FRAME_BYTES = 1024 * 1024;

export type PairRole = "host" | "guest";

export type PairState = {
  phase: "pending" | "paired";
  hostPublicKey: string;
  hostTokenHash: string;
  createdAt: number;
  expiresAt: number;
  guestPublicKey?: string;
  guestTokenHash?: string;
  deviceName?: string;
  clientDeviceId?: string;
  previousPairId?: string;
  deviceExpiresAt?: number;
  pairedAt?: number;
};

const encoder = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return toBase64Url(new Uint8Array(digest));
}

export function constantTimeTextEqual(left: string | undefined, right: string): boolean {
  if (!left || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

export function pairingDeadline(state: PairState): number {
  if (state.phase === "pending") return state.expiresAt;
  // Older paired records lack deviceExpiresAt; never renew retention on reconnect.
  return state.deviceExpiresAt ?? (state.pairedAt ?? state.createdAt) + DEVICE_TTL_MS;
}

export function pairingExpired(state: PairState, now = Date.now()): boolean {
  return pairingDeadline(state) <= now;
}

export function createPairState(input: {
  hostPublicKey: string;
  hostTokenHash: string;
  deviceExpiresAt?: number;
  now?: number;
  ttlMs?: number;
}): PairState {
  const now = input.now ?? Date.now();
  const ttlMs = input.ttlMs ?? PAIR_TTL_MS;
  return {
    phase: "pending",
    hostPublicKey: input.hostPublicKey,
    hostTokenHash: input.hostTokenHash,
    createdAt: now,
    expiresAt: now + ttlMs,
    ...(input.deviceExpiresAt ? { deviceExpiresAt: input.deviceExpiresAt } : {}),
  };
}

export function claimPair(
  state: PairState | undefined,
  input: {
    guestPublicKey: string;
    guestTokenHash: string;
    deviceName: string;
    clientDeviceId?: string;
    previousPairId?: string;
    now?: number;
  },
): { ok: true; state: PairState } | { ok: false; status: number; error: string } {
  const now = input.now ?? Date.now();
  if (!state) return { ok: false, status: 404, error: "pair not found" };
  if (state.phase === "paired") return { ok: false, status: 409, error: "pair already claimed" };
  if (pairingExpired(state, now)) return { ok: false, status: 410, error: "pairing expired" };
  return {
    ok: true,
    state: {
      ...state,
      phase: "paired",
      guestPublicKey: input.guestPublicKey,
      guestTokenHash: input.guestTokenHash,
      deviceName: input.deviceName.slice(0, 64),
      ...(input.clientDeviceId ? { clientDeviceId: input.clientDeviceId } : {}),
      ...(input.previousPairId ? { previousPairId: input.previousPairId } : {}),
      pairedAt: now,
      deviceExpiresAt: state.deviceExpiresAt ?? now + DEVICE_TTL_MS,
    },
  };
}

export async function tokenValid(state: PairState | undefined, role: PairRole, token: string): Promise<boolean> {
  if (!state || state.phase !== "paired" || !token) return false;
  if (pairingExpired(state)) return false;
  const digest = await hashToken(token);
  return constantTimeTextEqual(role === "host" ? state.hostTokenHash : state.guestTokenHash, digest);
}
