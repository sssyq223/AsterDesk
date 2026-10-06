import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { DeviceTokenAuthenticator, MemoryCredentialStore, RacpServer, type ConnectionAuth, type ServerConnectionTransport } from "@asterdesk/racp";
import { APP_VERSION, type RacpRole, type RelayRemoteIssuePairingRequest } from "@asterdesk/shared";
import { WebSocket, type RawData } from "ws";

import type { AgentHostBridge } from "./agent-host-bridge";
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

export type RelayRemotePairing = { pairId: string; url: string; expiresAt: string; deviceExpiresAt?: string; roles: RacpRole[] };
export type RelayRemoteStatus = {
  configured: boolean;
  relayUrl?: string;
  connected: boolean;
  pairing?: RelayRemotePairing;
  devices: Array<{ deviceId: string; label: string; roles: RacpRole[]; createdAt: string; lastSeenAt?: string; expiresAt?: string }>;
};

export type RelayRemoteService = {
  status(): Promise<RelayRemoteStatus>;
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
  let stopped = false;

  const server = new RacpServer({
    agentHost: options.bridge.agentHost,
    operations: bridgeOperations(options.bridge, async (pairId) => revokeDevice(pairId)),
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

  const connectPair = async (pair: RelayPair, secret: RelaySecret) => {
    if (stopped || !state.relayUrl || !secret.contentKey || sockets.has(pair.pairId)) return;
    if (pair.deviceExpiresAt && Date.parse(pair.deviceExpiresAt) <= Date.now()) {
      await revokeDevice(pair.pairId);
      return;
    }
    const key = Buffer.from(secret.contentKey, "base64url");
    const socket = new WebSocket(wsUrl(state.relayUrl, pair.pairId), { headers: { authorization: `Bearer ${secret.hostToken}` } });
    sockets.set(pair.pairId, socket);
    socket.once("open", () => {
      pair.lastSeenAt = new Date().toISOString();
      void persistPair(pair, secret);
      let onMessage: (frame: string, byteLength: number) => void = () => undefined;
      let onClose: () => void = () => undefined;
      const transport: ServerConnectionTransport = {
        send: (frame) => socket.send(encryptRelayFrame(key, frame)),
        close: (code, reason) => socket.close(code, reason),
        onMessage: (handler) => { onMessage = handler; },
        onClose: (handler) => { onClose = handler; },
      };
      socket.on("message", (data: RawData) => {
        try {
          const raw = typeof data === "string" ? data : data.toString("utf8");
          const frame = decryptRelayFrame(key, raw);
          if (frame !== null) onMessage(frame, Buffer.byteLength(frame));
        } catch (error) {
          options.log("warn", "relay encrypted frame rejected", { pairId: pair.pairId, error: String(error) });
        }
      });
      socket.once("close", () => onClose());
      const auth: ConnectionAuth = {
        kind: "device",
        principal: { subject: pair.pairId, roles: pair.roles, pairedDevice: true, connectionId: pair.pairId },
        device: { deviceId: pair.pairId, label: pair.label, roles: pair.roles, tokenHash: "", createdAt: pair.createdAt, lastSeenAt: pair.lastSeenAt },
      };
      server.accept(auth, transport);
    });
    socket.once("error", (error) => options.log("warn", "relay websocket failed", { pairId: pair.pairId, error: String(error) }));
    socket.once("close", () => {
      sockets.delete(pair.pairId);
      if (!stopped && state.pairs.some((item) => item.pairId === pair.pairId)) {
        const timer = setTimeout(() => void connectPair(pair, secret), 2_000);
        timer.unref?.();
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
    await fetch(new URL(`/v1/pair/${encodeURIComponent(pairId)}`, state.relayUrl), {
      method: "DELETE",
      headers: { authorization: `Bearer ${secret.hostToken}` },
    }).catch(() => undefined);
    pollers.get(pairId) && clearInterval(pollers.get(pairId));
    pollers.delete(pairId);
    sockets.get(pairId)?.close(1008, "revoked");
    sockets.delete(pairId);
    state.pairs = state.pairs.filter((item) => item.pairId !== pairId);
    await store.save();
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

  const currentStatus = (): RelayRemoteStatus => {
    const devices = state.pairs.filter((pair) => pair.pairedAt && (!pair.deviceExpiresAt || Date.parse(pair.deviceExpiresAt) > Date.now())).map((pair) => ({
      deviceId: pair.pairId, label: pair.label, roles: pair.roles, createdAt: pair.createdAt, lastSeenAt: pair.lastSeenAt, expiresAt: pair.deviceExpiresAt,
    }));
    const pending = [...state.pairs].reverse().find((pair) => !pair.pairedAt && (!pair.expiresAt || Date.parse(pair.expiresAt) > Date.now()));
    return {
      configured: Boolean(state.relayUrl), relayUrl: state.relayUrl || undefined, connected: sockets.size > 0, devices,
      pairing: pending && state.relayUrl ? {
        pairId: pending.pairId,
        url: `${state.relayUrl}/#pair=${encodeURIComponent(pending.pairId)}&pk=${encodeURIComponent(pending.publicKey)}`,
        expiresAt: pending.expiresAt!,
        deviceExpiresAt: pending.deviceExpiresAt,
        roles: pending.roles,
      } : undefined,
    };
  };

  return {
    async status() { return currentStatus(); },
    async configure(relayUrl) {
      const nextRelayUrl = normalizeRelayUrl(relayUrl);
      const health = await fetch(new URL("/health", nextRelayUrl), { signal: AbortSignal.timeout(10_000) });
      const healthBody = health.ok ? await health.json().catch(() => null) as { service?: string } | null : null;
      if (!health.ok || healthBody?.service !== "asterdesk-relay") {
        throw new Error("Relay health check failed");
      }
      if (nextRelayUrl !== state.relayUrl) {
        for (const pair of [...state.pairs]) await revokeDevice(pair.pairId);
      }
      state.relayUrl = nextRelayUrl;
      await store.save();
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
      for (const timer of pollers.values()) clearInterval(timer);
      pollers.clear();
      for (const socket of sockets.values()) socket.close(1001, "desktop stopping");
      sockets.clear();
      server.close();
    },
  };
}
