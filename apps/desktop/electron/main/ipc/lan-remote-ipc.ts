import { ErrorCodes, IPC, type LanRemoteConfigureRequest, type LanRemoteIssuePairingRequest, type LanRemoteStatus } from "@asterdesk/shared";
import { readSavedLanPort, type LanRemoteServer } from "../lan-remote-server";
import type { IpcRegistrar } from "./types";
import { publishSidebarSnapshot } from "../sidebar-snapshot";

export type LanRemoteIpcDependencies = {
  registrar: IpcRegistrar;
  getLanRemote: () => LanRemoteServer | null;
  getLanRemoteError?: () => string | null;
  reconfigureLanRemote?: (port: number) => Promise<LanRemoteServer>;
  dataDir?: string;
};

function requireServer(server: LanRemoteServer | null): LanRemoteServer {
  if (!server) {
    throw Object.assign(new Error("LAN remote control is not running"), {
      errorCode: ErrorCodes.AGENT_UNAVAILABLE,
    });
  }
  return server;
}

async function buildLanStatus(deps: LanRemoteIpcDependencies): Promise<LanRemoteStatus> {
  const server = deps.getLanRemote();
  const configuredPort = server?.address.port ?? (deps.dataDir ? await readSavedLanPort(deps.dataDir) : undefined);
  if (!server) {
    const error = deps.getLanRemoteError?.() ?? undefined;
    return {
      running: false,
      ...(configuredPort !== undefined ? { configuredPort } : {}),
      addresses: [],
      ...(error ? { error } : {}),
      devices: [],
    };
  }
  return {
    running: true,
    host: server.address.host,
    port: server.address.port,
    configuredPort: server.address.port,
    preferredAddress: server.preferredAddress,
    url: server.url,
    addresses: server.addresses,
    devices: await server.listDevices(),
    pairing: server.pairing.url ? server.pairing : undefined,
  };
}

export function registerLanRemoteIpc(deps: LanRemoteIpcDependencies): void {
  const { registrar, getLanRemote } = deps;
  registrar.handle(IPC.invoke.sidebarPublish, async (snapshot: unknown) => {
    await publishSidebarSnapshot(snapshot);
    return { ok: true };
  });
  registrar.handle(IPC.invoke.lanRemoteStatus, async (): Promise<LanRemoteStatus> => buildLanStatus(deps));

  registrar.handle(IPC.invoke.lanRemoteConfigure, async (request: LanRemoteConfigureRequest): Promise<LanRemoteStatus> => {
    const port = Number(request?.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw Object.assign(new Error("LAN port must be an integer between 1024 and 65535"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!deps.reconfigureLanRemote) {
      throw Object.assign(new Error("LAN remote configuration is unavailable"), {
        errorCode: ErrorCodes.AGENT_UNAVAILABLE,
      });
    }
    await deps.reconfigureLanRemote(port);
    return buildLanStatus(deps);
  });

  registrar.handle(IPC.invoke.lanRemoteIssuePairing, async (request: LanRemoteIssuePairingRequest) => {
    const server = requireServer(getLanRemote());
    const pairingLifetimeMs = request?.pairingLifetimeMs;
    const deviceLifetimeMs = request?.deviceLifetimeMs;
    if (pairingLifetimeMs !== null && (!Number.isFinite(pairingLifetimeMs) || pairingLifetimeMs < 0)) {
      throw new Error("pairingLifetimeMs must be null or a non-negative number");
    }
    if (deviceLifetimeMs !== null && (!Number.isFinite(deviceLifetimeMs) || deviceLifetimeMs < 0)) {
      throw new Error("deviceLifetimeMs must be null or a non-negative number");
    }
    return server.issuePairing({
      pairingLifetimeMs,
      deviceLifetimeMs,
      roles: request?.roles,
    });
  });

  registrar.handle(IPC.invoke.lanRemoteDevices, async () => {
    const server = requireServer(getLanRemote());
    return { devices: await server.listDevices() };
  });

  registrar.handle(IPC.invoke.lanRemoteRevokeDevice, async (request: { deviceId?: unknown }) => {
    const server = requireServer(getLanRemote());
    const deviceId = typeof request?.deviceId === "string" ? request.deviceId.trim() : "";
    if (!deviceId) throw new Error("deviceId is required");
    return { ok: await server.revokeDevice(deviceId) };
  });
}
