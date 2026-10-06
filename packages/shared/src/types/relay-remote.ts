import type { RacpRole } from "../racp.js";

export type RelayRemoteDeviceSummary = {
  deviceId: string;
  label: string;
  roles: RacpRole[];
  createdAt: string;
  lastSeenAt?: string;
};

export type RelayRemotePairing = {
  pairId: string;
  url: string;
  expiresAt: string;
  roles: RacpRole[];
};

export type RelayRemoteStatus = {
  configured: boolean;
  relayUrl?: string;
  connected: boolean;
  pairing?: RelayRemotePairing;
  devices: RelayRemoteDeviceSummary[];
};
