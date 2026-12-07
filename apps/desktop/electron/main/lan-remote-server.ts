import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { DeviceTokenAuthenticator, RacpServer, bindRacpWebSocket, cookieToken, type WsBinding } from "@asterdesk/racp";
import { mobileClientHtml } from "@asterdesk/remote-web";
import {
  APP_VERSION,
  RACP_DEFAULT_LIMITS,
  RACP_WS_SUBPROTOCOL,
  type RacpRole,
} from "@asterdesk/shared";
import type { AgentHostBridge } from "./agent-host-bridge";
import { LanCredentialStore, loadOrCreateLanHostId } from "./lan-remote-credentials";
import { LanRemoteAttachmentStore } from "./lan-remote-attachments";
import { createLanHttpStreamRegistry } from "./lan-remote-http-stream";
import { bridgeOperations } from "./remote-racp-host";
import { LanPairingCode } from "./lan-pairing-code";

const COOKIE_NAME = "asterdesk_device";
const DEVICE_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;
/** Stable default port outside the Windows dynamic ephemeral range (49152..65535). */
export const DEFAULT_LAN_REMOTE_PORT = 18765;
function deviceCookie(token: string, sameSite: "Lax" | "Strict" = "Lax"): string {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${DEVICE_COOKIE_MAX_AGE}; HttpOnly; SameSite=${sameSite}`;
}
const PAIRING_LIFETIME_MS = 10 * 60 * 1000;
const MOBILE_CLIENT = mobileClientHtml({ appVersion: APP_VERSION, subprotocol: RACP_WS_SUBPROTOCOL });
const MOBILE_FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M11.5 29.5C1.4 42.8 5.7 52.6 19 54.6c14.4 2.2 35.5-8.4 39.6-20.8 3-9.1-2.5-15.7-10.5-15.5-7.6.2-17.5 4-25.3 9.1" fill="none" stroke="#171717" stroke-width="2.8" stroke-linecap="round"/><path d="M32 5c4.2 0 5.1 14.5 10.1 19.5S61 30.1 61 32s-13.9 2.5-18.9 7.5S36.2 59 32 59s-5.1-14.5-10.1-19.5S3 33.9 3 32s13.9-2.5 18.9-7.5S27.8 5 32 5Z" fill="#171717"/><circle cx="51.5" cy="18.9" r="4.4" fill="#171717"/></svg>`;

type Log = (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;

export type LanRemoteServer = {
  address: { host: string; port: number };
  addresses: string[];
  preferredAddress: string;
  url: string;
  pairing: { token: string; expiresAt?: string; deviceExpiresAt?: string; url: string; roles?: RacpRole[]; code?: string; codeExpiresAt?: string };
  issuePairing(options?: {
    pairingLifetimeMs: number | null;
    deviceLifetimeMs: number | null;
    roles?: RacpRole[];
  }): Promise<{ token: string; expiresAt?: string; deviceExpiresAt?: string; url: string; code?: string; codeExpiresAt?: string }>;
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

function collectLanAddresses(fallback: string): { preferred: string; addresses: string[] } {
  const candidates = Object.entries(networkInterfaces()).flatMap(([interfaceName, entries]) =>
    (entries ?? [])
      .filter((entry) => !entry.internal && entry.family === "IPv4")
      .map((entry) => ({ interfaceName, address: entry.address })),
  );
  const preferred = preferredLanAddress(candidates, fallback);
  const usable = candidates
    .filter((candidate) => isPrivateIpv4(candidate.address) && !VIRTUAL_INTERFACE_PATTERN.test(candidate.interfaceName))
    .map((candidate) => candidate.address);
  const unique = [...new Set(usable.length > 0 ? usable : candidates.map((candidate) => candidate.address))];
  if (preferred && unique.includes(preferred)) {
    return { preferred, addresses: [preferred, ...unique.filter((address) => address !== preferred)] };
  }
  return { preferred, addresses: unique };
}

export async function readSavedLanPort(dataDir: string): Promise<number | undefined> {
  const connectionFile = join(dataDir, "lan-remote", "connection.json");
  try {
    const saved: unknown = JSON.parse(await readFile(connectionFile, "utf8"));
    const savedPort = saved && typeof saved === "object" && "port" in saved ? saved.port : undefined;
    if (typeof savedPort === "number" && Number.isInteger(savedPort) && savedPort >= 1 && savedPort <= 65535) {
      return savedPort;
    }
  } catch {
    // Missing or unreadable metadata reports no saved port.
  }
  return undefined;
}


/** Browser hints are display labels only, never an authentication factor. */
export function lanBrowserLabel(userAgent = ""): string {
  const platform = /iPhone|iPod/i.test(userAgent) ? "iPhone"
    : /iPad|Macintosh.*Mobile/i.test(userAgent) ? "iPad"
    : /Android/i.test(userAgent) ? "Android"
    : /Windows/i.test(userAgent) ? "Windows"
    : /Macintosh|Mac OS X/i.test(userAgent) ? "macOS"
    : /Linux/i.test(userAgent) ? "Linux" : "设备";
  const browser = /Edg(?:e|A|iOS)?\//i.test(userAgent) ? "Edge"
    : /Firefox|FxiOS/i.test(userAgent) ? "Firefox"
    : /Chrome|CriOS/i.test(userAgent) ? "Chrome"
    : /Safari/i.test(userAgent) ? "Safari" : "浏览器";
  return `${platform} · ${browser}`;
}
/** Start the bundled LAN browser profile on the desktop's existing AgentHost. */
export async function startLanRemoteServer(options: { dataDir: string; bridge: AgentHostBridge; log: Log; port?: number }): Promise<LanRemoteServer> {
  const store = new LanCredentialStore(options.dataDir);
  const pairingCode = new LanPairingCode();
  const authenticator = new DeviceTokenAuthenticator(store);
  const hostId = await loadOrCreateLanHostId(options.dataDir);
  const attachments = new LanRemoteAttachmentStore(options.dataDir, RACP_DEFAULT_LIMITS.maxAttachmentBytes);
  const operations = {
    ...bridgeOperations(options.bridge, revokeDevice),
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
  const httpStreams = createLanHttpStreamRegistry({
    server,
    authenticator,
    cookieName: COOKIE_NAME,
    maxFrameBytes: RACP_DEFAULT_LIMITS.maxFrameBytes,
    log: options.log,
  });
  async function revokeDevice(deviceId: string): Promise<boolean> {
    const revoked = await store.revokeDevice(deviceId, new Date().toISOString());
    if (revoked) server.disconnectDevice(deviceId);
    return revoked;
  }
  const pairBrowser = async (request: IncomingMessage, tokenHash: string, label: string) => {
    const priorToken = cookieToken(request.headers.cookie, COOKIE_NAME);
    const priorAuth = await authenticator.authenticateToken(priorToken, "pairing-http-existing-device");
    const paired = await authenticator.pair(tokenHash, label);
    if (priorAuth?.kind === "device" && priorAuth.device.deviceId !== paired.deviceId) {
      await revokeDevice(priorAuth.device.deviceId);
    }
    return paired;
  };
  let currentPairing: LanRemoteServer["pairing"] = { token: "", url: "", roles: ["owner"] };
  const host = process.env.ASTERDESK_LAN_REMOTE_HOST?.trim() || "0.0.0.0";
  const connectionFile = join(options.dataDir, "lan-remote", "connection.json");
  const envPortValue = process.env.ASTERDESK_LAN_REMOTE_PORT?.trim();
  const explicitPort = options.port !== undefined
    ? options.port
    : envPortValue ? Number(envPortValue) : undefined;
  let port = explicitPort ?? DEFAULT_LAN_REMOTE_PORT;
  let allowFirstRunFallback = false;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("ASTERDESK_LAN_REMOTE_PORT must be 0..65535");
  // Reuse the published origin, including metadata written by older versions.
  // Explicit configuration (options.port or ASTERDESK_LAN_REMOTE_PORT) takes precedence.
  if (explicitPort === undefined) {
    try {
      const saved: unknown = JSON.parse(await readFile(connectionFile, "utf8"));
      const savedPort = saved && typeof saved === "object" && "port" in saved ? saved.port : undefined;
      if (typeof savedPort !== "number" || !Number.isInteger(savedPort) || savedPort < 1 || savedPort > 65535) {
        throw new Error("Saved LAN port must be 1..65535");
      }
      port = savedPort;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // First-ever startup with no saved port: prefer the stable default port,
      // and only fall back to an ephemeral port if that default is already busy.
      allowFirstRunFallback = true;
    }
  }
  const handleHttpRequest = async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (request.method === "GET" && url.pathname === "/") {
        const pairToken = url.searchParams.get("pair");
        if (pairToken) {
          try {
            const savedDeviceToken = cookieToken(request.headers.cookie, COOKIE_NAME);
            const deviceAuth = await authenticator.authenticateToken(savedDeviceToken, "mobile-http");
            if (deviceAuth?.kind === "device") {
              response.statusCode = 200;
              if (savedDeviceToken) response.setHeader("set-cookie", deviceCookie(savedDeviceToken));
              response.setHeader("content-type", "text/html; charset=utf-8");
              response.setHeader("cache-control", "no-store");
              response.end(MOBILE_CLIENT);
              return true;
            }
            const auth = await authenticator.authenticateToken(pairToken, "pairing-http");
            if (!auth || auth.kind !== "pairing") {
              // Installed icons can retain an expired invitation URL. Always let
              // the user reach recovery; authorization still happens at /pair.
              response.statusCode = 200;
              response.setHeader("content-type", "text/html; charset=utf-8");
              response.setHeader("cache-control", "no-store");
              response.end(MOBILE_CLIENT);
              return true;
            }
            const paired = await pairBrowser(request, auth.tokenHash, lanBrowserLabel(request.headers["user-agent"]));
            await new Promise<void>((resolve) => setImmediate(resolve));
            response.setHeader("set-cookie", deviceCookie(paired.token));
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
        const savedToken = cookieToken(request.headers.cookie, COOKIE_NAME);
        const savedAuth = await authenticator.authenticateToken(savedToken, "mobile-page-resume");
        if (savedToken && savedAuth?.kind === "device") response.setHeader("set-cookie", deviceCookie(savedToken));
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.setHeader("cache-control", "no-store");
        response.end(MOBILE_CLIENT);
        return true;
      }
      if (await httpStreams.handleRequest(request, response, url)) {
        return true;
      }
      if (request.method === "GET" && url.pathname === "/v1/device-session") {
        // Close the probe connection so iOS Safari never reuses its keep-alive socket for a WebSocket upgrade.
        response.setHeader("connection", "close");
        // sameOriginOnly guards WebSocket upgrades; HTTP reads need their own gate.
        const origin = request.headers.origin;
        if (origin !== undefined && origin !== url.origin) {
          json(response, 403, { code: "ORIGIN_NOT_ALLOWED" });
          return true;
        }
        const probeStartedAt = Date.now();
        options.log("info", "LAN device session probe received");
        let token: string | null;
        try {
          token = cookieToken(request.headers.cookie, COOKIE_NAME);
        } catch (error) {
          if (!(error instanceof URIError)) throw error;
          token = null;
        }
        const auth = await authenticator.authenticateToken(token, "device-session-http");
        options.log("info", "LAN device session probe completed", { authenticated: auth?.kind === "device", durationMs: Date.now() - probeStartedAt });
        if (auth?.kind !== "device") {
          json(response, 401, { code: "DEVICE_AUTH_REQUIRED" });
          return true;
        }
        json(response, 200, { authenticated: true });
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
          if ((request.headers.origin !== undefined && request.headers.origin !== url.origin) || request.headers["sec-fetch-site"] === "cross-site") {
            json(response, 403, { error: "origin not allowed" });
            return true;
          }
          const input = JSON.parse(await body(request)) as { token?: unknown; code?: unknown; label?: unknown };
          const token = input.code !== undefined
            ? pairingCode.redeem(input.code) ?? ""
            : typeof input.token === "string" ? input.token.trim() : "";
          const auth = await authenticator.authenticateToken(token || null, "pairing-http");
          if (!auth || auth.kind !== "pairing") {
            json(response, 401, { error: "invalid or expired pairing token" });
            return true;
          }
          const paired = await pairBrowser(
            request,
            auth.tokenHash,
            typeof input.label === "string" && input.label.trim() ? input.label.trim() : lanBrowserLabel(request.headers["user-agent"]),
          );
          response.setHeader("set-cookie", deviceCookie(paired.token, "Strict"));
          json(response, 200, { deviceId: paired.deviceId });
        } catch (error) {
          json(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        return true;
      }
      return false;
  };
  const bindPort = (targetPort: number) =>
    bindRacpWebSocket({
      server,
      authenticator,
      host,
      port: targetPort,
      allowNonLoopback: true,
      allowInsecureNonLoopback: true,
      cookieName: COOKIE_NAME,
      sameOriginOnly: true,
      handleHttpRequest,
      log: options.log,
    });
  let binding: WsBinding;
  try {
    binding = await bindPort(port);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (allowFirstRunFallback && (code === "EADDRINUSE" || code === "EACCES")) {
      options.log("warn", "default LAN remote port busy on first launch; falling back to an available port", { port, code });
      binding = await bindPort(0);
    } else {
      throw error;
    }
  }
  const initialNetwork = collectLanAddresses(binding.address.host);
  await mkdir(join(options.dataDir, "lan-remote"), { recursive: true, mode: 0o700 });
  await writeFile(connectionFile, `${JSON.stringify({ host: binding.address.host, addresses: initialNetwork.addresses, port: binding.address.port }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  options.log("info", "LAN remote control listening", { host: binding.address.host, addresses: initialNetwork.addresses, port: binding.address.port, pairingFile: connectionFile });
  let pairingIssue: Promise<void> = Promise.resolve();
  const issuePairing = (options: { pairingLifetimeMs: number | null; deviceLifetimeMs: number | null; roles?: RacpRole[] } = { pairingLifetimeMs: null, deviceLifetimeMs: null }) => {
    const work = pairingIssue.then(async () => {
      // Invitation rotation and device revocation are separate operations.
      await store.revokePairingInvitations();
      const issued = await authenticator.issuePairingToken(options.pairingLifetimeMs, {
        deviceLifetimeMs: options.deviceLifetimeMs,
        roles: options.roles,
        reusable: true,
      });
      const { preferred } = collectLanAddresses(binding.address.host);
      const url = `http://${preferred}:${binding.address.port}/?pair=${encodeURIComponent(issued.token)}`;
      currentPairing = { ...issued, url, roles: options.roles, ...pairingCode.issue(issued.token, issued.expiresAt) };
      return currentPairing;
    });
    // Serialize rotation so two Settings requests cannot leave stale invites active.
    pairingIssue = work.then(() => undefined, () => undefined);
    return work;
  };
  return {
    address: binding.address,
    get addresses() { return collectLanAddresses(binding.address.host).addresses; },
    get preferredAddress() { return collectLanAddresses(binding.address.host).preferred; },
    get url() { return `http://${collectLanAddresses(binding.address.host).preferred}:${binding.address.port}/`; },
    get pairing() { return currentPairing; },
    issuePairing: issuePairing as LanRemoteServer["issuePairing"],
    listDevices: () => store.listActiveDevices(),
    revokeDevice,
    stop: async () => { httpStreams.closeAll(); server.close(); await binding.close(); await attachments.dispose(); },
  };
}

/** Stop the current LAN server and rebind on an explicit fixed port, restoring the previous port on failure. */
export async function reconfigureLanRemoteServer(options: {
  dataDir: string;
  bridge: AgentHostBridge;
  log: Log;
  port: number;
  current: LanRemoteServer | null;
}): Promise<{ server: LanRemoteServer | null; error: string | null }> {
  const previous = options.current;
  const previousPort = previous?.address.port;
  if (previous && previousPort === options.port) {
    return { server: previous, error: null };
  }
  if (previous) {
    await previous.stop().catch(() => undefined);
  }
  try {
    const started = await startLanRemoteServer({
      dataDir: options.dataDir,
      bridge: options.bridge,
      log: options.log,
      port: options.port,
    });
    return { server: started, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (previousPort !== undefined && previousPort !== options.port) {
      try {
        const restored = await startLanRemoteServer({
          dataDir: options.dataDir,
          bridge: options.bridge,
          log: options.log,
          port: previousPort,
        });
        return { server: restored, error: message };
      } catch {
        return { server: null, error: message };
      }
    }
    return { server: null, error: message };
  }
}
