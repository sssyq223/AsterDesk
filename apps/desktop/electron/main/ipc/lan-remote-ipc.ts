import { ErrorCodes, IPC, type LanRemoteIssuePairingRequest, type LanRemoteStatus } from "@asterdesk/shared";
import type { LanRemoteServer } from "../lan-remote-server";
import type { IpcRegistrar } from "./types";
import { publishSidebarSnapshot } from "../sidebar-snapshot";

export type LanRemoteIpcDependencies = {
  registrar: IpcRegistrar;
  getLanRemote: () => LanRemoteServer | null;
};

function requireServer(server: LanRemoteServer | null): LanRemoteServer {
  if (!server) {
    throw Object.assign(new Error("LAN remote control is not running"), {
      errorCode: ErrorCodes.AGENT_UNAVAILABLE,
    });
  }
  return server;
}

export function registerLanRemoteIpc({ registrar, getLanRemote }: LanRemoteIpcDependencies): void {
  registrar.handle(IPC.invoke.sidebarPublish, async (snapshot: unknown) => {
    await publishSidebarSnapshot(snapshot);
    return { ok: true };
  });
  registrar.handle(IPC.invoke.lanRemoteStatus, async (): Promise<LanRemoteStatus> => {
    const server = getLanRemote();
    if (!server) return { running: false, addresses: [], devices: [] };
    return {
      running: true,
      host: server.address.host,
      port: server.address.port,
      addresses: server.addresses,
      devices: await server.listDevices(),
      pairing: server.pairing.url ? server.pairing : undefined,
    };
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
