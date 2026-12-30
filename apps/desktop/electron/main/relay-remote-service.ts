import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { DeviceTokenAuthenticator, MemoryCredentialStore, RacpServer, type ConnectionAuth, type ServerConnectionTransport } from "@asterdesk/racp";
import {
  APP_VERSION,
  type RacpRole,
  type RelayRemoteIssuePairingRequest,
  type RelayRemotePairing,
  type RelayRemoteStatus,
} from "@asterdesk/shared";
import { WebSocket, type RawData } from "ws";

import type { AgentHostBridge } from "./agent-host-bridge";
import { readRelayPeerEvent, relayReconnectDelayMs } from "./relay-diagnostics";
import { decryptRelayFrame, deriveRelayKey, encryptRelayFrame, createRelayKeyPair } from "./relay-e2ee";
import { bridgeOperations } from "./remote-racp-host";
import type { EncryptionPort } from "./remote/remote-host-registry";

type Log = (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
const DEFAULT_RELAY_URL = "https://asterdesk-relay.asterdesk-relay.workers.dev";

type RelaySecret = { hostToken: string; privateKey?: string; contentKey?: string };
type RelayPair = {
  pairId: string;
  publicKey: string;
  label: string;
  roles: RacpRole[];
  createdAt: string;
  expiresAt?: string;
  pairedAt?: string;
  lastSeenAt?: string;
  clientDeviceId?: string;
  deviceExpiresAt?: string;
  encryptedSecret: string;
};
type RelayFile = { version: 1; relayUrl: string; pairs: RelayPair[] };

export type RelayRemoteService = {
  status(): Promise<RelayRemoteStatus>;
  diagnose(): Promise<RelayRemoteStatus>;
  configure(relayUrl: string): Promise<RelayRemoteStatus>;
  issuePairing(input: RelayRemoteIssuePairingRequest): Promise<RelayRemotePairing>;
  revokeDevice(pairId: string): Promise<boolean>;
  stop(): Promise<void>;
};

function normalizeRelayUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new Error("Relay URL must use HTTPS");
  }
  return url.origin;
}

class RelayStore {
  private readonly path: string;
  private state: RelayFile | null = null;

  constructor(dataDir: string, private readonly encryption: EncryptionPort) {
    this.path = join(dataDir, "relay-remote", "state.json");
  }

  async load(): Promise<RelayFile> {
    if (this.state) return this.state;
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as RelayFile;
      this.state = parsed.version === 1 ? parsed : { version: 1, relayUrl: "", pairs: [] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.state = { version: 1, relayUrl: "", pairs: [] };
    }
    return this.state;
  }

  secret(pair: RelayPair): RelaySecret {
    if (!this.encryption.isAvailable()) throw new Error("OS secure storage is unavailable");
    return JSON.parse(this.encryption.decryptString(Buffer.from(pair.encryptedSecret, "base64"))) as RelaySecret;
  }

  seal(secret: RelaySecret): string {
    if (!this.encryption.isAvailable()) throw new Error("OS secure storage is unavailable");
    return this.encryption.encryptString(JSON.stringify(secret)).toString("base64");
  }

  async save(): Promise<void> {
    const state = await this.load();
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temp, this.path);
  }
}

