import type { RacpRole } from "../racp.js";

export type LanRemoteDeviceSummary = {
  deviceId: string;
  label: string;
  roles: RacpRole[];
  createdAt: string;
  lastSeenAt?: string;
  expiresAt?: string;
  revokedAt?: string;
};

export type LanRemoteStatus = {
  running: boolean;
  host?: string;
  port?: number;
  addresses: string[];
  pairing?: { token: string; expiresAt?: string; deviceExpiresAt?: string; url: string; roles?: RacpRole[] };
  devices: LanRemoteDeviceSummary[];
};

export type LanRemoteIssuePairingRequest = {
  pairingLifetimeMs: number | null;
  deviceLifetimeMs: number | null;
  roles?: RacpRole[];
};

export type LanRemotePairing = {
  token: string;
  expiresAt?: string;
  deviceExpiresAt?: string;
  url: string;
};
