import { ErrorCodes, IPC, type RacpRole } from "@asterdesk/shared";

import type { RelayRemoteService } from "../relay-remote-service";
import type { IpcRegistrar } from "./types";

function requireService(service: RelayRemoteService | null): RelayRemoteService {
  if (!service) throw Object.assign(new Error("Public relay service is unavailable"), { errorCode: ErrorCodes.AGENT_UNAVAILABLE });
  return service;
}

export function registerRelayRemoteIpc(options: { registrar: IpcRegistrar; getRelayRemote: () => RelayRemoteService | null }): void {
  options.registrar.handle(IPC.invoke.relayRemoteStatus, () => requireService(options.getRelayRemote()).status());
  options.registrar.handle(IPC.invoke.relayRemoteConfigure, (request: { relayUrl?: unknown }) => {
    const relayUrl = typeof request?.relayUrl === "string" ? request.relayUrl.trim() : "";
    if (!relayUrl) throw new Error("relayUrl is required");
    return requireService(options.getRelayRemote()).configure(relayUrl);
  });
  options.registrar.handle(IPC.invoke.relayRemoteIssuePairing, (request?: { roles?: RacpRole[] }) =>
    requireService(options.getRelayRemote()).issuePairing(request?.roles));
  options.registrar.handle(IPC.invoke.relayRemoteRevokeDevice, (request: { deviceId?: unknown }) => {
    const deviceId = typeof request?.deviceId === "string" ? request.deviceId.trim() : "";
    if (!deviceId) throw new Error("deviceId is required");
    return requireService(options.getRelayRemote()).revokeDevice(deviceId).then((ok) => ({ ok }));
  });
}
