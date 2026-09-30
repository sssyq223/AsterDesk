import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { createHostOperations, type HostRpc } from "@asterdesk/host-runtime";
import { DeviceTokenAuthenticator, RacpServer, bindRacpWebSocket, cookieToken, type WsBinding } from "@asterdesk/racp";
import {
  APP_VERSION,
  RACP_DEFAULT_LIMITS,
  RACP_WS_SUBPROTOCOL,
  type AppSettings,
  type ModelBinding,
  type PromptEnhancementRequest,
  type PromptEnhancementResponse,
  type RacpModelSummary,
  type RacpRole,
} from "@asterdesk/shared";
import type { AgentHostBridge } from "./agent-host-bridge";
import { LanCredentialStore, loadOrCreateLanHostId } from "./lan-remote-credentials";
import { LanRemoteAttachmentStore } from "./lan-remote-attachments";
import { mobileClientHtml } from "./lan-remote-mobile-client";
import { listReadyPluginModels } from "./plugin-agent-complete";

const COOKIE_NAME = "asterdesk_device";
const PAIRING_LIFETIME_MS = 10 * 60 * 1000;
const MOBILE_CLIENT = mobileClientHtml({ appVersion: APP_VERSION, subprotocol: RACP_WS_SUBPROTOCOL });
const MOBILE_FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M11.5 29.5C1.4 42.8 5.7 52.6 19 54.6c14.4 2.2 35.5-8.4 39.6-20.8 3-9.1-2.5-15.7-10.5-15.5-7.6.2-17.5 4-25.3 9.1" fill="none" stroke="#171717" stroke-width="2.8" stroke-linecap="round"/><path d="M32 5c4.2 0 5.1 14.5 10.1 19.5S61 30.1 61 32s-13.9 2.5-18.9 7.5S36.2 59 32 59s-5.1-14.5-10.1-19.5S3 33.9 3 32s13.9-2.5 18.9-7.5S27.8 5 32 5Z" fill="#171717"/><circle cx="51.5" cy="18.9" r="4.4" fill="#171717"/></svg>`;

type Log = (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;

export type LanRemoteServer = {
  address: { host: string; port: number };
  addresses: string[];
  pairing: { token: string; expiresAt?: string; deviceExpiresAt?: string; url: string; roles?: RacpRole[] };
  issuePairing(options?: {
    pairingLifetimeMs: number | null;
    deviceLifetimeMs: number | null;
    roles?: RacpRole[];
  }): Promise<{ token: string; expiresAt?: string; deviceExpiresAt?: string; url: string }>;
  listDevices(): Promise<Array<{ deviceId: string; label: string; roles: RacpRole[]; createdAt: string; lastSeenAt?: string; expiresAt?: string; revokedAt?: string }>>;
  revokeDevice(deviceId: string): Promise<boolean>;
  stop(): Promise<void>;
};

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.end(body);
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > 16 * 1024) throw new Error("request body too large");
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function binaryBody(request: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}

type ListedProvider = {
  id: string;
  name: string;
  oauthAccountLabel?: string;
  enabled?: boolean;
  hasSecret?: boolean;
  hasOauth?: boolean;
  authKind?: string;
  supportsReasoning?: boolean;
  supportsVision?: boolean;
  supportedThinkingLevels?: ModelBinding["thinkingLevels"];
  defaultModelId?: string;
  contextWindow?: number;
  models?: ModelBinding[];
};

async function listRemoteModels(bridge: AgentHostBridge): Promise<RacpModelSummary[]> {
  const host = bridge.getHost();
  if (!host) return [];
  const [{ providers = [] }, settings] = await Promise.all([
    host.call<{ providers: ListedProvider[] }>("providers.list", { includeDisabled: false }),
    host.call<AppSettings>("settings.get"),
  ]);
  return listReadyPluginModels(providers, settings).map((model) => {
    const provider = providers.find((item) => item.id === model.providerId);
    const binding = provider?.models?.find((item) => item.id === model.modelId);
    return {
      providerId: model.providerId,
      providerName: provider?.oauthAccountLabel?.trim() || model.providerName,
      modelId: model.modelId,
      label: binding?.alias?.trim() || model.modelId,
      contextWindow: binding?.contextWindow || provider?.contextWindow || 128_000,
      supportsVision: binding?.supportsImages ?? provider?.supportsVision ?? false,
      supportsReasoning: model.supportsReasoning,
      thinkingLevels: [...model.thinkingLevels],
      isDefault: model.isDefault === true,
    };
  });
}

function bridgeOperations(bridge: AgentHostBridge, revokeDevice: (deviceId: string) => Promise<boolean>) {
  return createHostOperations({
    getHost: bridge.getHost as () => HostRpc | null,
    runtime: {
      isBusy: bridge.isSessionBusy ?? (() => false),
      compact: (sessionId) => bridge.invoke(bridge.channels.agentCompact, [{ sessionId }]) as Promise<{ accepted: boolean }>,
    },
    removeProjectPath: (path) => bridge.invoke(bridge.channels.projectRemove, [{ path }]) as Promise<{ removed?: boolean; sessionsRemoved?: number }>,
    revokeDevice,
  });
}

