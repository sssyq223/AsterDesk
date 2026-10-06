import { DurableObject } from "cloudflare:workers";

import {
  claimPair,
  constantTimeTextEqual,
  createPairState,
  hashToken,
  MAX_FRAME_BYTES,
  pairingExpired,
  RELAY_PROTOCOL,
  tokenValid,
  type PairRole,
  type PairState,
} from "./pairing";

export type RelayEnv = {
  PAIR_ROOMS: DurableObjectNamespace<PairRoom>;
};

function json(value: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

function bearerToken(request: Request): string {
  const authorization = request.headers.get("authorization")?.trim() ?? "";
  return /^Bearer\s+\S+$/i.test(authorization) ? authorization.replace(/^Bearer\s+/i, "") : "";
}

function cookieToken(request: Request, name: string): string {
  const cookie = request.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name && value.length > 0) return decodeURIComponent(value.join("="));
  }
  return "";
}

function validPublicKey(value: unknown): value is string {
  return typeof value === "string" && value.length >= 40 && value.length <= 256 && /^[A-Za-z0-9_-]+$/.test(value);
}

function validOpaqueId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 16 && value.length <= 128 && /^[A-Za-z0-9_-]+$/.test(value);
}

export class PairRoom extends DurableObject<RelayEnv> {
  constructor(
    ctx: DurableObjectState,
    env: RelayEnv,
  ) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/request") return this.requestPair(request);
    if (path === "/admit") return this.requestAdmission();
    if (path === "/status") return this.pairStatus(request);
    if (path === "/claim") return this.claimPair(request);
    if (path === "/connect") return this.handleConnect(request);
    if (path === "/delete") return this.deletePair(request);
    return json({ error: "not found" }, 404);
  }

  private async requestAdmission(): Promise<Response> {
    const now = Date.now();
    const windowMs = 10 * 60 * 1000;
    const prior = await this.ctx.storage.get<{ startedAt: number; count: number }>("rate");
    const rate = !prior || now - prior.startedAt >= windowMs ? { startedAt: now, count: 0 } : prior;
    if (rate.count >= 12) {
      const retryAfter = Math.max(1, Math.ceil((rate.startedAt + windowMs - now) / 1000));
      return json({ error: "pairing request limit exceeded" }, 429, { "retry-after": String(retryAfter) });
    }
    rate.count += 1;
    await this.ctx.storage.put("rate", rate);
    await this.ctx.storage.setAlarm(rate.startedAt + windowMs);
    return json({ ok: true });
  }

  private async requestPair(request: Request): Promise<Response> {
    const pairId = request.headers.get("x-pair-id") ?? "";
    const input = await request.json<{
      hostPublicKey?: unknown;
      hostTokenHash?: unknown;
      expiresAt?: unknown;
      deviceExpiresAt?: unknown;
    }>().catch(() => null);
    if (!input) return json({ error: "invalid JSON" }, 400);
    if (!validPublicKey(input.hostPublicKey) || typeof input.hostTokenHash !== "string") {
      return json({ error: "invalid pairing request" }, 400);
    }
    const existing = await this.ctx.storage.get<PairState>("state");
    if (existing && !pairingExpired(existing)) return json({ error: "pair already exists" }, 409);
    const requestedExpiry = typeof input.expiresAt === "number" ? input.expiresAt : undefined;
    const ttlMs = requestedExpiry ? Math.max(1_000, Math.min(60 * 60 * 1000, requestedExpiry - Date.now())) : undefined;
    const requestedDeviceExpiry = typeof input.deviceExpiresAt === "number" && input.deviceExpiresAt > Date.now()
      ? Math.min(input.deviceExpiresAt, Date.now() + 365 * 24 * 60 * 60 * 1000)
      : undefined;
    const state = createPairState({
      hostPublicKey: input.hostPublicKey,
      hostTokenHash: input.hostTokenHash,
      ttlMs,
      ...(requestedDeviceExpiry ? { deviceExpiresAt: requestedDeviceExpiry } : {}),
    });
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(state.expiresAt);
    return json({ pairId, state: state.phase, expiresAt: state.expiresAt });
  }

  private async pairStatus(request: Request): Promise<Response> {
    const state = await this.ctx.storage.get<PairState>("state");
    if (!state) return json({ error: "pair not found" }, 404);
    const token = bearerToken(request);
    const hostHash = token ? await hashToken(token) : "";
    if (!token || !constantTimeTextEqual(state.hostTokenHash, hostHash)) return json({ error: "unauthorized" }, 401);
    if (pairingExpired(state)) return json({ state: "expired", expiresAt: state.expiresAt }, 410);
    return json({
      state: state.phase,
      expiresAt: state.expiresAt,
      ...(state.guestPublicKey ? { guestPublicKey: state.guestPublicKey } : {}),
      ...(state.deviceName ? { deviceName: state.deviceName } : {}),
      ...(state.clientDeviceId ? { clientDeviceId: state.clientDeviceId } : {}),
      ...(state.previousPairId ? { previousPairId: state.previousPairId } : {}),
      ...(state.deviceExpiresAt ? { deviceExpiresAt: state.deviceExpiresAt } : {}),
      ...(state.pairedAt ? { pairedAt: state.pairedAt } : {}),
    });
  }

  private async claimPair(request: Request): Promise<Response> {
    const pairId = request.headers.get("x-pair-id") ?? "";
    const input = await request.json<{
      guestPublicKey?: unknown;
      deviceName?: unknown;
      clientDeviceId?: unknown;
      previousPairId?: unknown;
    }>().catch(() => null);
    if (!input) return json({ error: "invalid JSON" }, 400);
    if (!validPublicKey(input.guestPublicKey)) return json({ error: "invalid guest public key" }, 400);
    const guestToken = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
    const guestTokenHash = await hashToken(guestToken);
    const state = await this.ctx.storage.get<PairState>("state");
    const result = claimPair(state, {
      guestPublicKey: input.guestPublicKey,
      guestTokenHash,
      deviceName: typeof input.deviceName === "string" ? input.deviceName.trim() || "手机" : "手机",
      ...(validOpaqueId(input.clientDeviceId) ? { clientDeviceId: input.clientDeviceId } : {}),
      ...(validOpaqueId(input.previousPairId) ? { previousPairId: input.previousPairId } : {}),
    });
    if (!result.ok) return json({ error: result.error }, result.status);
    await this.ctx.storage.put("state", result.state);
    if (result.state.deviceExpiresAt) await this.ctx.storage.setAlarm(result.state.deviceExpiresAt);
    else await this.ctx.storage.deleteAlarm();
    const cookieName = `asterdesk_relay_${pairId}`;
    const maxAge = result.state.deviceExpiresAt
      ? Math.max(1, Math.floor((result.state.deviceExpiresAt - Date.now()) / 1000))
      : 31536000;
    const cookie = `${cookieName}=${encodeURIComponent(guestToken)}; Path=/v1/pair/${encodeURIComponent(pairId)}; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
    return json({ pairId, state: "paired" }, 200, { "set-cookie": cookie });
  }

  private async handleConnect(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("websocket upgrade required", { status: 426 });
    }
    const pairId = request.headers.get("x-pair-id") ?? "";
    const role: PairRole = bearerToken(request) ? "host" : "guest";
    const token = role === "host" ? bearerToken(request) : cookieToken(request, `asterdesk_relay_${pairId}`);
    const state = await this.ctx.storage.get<PairState>("state");
    if (!(await tokenValid(state, role, token))) {
      const sockets = new WebSocketPair();
      const client = sockets[0];
      const server = sockets[1];
      server.accept();
      server.close(1008, "unauthorized");
      return new Response(null, { status: 101, webSocket: client });
    }

    for (const stale of this.ctx.getWebSockets(role)) {
      try {
        stale.close(1000, "replaced");
      } catch {
        // The runtime may already have discarded a half-open socket.
      }
    }
    const sockets = new WebSocketPair();
    const client = sockets[0];
    const server = sockets[1];
    this.ctx.acceptWebSocket(server, [role]);
    const otherRole: PairRole = role === "host" ? "guest" : "host";
    this.broadcast(otherRole, { relay: RELAY_PROTOCOL, type: "peer.joined" });
    server.send(JSON.stringify({
      relay: RELAY_PROTOCOL,
      type: this.ctx.getWebSockets(otherRole).length > 0 ? "peer.online" : "peer.offline",
    }));
    return new Response(null, { status: 101, webSocket: client });
  }

  private async deletePair(request: Request): Promise<Response> {
    const pairId = request.headers.get("x-pair-id") ?? "";
    const state = await this.ctx.storage.get<PairState>("state");
    const hostToken = bearerToken(request);
    const guestToken = cookieToken(request, `asterdesk_relay_${pairId}`);
    const authorized = (hostToken && await tokenValid(state, "host", hostToken)) ||
      (guestToken && await tokenValid(state, "guest", guestToken));
    if (!authorized) return json({ error: "unauthorized" }, 401);
    this.broadcastAll({ relay: RELAY_PROTOCOL, type: "pair.revoked" });
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.close(1008, "revoked");
      } catch {
        // Already closed.
      }
    }
    await this.ctx.storage.deleteAll();
    return json({ ok: true });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const size = typeof message === "string" ? new TextEncoder().encode(message).byteLength : message.byteLength;
    if (size > MAX_FRAME_BYTES) {
      socket.close(1009, "frame too large");
      return;
    }
    const role: PairRole = this.ctx.getTags(socket).includes("host") ? "host" : "guest";
    for (const peer of this.ctx.getWebSockets(role === "host" ? "guest" : "host")) {
      try {
        peer.send(message);
      } catch {
        // Peer closure is reported separately by the hibernation callback.
      }
    }
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    const role: PairRole = this.ctx.getTags(socket).includes("host") ? "host" : "guest";
    if (this.ctx.getWebSockets(role).some((candidate) => candidate !== socket)) return;
    this.broadcast(role === "host" ? "guest" : "host", { relay: RELAY_PROTOCOL, type: "peer.left" });
  }

  async alarm(): Promise<void> {
    const rate = await this.ctx.storage.get<{ startedAt: number }>("rate");
    if (rate) {
      await this.ctx.storage.deleteAll();
      return;
    }
    const state = await this.ctx.storage.get<PairState>("state");
    if (!state) return;
    const expired = state.phase === "pending"
      ? state.expiresAt <= Date.now()
      : state.deviceExpiresAt !== undefined && state.deviceExpiresAt <= Date.now();
    if (!expired) return;
    this.broadcastAll({ relay: RELAY_PROTOCOL, type: state.phase === "pending" ? "pair.expired" : "pair.revoked" });
    for (const socket of this.ctx.getWebSockets()) socket.close(1008, "pairing expired");
    await this.ctx.storage.deleteAll();
  }

  private broadcast(role: PairRole, value: unknown): void {
    const frame = JSON.stringify(value);
    for (const socket of this.ctx.getWebSockets(role)) {
      try {
        socket.send(frame);
      } catch {
        // Best-effort presence update.
      }
    }
  }

  private broadcastAll(value: unknown): void {
    const frame = JSON.stringify(value);
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(frame);
      } catch {
        // Best-effort revocation update.
      }
    }
  }
}
