const RELAY_CONTROL_PROTOCOL = "asterdesk-relay.v1";

export type RelayPeerEvent = "online" | "offline" | "revoked";

export function readRelayPeerEvent(frame: string): RelayPeerEvent | null {
  try {
    const value = JSON.parse(frame) as { relay?: unknown; type?: unknown };
    if (value.relay !== RELAY_CONTROL_PROTOCOL || typeof value.type !== "string") return null;
    if (value.type === "peer.online" || value.type === "peer.joined") return "online";
    if (value.type === "peer.offline" || value.type === "peer.left") return "offline";
    if (value.type === "pair.revoked" || value.type === "pair.expired") return "revoked";
    return null;
  } catch {
    return null;
  }
}

export function relayReconnectDelayMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  return Math.min(30_000, 1_000 * 2 ** Math.min(5, safeAttempt - 1));
}