type LanAddressCandidate = { interfaceName: string; address: string };

const VIRTUAL_INTERFACE_PATTERN = /(wsl|hyper-v|vethernet|vmware|virtualbox|vbox|meta|wintun|tunnel|vpn|loopback|wi-fi direct|本地连接\*|蓝牙)/i;
const WIFI_INTERFACE_PATTERN = /(^|\b)(wlan|wi-?fi|wireless)(\b|$)/i;
const ETHERNET_INTERFACE_PATTERN = /(^|\b)(ethernet|以太网)(\b|$)/i;

function isPrivateIpv4(address: string): boolean {
  return address.startsWith("10.") || address.startsWith("192.168.") || /^172\.(1[6-9]|2\d|3[01])\./.test(address);
}

function preferredLanAddress(candidates: LanAddressCandidate[], fallback: string): string {
  const usable = candidates.filter((candidate) => isPrivateIpv4(candidate.address) && !VIRTUAL_INTERFACE_PATTERN.test(candidate.interfaceName));
  const wifi = usable.find((candidate) => WIFI_INTERFACE_PATTERN.test(candidate.interfaceName));
  if (wifi) return wifi.address;
  const ethernet = usable.find((candidate) => ETHERNET_INTERFACE_PATTERN.test(candidate.interfaceName));
  return ethernet?.address ?? usable[0]?.address ?? candidates.find((candidate) => isPrivateIpv4(candidate.address))?.address ?? candidates[0]?.address ?? fallback;
}

