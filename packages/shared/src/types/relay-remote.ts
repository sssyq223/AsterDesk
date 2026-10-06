import type { RacpRole } from "../racp.js";

export type RelayRemoteDeviceSummary = {
  deviceId: string;
  label: string;
  roles: RacpRole[];
  createdAt: string;
  lastSeenAt?: string;
  expiresAt?: string;
};

export type RelayRemotePairing = {
  pairId: string;
  url: string;
  expiresAt: string;
  deviceExpiresAt?: string;
  roles: RacpRole[];
};

export type RelayRemoteIssuePairingRequest = {
  pairingLifetimeMs: number;
  deviceLifetimeMs: number | null;
  roles: RacpRole[];
};

export type RelayRemoteStatus = {
  configured: boolean;
  relayUrl?: string;
  connected: boolean;
  pairing?: RelayRemotePairing;
  devices: RelayRemoteDeviceSummary[];
};
