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
  configuredPort?: number;
  preferredAddress?: string;
  url?: string;
  addresses: string[];
  error?: string;
  pairing?: { token: string; expiresAt?: string; deviceExpiresAt?: string; url: string; roles?: RacpRole[]; code?: string; codeExpiresAt?: string };
  devices: LanRemoteDeviceSummary[];
};

export type LanRemoteConfigureRequest = {
  port: number;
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
  code?: string;
  codeExpiresAt?: string;
};