/** Start the bundled LAN browser profile on the desktop's existing AgentHost. */
export async function startLanRemoteServer(options: { dataDir: string; bridge: AgentHostBridge; log: Log }): Promise<LanRemoteServer> {
  const store = new LanCredentialStore(options.dataDir);
  const authenticator = new DeviceTokenAuthenticator(store);
  const hostId = await loadOrCreateLanHostId(options.dataDir);
  const attachments = new LanRemoteAttachmentStore(options.dataDir, RACP_DEFAULT_LIMITS.maxAttachmentBytes);
  const operations = {
    ...bridgeOperations(options.bridge, (deviceId) => store.revokeDevice(deviceId, new Date().toISOString())),
    models: { list: () => listRemoteModels(options.bridge) },
    prompts: {
      enhance: (request: PromptEnhancementRequest) =>
        options.bridge.invoke(options.bridge.channels.promptEnhance, [request]) as Promise<PromptEnhancementResponse>,
    },
    attachments,
  };
  const server = new RacpServer({
    agentHost: options.bridge.agentHost,
    operations,
    authenticator,
    hostId,
    serverName: "asterdesk-desktop-lan",
    serverVersion: APP_VERSION,
    log: options.log,
  });
  const pairBrowser = async (request: IncomingMessage, tokenHash: string, label: string) => {
    const priorToken = cookieToken(request.headers.cookie, COOKIE_NAME);
    const priorAuth = await authenticator.authenticateToken(priorToken, "pairing-http-existing-device");
    const paired = await authenticator.pair(tokenHash, label);
    if (priorAuth?.kind === "device" && priorAuth.device.deviceId !== paired.deviceId) {
      await store.revokeDevice(priorAuth.device.deviceId, new Date().toISOString());
    }
    return paired;
  };
  let currentPairing: LanRemoteServer["pairing"] = { token: "", url: "", roles: ["owner"] };
  const host = process.env.ASTERDESK_LAN_REMOTE_HOST?.trim() || "0.0.0.0";
  const portValue = process.env.ASTERDESK_LAN_REMOTE_PORT?.trim();
  const port = portValue ? Number(portValue) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("ASTERDESK_LAN_REMOTE_PORT must be 0..65535");
  const binding: WsBinding = await bindRacpWebSocket({
    server,
    authenticator,
    host,
    port,
    allowNonLoopback: true,
    allowInsecureNonLoopback: true,
    cookieName: COOKIE_NAME,
    sameOriginOnly: true,
    handleHttpRequest: async (request, response) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (request.method === "GET" && url.pathname === "/") {
        const pairToken = url.searchParams.get("pair");
        if (pairToken) {
          try {
            const auth = await authenticator.authenticateToken(pairToken, "pairing-http");
            if (!auth || auth.kind !== "pairing") {
              const deviceCookie = request.headers.cookie ? cookieToken(request.headers.cookie, COOKIE_NAME) : null;
              const deviceAuth = await authenticator.authenticateToken(deviceCookie, "mobile-http");
              if (deviceAuth?.kind === "device") {
                response.statusCode = 200;
                response.setHeader("content-type", "text/html; charset=utf-8");
                response.setHeader("cache-control", "no-store");
                response.end(MOBILE_CLIENT);
                return true;
              }
              response.statusCode = 401;
              response.setHeader("content-type", "text/plain; charset=utf-8");
              response.setHeader("cache-control", "no-store");
              response.end("invalid or expired pairing token");
              return true;
            }
            const paired = await pairBrowser(request, auth.tokenHash, "mobile");
            await new Promise<void>((resolve) => setImmediate(resolve));
            response.setHeader("set-cookie", `${COOKIE_NAME}=${encodeURIComponent(paired.token)}; Path=/; HttpOnly; SameSite=Lax`);
            response.statusCode = 200;
            response.setHeader("content-type", "text/html; charset=utf-8");
            response.setHeader("cache-control", "no-store");
            response.end(MOBILE_CLIENT);
          } catch (error) {
            response.statusCode = 400;
            response.setHeader("content-type", "text/plain; charset=utf-8");
            response.setHeader("cache-control", "no-store");
            response.end(error instanceof Error ? error.message : String(error));
          }
          return true;
        }
        response.statusCode = 200;
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.setHeader("cache-control", "no-store");
        response.end(MOBILE_CLIENT);
        return true;
      }
      if (request.method === "GET" && url.pathname === "/health") {
        json(response, 200, { ok: true, hostId });
        return true;
      }
      if (request.method === "GET" && url.pathname === "/favicon.ico") {
        response.statusCode = 200;
        response.setHeader("content-type", "image/svg+xml; charset=utf-8");
        response.setHeader("cache-control", "public, max-age=86400");
        response.end(MOBILE_FAVICON);
        return true;
      }
      if (request.method === "GET" && url.pathname === "/manifest.webmanifest") {
        response.statusCode = 200;
        response.setHeader("content-type", "application/manifest+json");
        response.end(JSON.stringify({ name: "AsterDesk LAN Remote", short_name: "AsterDesk", start_url: "/", display: "standalone", theme_color: "#0d0d0d", background_color: "#0d0d0d" }));
        return true;
      }
      const attachmentMatch = /^\/v1\/attachments\/([^/]+)$/.exec(url.pathname);
      if (request.method === "PUT" && attachmentMatch) {
        try {
          const token = cookieToken(request.headers.cookie, COOKIE_NAME);
          const auth = await authenticator.authenticateToken(token, "attachment-http");
          if (!auth || auth.kind !== "device") {
            json(response, 401, { error: "device authentication required" });
            return true;
          }
          const bytes = await binaryBody(request, RACP_DEFAULT_LIMITS.maxAttachmentBytes);
          await attachments.upload(auth.principal, decodeURIComponent(attachmentMatch[1]!), bytes);
          json(response, 200, { ok: true });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          json(response, /too large/.test(message) ? 413 : 400, { error: message });
        }
        return true;
      }
      if (request.method === "POST" && url.pathname === "/pair") {
        try {
          const input = JSON.parse(await body(request)) as { token?: unknown; label?: unknown };
          const token = typeof input.token === "string" ? input.token.trim() : "";
          const auth = await authenticator.authenticateToken(token || null, "pairing-http");
          if (!auth || auth.kind !== "pairing") {
            json(response, 401, { error: "invalid or expired pairing token" });
            return true;
          }
          const paired = await pairBrowser(
            request,
            auth.tokenHash,
            typeof input.label === "string" ? input.label.trim() || "mobile" : "mobile",
          );
          response.setHeader("set-cookie", `${COOKIE_NAME}=${encodeURIComponent(paired.token)}; Path=/; HttpOnly; SameSite=Strict`);
          json(response, 200, { deviceId: paired.deviceId });
        } catch (error) {
          json(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        return true;
      }
      return false;
    },
    log: options.log,
  });
  const connectionFile = join(options.dataDir, "lan-remote", "connection.json");
  const candidates = Object.entries(networkInterfaces()).flatMap(([interfaceName, entries]) =>
    (entries ?? [])
      .filter((entry) => !entry.internal && entry.family === "IPv4")
      .map((entry) => ({ interfaceName, address: entry.address })),
  );
  const addresses = candidates.map((candidate) => candidate.address);
  await mkdir(join(options.dataDir, "lan-remote"), { recursive: true, mode: 0o700 });
  await writeFile(connectionFile, `${JSON.stringify({ host: binding.address.host, addresses, port: binding.address.port }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  options.log("info", "LAN remote control listening", { host: binding.address.host, addresses, port: binding.address.port, pairingFile: connectionFile });
  const issuePairing = async (options: { pairingLifetimeMs: number | null; deviceLifetimeMs: number | null; roles?: RacpRole[] } = { pairingLifetimeMs: null, deviceLifetimeMs: null }) => {
    const issued = await authenticator.issuePairingToken(options.pairingLifetimeMs, {
      deviceLifetimeMs: options.deviceLifetimeMs,
      roles: options.roles,
    });
    const address = preferredLanAddress(candidates, binding.address.host);
    const url = `http://${address}:${binding.address.port}/?pair=${encodeURIComponent(issued.token)}`;
    currentPairing = { ...issued, url, roles: options.roles };
    return currentPairing;
  };
  return {
    address: binding.address,
    addresses,
    get pairing() { return currentPairing; },
    issuePairing: issuePairing as LanRemoteServer["issuePairing"],
    listDevices: () => store.listActiveDevices(),
    revokeDevice: (deviceId) => store.revokeDevice(deviceId, new Date().toISOString()),
    stop: async () => { server.close(); await binding.close(); await attachments.dispose(); },
  };
}