function wsUrl(relayUrl: string, pairId: string): string {
  const url = new URL(`/v1/pair/${encodeURIComponent(pairId)}/ws`, relayUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export async function startRelayRemoteService(options: {
  dataDir: string;
  bridge: AgentHostBridge;
  encryption: EncryptionPort;
  log: Log;
}): Promise<RelayRemoteService> {
  const store = new RelayStore(options.dataDir, options.encryption);
  const state = await store.load();
  if (!state.relayUrl) {
    state.relayUrl = process.env.ASTERDESK_RELAY_URL?.trim() || DEFAULT_RELAY_URL;
    await store.save();
  }
  const sockets = new Map<string, WebSocket>();
  const pollers = new Map<string, ReturnType<typeof setInterval>>();
  const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const reconnectAttempts = new Map<string, number>();
  const mobilePresence = new Map<string, boolean>();
  let workerReachable: boolean | undefined;
  let healthCheckedAt: string | undefined;
  let healthLatencyMs: number | undefined;
  let lastConnectedAt: string | undefined;
  let lastDisconnectedAt: string | undefined;
  let lastError: string | undefined;
  let lastErrorAt: string | undefined;
  let stopped = false;

  const rememberError = (error: unknown) => {
    lastError = error instanceof Error ? error.message : String(error);
    lastErrorAt = new Date().toISOString();
  };

  const checkHealth = async (relayUrl = state.relayUrl): Promise<boolean> => {
    if (!relayUrl) {
      workerReachable = undefined;
      healthCheckedAt = undefined;
      healthLatencyMs = undefined;
      return false;
    }
    const startedAt = Date.now();
    healthCheckedAt = new Date(startedAt).toISOString();
    try {
      const health = await fetch(new URL("/health", relayUrl), { signal: AbortSignal.timeout(10_000) });
      const healthBody = health.ok ? await health.json().catch(() => null) as { service?: string } | null : null;
      if (!health.ok || healthBody?.service !== "asterdesk-relay") throw new Error(`Relay health check failed (${health.status})`);
      workerReachable = true;
      healthLatencyMs = Date.now() - startedAt;
      return true;
    } catch (error) {
      workerReachable = false;
      healthLatencyMs = Date.now() - startedAt;
      rememberError(error);
      return false;
    }
  };

  const server = new RacpServer({
    agentHost: options.bridge.agentHost,
    operations: bridgeOperations(options.bridge, async (pairId) => revokeDevice(pairId), options.dataDir),
    authenticator: new DeviceTokenAuthenticator(new MemoryCredentialStore()),
    hostId: "asterdesk-relay-host",
    serverName: "asterdesk-desktop-relay",
    serverVersion: APP_VERSION,
    log: options.log,
  });

  const persistPair = async (pair: RelayPair, secret: RelaySecret) => {
    pair.encryptedSecret = store.seal(secret);
    state.pairs = [...state.pairs.filter((item) => item.pairId !== pair.pairId), pair];
    await store.save();
  };

  let connectPair: (pair: RelayPair, secret: RelaySecret) => Promise<void>;

  const scheduleReconnect = (pair: RelayPair, secret: RelaySecret) => {
    if (stopped || reconnectTimers.has(pair.pairId) || !state.pairs.some((item) => item.pairId === pair.pairId)) return;
    const attempt = (reconnectAttempts.get(pair.pairId) ?? 0) + 1;
    reconnectAttempts.set(pair.pairId, attempt);
    const timer = setTimeout(() => {
      reconnectTimers.delete(pair.pairId);
      void connectPair(pair, secret).catch((error) => {
        rememberError(error);
        scheduleReconnect(pair, secret);
      });
    }, relayReconnectDelayMs(attempt));
    timer.unref?.();
    reconnectTimers.set(pair.pairId, timer);
  };

  connectPair = async (pair: RelayPair, secret: RelaySecret) => {
    if (stopped || !state.relayUrl || !secret.contentKey || sockets.has(pair.pairId)) return;
    if (pair.deviceExpiresAt && Date.parse(pair.deviceExpiresAt) <= Date.now()) {
      await revokeDevice(pair.pairId);
      return;
    }
    const key = Buffer.from(secret.contentKey, "base64url");
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl(state.relayUrl, pair.pairId), { headers: { authorization: `Bearer ${secret.hostToken}` } });
    } catch (error) {
      rememberError(error);
      scheduleReconnect(pair, secret);
      return;
    }
    sockets.set(pair.pairId, socket);
    socket.once("open", () => {
      if (stopped || sockets.get(pair.pairId) !== socket) return;
      const connectedAt = new Date().toISOString();
      pair.lastSeenAt = connectedAt;
      lastConnectedAt = connectedAt;
      workerReachable = true;
      healthCheckedAt = connectedAt;
      reconnectAttempts.delete(pair.pairId);
      lastError = undefined;
      lastErrorAt = undefined;
      void persistPair(pair, secret);
      let onMessage: (frame: string, byteLength: number) => void = () => undefined;
      let onClose: () => void = () => undefined;
      let sessionGeneration = 0;
      let sessionActive = false;
      const endSession = () => {
        sessionGeneration += 1;
        sessionActive = false;
        const close = onClose;
        onMessage = () => undefined;
        onClose = () => undefined;
        close();
      };
      const startSession = () => {
        if (sessionActive) return;
        sessionActive = true;
        const generation = ++sessionGeneration;
        const isCurrent = () => sessionActive && generation === sessionGeneration;
        const transport: ServerConnectionTransport = {
          send: (frame) => { if (isCurrent()) socket.send(encryptRelayFrame(key, frame)); },
          close: (code, reason) => { if (isCurrent()) socket.close(code, reason); },
          onMessage: (handler) => { if (isCurrent()) onMessage = handler; },
          onClose: (handler) => { if (isCurrent()) onClose = handler; },
        };
        const auth: ConnectionAuth = {
          kind: "device",
          principal: { subject: pair.pairId, roles: pair.roles, pairedDevice: true, connectionId: pair.pairId },
          device: { deviceId: pair.pairId, label: pair.label, roles: pair.roles, tokenHash: "", createdAt: pair.createdAt, lastSeenAt: pair.lastSeenAt },
        };
        server.accept(auth, transport);
      };
      socket.on("message", (data: RawData) => {
        if (stopped || sockets.get(pair.pairId) !== socket) return;
        try {
          const raw = typeof data === "string" ? data : data.toString("utf8");
          const peerEvent = readRelayPeerEvent(raw);
          if (peerEvent) {
            mobilePresence.set(pair.pairId, peerEvent === "online");
            if (peerEvent !== "online") endSession();
            if (peerEvent === "revoked") void revokeDevice(pair.pairId).catch(rememberError);
            return;
          }
          const frame = decryptRelayFrame(key, raw);
          if (frame !== null) {
            startSession();
            onMessage(frame, Buffer.byteLength(frame));
          }
        } catch (error) {
          options.log("warn", "relay encrypted frame rejected", { pairId: pair.pairId, error: String(error) });
        }
      });
      socket.once("close", endSession);
    });
    socket.once("error", (error) => {
      if (stopped || sockets.get(pair.pairId) !== socket) return;
      rememberError(error);
      options.log("warn", "relay websocket failed", { pairId: pair.pairId, error: String(error) });
    });
    socket.once("close", () => {
      if (sockets.get(pair.pairId) !== socket) return;
      sockets.delete(pair.pairId);
      mobilePresence.set(pair.pairId, false);
      lastDisconnectedAt = new Date().toISOString();
      if (!stopped && state.pairs.some((item) => item.pairId === pair.pairId)) {
        scheduleReconnect(pair, secret);
      }
    });
  };

  const pollPair = (pair: RelayPair, secret: RelaySecret) => {
    if (pollers.has(pair.pairId) || !state.relayUrl) return;
    const poll = async () => {
      try {
        const response = await fetch(new URL(`/v1/pair/${encodeURIComponent(pair.pairId)}/status`, state.relayUrl), {
          headers: { authorization: `Bearer ${secret.hostToken}` },
        });
        workerReachable = true;
        healthCheckedAt = new Date().toISOString();
        if (response.status === 410) {
          const timer = pollers.get(pair.pairId);
          if (timer) clearInterval(timer);
          pollers.delete(pair.pairId);
          return;
        }
        if (!response.ok) return;
        const result = await response.json() as {
          state?: string;
          guestPublicKey?: string;
          deviceName?: string;
          clientDeviceId?: string;
          previousPairId?: string;
          deviceExpiresAt?: number;
          pairedAt?: string;
        };
        if (result.state !== "paired" || !result.guestPublicKey || !secret.privateKey) return;
        secret.contentKey = deriveRelayKey(secret.privateKey, result.guestPublicKey, pair.pairId).toString("base64url");
        delete secret.privateKey;
        pair.label = result.deviceName?.trim() || pair.label;
        pair.clientDeviceId = result.clientDeviceId;
        pair.deviceExpiresAt = typeof result.deviceExpiresAt === "number"
          ? new Date(result.deviceExpiresAt).toISOString()
          : pair.deviceExpiresAt;
        pair.pairedAt = result.pairedAt || new Date().toISOString();
        const replacedPairIds = state.pairs
          .filter((item) => item.pairId !== pair.pairId && (
            item.pairId === result.previousPairId ||
            Boolean(pair.clientDeviceId && item.clientDeviceId === pair.clientDeviceId)
          ))
          .map((item) => item.pairId);
        for (const replacedPairId of replacedPairIds) await revokeDevice(replacedPairId);
        await persistPair(pair, secret);
        clearInterval(pollers.get(pair.pairId));
        pollers.delete(pair.pairId);
        await connectPair(pair, secret);
      } catch (error) {
        rememberError(error);
        options.log("warn", "relay pairing status failed", { pairId: pair.pairId, error: String(error) });
      }
    };
    const timer = setInterval(() => void poll(), 1_500);
    timer.unref?.();
    pollers.set(pair.pairId, timer);
    void poll();
  };

  async function revokeDevice(pairId: string): Promise<boolean> {
    const pair = state.pairs.find((item) => item.pairId === pairId);
    if (!pair || !state.relayUrl) return false;
    const secret = store.secret(pair);
    const relayUrl = state.relayUrl;
    pollers.get(pairId) && clearInterval(pollers.get(pairId));
    pollers.delete(pairId);
    reconnectTimers.get(pairId) && clearTimeout(reconnectTimers.get(pairId));
    reconnectTimers.delete(pairId);
    reconnectAttempts.delete(pairId);
    mobilePresence.delete(pairId);
    state.pairs = state.pairs.filter((item) => item.pairId !== pairId);
    sockets.get(pairId)?.close(1008, "revoked");
    sockets.delete(pairId);
    await store.save();
    await fetch(new URL(`/v1/pair/${encodeURIComponent(pairId)}`, relayUrl), {
      method: "DELETE",
      headers: { authorization: `Bearer ${secret.hostToken}` },
    }).catch(() => undefined);
    return true;
  }

  for (const pair of state.pairs) {
    try {
      if (pair.deviceExpiresAt && Date.parse(pair.deviceExpiresAt) <= Date.now()) {
        await revokeDevice(pair.pairId);
        continue;
      }
      const secret = store.secret(pair);
      if (secret.contentKey) void connectPair(pair, secret);
      else pollPair(pair, secret);
    } catch (error) {
      options.log("warn", "relay pair could not be restored", { pairId: pair.pairId, error: String(error) });
    }
  }

  const ensurePairConnections = async (force = false) => {
    for (const pair of state.pairs) {
      try {
        const secret = store.secret(pair);
        if (!secret.contentKey) {
          pollPair(pair, secret);
          continue;
        }
        const socket = sockets.get(pair.pairId);
        if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) continue;
        if (socket) sockets.delete(pair.pairId);
        if (force) {
          const timer = reconnectTimers.get(pair.pairId);
          if (timer) clearTimeout(timer);
          reconnectTimers.delete(pair.pairId);
        }
        if (force || !reconnectTimers.has(pair.pairId)) await connectPair(pair, secret);
      } catch (error) {
        rememberError(error);
        options.log("warn", "relay connection recovery failed", { pairId: pair.pairId, error: String(error) });
      }
    }
  };

  const currentStatus = (): RelayRemoteStatus => {
    const devices = state.pairs.filter((pair) => pair.pairedAt && (!pair.deviceExpiresAt || Date.parse(pair.deviceExpiresAt) > Date.now())).map((pair) => ({
      deviceId: pair.pairId, label: pair.label, roles: pair.roles, createdAt: pair.createdAt, lastSeenAt: pair.lastSeenAt, expiresAt: pair.deviceExpiresAt,
    }));
    const pending = [...state.pairs].reverse().find((pair) => !pair.pairedAt && (!pair.expiresAt || Date.parse(pair.expiresAt) > Date.now()));
    const activeDesktopConnections = [...sockets.values()].filter((socket) => socket.readyState === WebSocket.OPEN).length;
    const activeMobileConnections = [...mobilePresence.values()].filter(Boolean).length;
    const reconnectAttempt = Math.max(0, ...reconnectAttempts.values());
    return {
      configured: Boolean(state.relayUrl), relayUrl: state.relayUrl || undefined, connected: activeMobileConnections > 0, devices,
      diagnostics: {
        workerReachable,
        checkedAt: healthCheckedAt,
        latencyMs: healthLatencyMs,
        desktopConnected: activeDesktopConnections > 0,
        mobileConnected: activeMobileConnections > 0,
        activeDesktopConnections,
        activeMobileConnections,
        reconnecting: reconnectTimers.size > 0 || reconnectAttempt > 0,
        reconnectAttempt,
        lastConnectedAt,
        lastDisconnectedAt,
        lastError,
        lastErrorAt,
      },
      pairing: pending && state.relayUrl ? {
        pairId: pending.pairId,
        url: `${state.relayUrl}/#pair=${encodeURIComponent(pending.pairId)}&pk=${encodeURIComponent(pending.publicKey)}`,
        expiresAt: pending.expiresAt!,
        deviceExpiresAt: pending.deviceExpiresAt,
        roles: pending.roles,
      } : undefined,
    };
  };

  const runDiagnostics = async (forceReconnect = false): Promise<RelayRemoteStatus> => {
    const reachable = await checkHealth();
    if (reachable) await ensurePairConnections(forceReconnect);
    return currentStatus();
  };

  const healthTimer = setInterval(() => void runDiagnostics(), 30_000);
  healthTimer.unref?.();
  void runDiagnostics();

  return {
    async status() { return currentStatus(); },
    async diagnose() { return runDiagnostics(true); },
    async configure(relayUrl) {
      const nextRelayUrl = normalizeRelayUrl(relayUrl);
      if (!(await checkHealth(nextRelayUrl))) throw new Error(lastError || "Relay health check failed");
      if (nextRelayUrl !== state.relayUrl) {
        for (const pair of [...state.pairs]) await revokeDevice(pair.pairId);
      }
      state.relayUrl = nextRelayUrl;
      await store.save();
      await ensurePairConnections(true);
      return currentStatus();
    },
    async issuePairing(input) {
      if (!state.relayUrl) throw new Error("Configure a Relay URL first");
      const keys = createRelayKeyPair();
      const now = Date.now();
      const requestedPairingExpiry = now + input.pairingLifetimeMs;
      const deviceExpiresAt = input.deviceLifetimeMs === null ? undefined : new Date(now + input.deviceLifetimeMs).toISOString();
      const response = await fetch(new URL("/v1/pair/request", state.relayUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostPublicKey: keys.publicKey,
          expiresAt: requestedPairingExpiry,
          ...(deviceExpiresAt ? { deviceExpiresAt: Date.parse(deviceExpiresAt) } : {}),
        }),
      });
      if (!response.ok) throw new Error(`Relay pairing failed (${response.status})`);
      const result = await response.json() as { pairId: string; hostToken: string; expiresAt: number };
      const pair: RelayPair = {
        pairId: result.pairId,
        publicKey: keys.publicKey,
        label: "手机",
        roles: input.roles,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(result.expiresAt).toISOString(),
        ...(deviceExpiresAt ? { deviceExpiresAt } : {}),
        encryptedSecret: "",
      };
      const secret: RelaySecret = { hostToken: result.hostToken, privateKey: keys.privateKey };
      await persistPair(pair, secret);
      pollPair(pair, secret);
      return {
        pairId: pair.pairId,
        url: `${state.relayUrl}/#pair=${encodeURIComponent(pair.pairId)}&pk=${encodeURIComponent(keys.publicKey)}`,
        expiresAt: pair.expiresAt!,
        deviceExpiresAt: pair.deviceExpiresAt,
        roles: input.roles,
      };
    },
    revokeDevice,
    async stop() {
      stopped = true;
      clearInterval(healthTimer);
      for (const timer of pollers.values()) clearInterval(timer);
      pollers.clear();
      for (const timer of reconnectTimers.values()) clearTimeout(timer);
      reconnectTimers.clear();
      reconnectAttempts.clear();
      mobilePresence.clear();
      for (const socket of sockets.values()) socket.close(1001, "desktop stopping");
      sockets.clear();
      server.close();
    },
  };
}
