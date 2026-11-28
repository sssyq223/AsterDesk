import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import type { Principal } from "@asterdesk/agent-host";
import { RACP_DEVICE_TOKEN_PREFIX, RACP_PAIRING_TOKEN_PREFIX, type RacpRole } from "@asterdesk/shared";

/**
 * Credentials for the header profile (security §3.1, §3.4). A device token
 * is the long-lived credential a paired desktop presents on every upgrade; a
 * pairing token is single-use, expiring, and only good for `connection/pair`.
 * Neither ever appears in a URL; both are stored hashed on the Host.
 */
export type DeviceRecord = {
  deviceId: string;
  label: string;
  roles: RacpRole[];
  /** SHA-256 of the token, hex. */
  tokenHash: string;
  createdAt: string;
  /** Optional expiry; absent means revocable until removed. */
  expiresAt?: string;
  lastSeenAt?: string;
  revokedAt?: string;
};

export type PairingRecord = {
  tokenHash: string;
  /** Omit for a deliberately non-expiring invite. */
  expiresAt?: string;
  roles?: RacpRole[];
  deviceExpiresAt?: string;
  /** Explicitly reusable invites are retained until expiry or revocation (LAN pairing only). */
  reusable?: boolean;
  /** Set once exchanged; a second exchange is refused. */
  consumedAt?: string;
};

/** Durable credential storage; `pi-host` keeps it under its data directory. */
export interface DeviceCredentialStore {
  findDeviceByTokenHash(tokenHash: string): Promise<DeviceRecord | null>;
  saveDevice(record: DeviceRecord, reusablePairing?: PairingRecord): Promise<void>;
  touchDevice(deviceId: string, seenAt: string): Promise<void>;
  revokeDevice(deviceId: string, revokedAt: string): Promise<boolean>;
  listDevices(): Promise<DeviceRecord[]>;
  findPairing(tokenHash: string): Promise<PairingRecord | null>;
  savePairing(record: PairingRecord): Promise<void>;
  consumePairing(tokenHash: string, consumedAt: string): Promise<boolean>;
}

export class MemoryCredentialStore implements DeviceCredentialStore {
  private readonly devices = new Map<string, DeviceRecord>();
  private readonly pairings = new Map<string, PairingRecord>();

  async findDeviceByTokenHash(tokenHash: string): Promise<DeviceRecord | null> {
    for (const device of this.devices.values()) {
      if (device.tokenHash === tokenHash) return device;
    }
    return null;
  }
  async saveDevice(record: DeviceRecord, reusablePairing?: PairingRecord): Promise<void> {
    if (reusablePairing && this.pairings.get(reusablePairing.tokenHash) !== reusablePairing) {
      throw pairingError("PAIRING_FAILED", "the pairing token was revoked");
    }
    this.devices.set(record.deviceId, record);
  }
  async touchDevice(deviceId: string, seenAt: string): Promise<void> {
    const device = this.devices.get(deviceId);
    if (device) device.lastSeenAt = seenAt;
  }
  async revokeDevice(deviceId: string, revokedAt: string): Promise<boolean> {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt) return false;
    device.revokedAt = revokedAt;
    return true;
  }
  async listDevices(): Promise<DeviceRecord[]> {
    return [...this.devices.values()];
  }
  async findPairing(tokenHash: string): Promise<PairingRecord | null> {
    return this.pairings.get(tokenHash) ?? null;
  }
  async savePairing(record: PairingRecord): Promise<void> {
    this.pairings.set(record.tokenHash, record);
  }
  async consumePairing(tokenHash: string, consumedAt: string): Promise<boolean> {
    const pairing = this.pairings.get(tokenHash);
    if (!pairing || pairing.consumedAt || (pairing.expiresAt !== undefined && Date.parse(pairing.expiresAt) <= Date.parse(consumedAt))) return false;
    if (!pairing.reusable) pairing.consumedAt = consumedAt;
    return true;
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function newDeviceToken(): string {
  return `${RACP_DEVICE_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function newPairingToken(): string {
  return `${RACP_PAIRING_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
}

export function isDeviceToken(token: string): boolean {
  return token.startsWith(RACP_DEVICE_TOKEN_PREFIX);
}

export function isPairingToken(token: string): boolean {
  return token.startsWith(RACP_PAIRING_TOKEN_PREFIX);
}

/** Constant-time comparison of two hex digests of equal length. */
export function hashesEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `Authorization: Bearer <token>`; anything else is not a credential. */
export function bearerToken(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1]! : null;
}

/** Read a credential from an HttpOnly cookie used by the browser profile. */
export function cookieToken(cookieHeader: string | undefined, name = "racp_device"): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name && value.length > 0) return decodeURIComponent(value.join("="));
  }
  return null;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const bare = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  const family = isIP(bare);
  if (family === 4) return bare.startsWith("127.");
  if (family === 6) return bare === "::1";
  return false;
}

/** What the upgrade handler learned about a connection before any RPC ran. */
export type ConnectionAuth =
  | { kind: "device"; principal: Principal; device: DeviceRecord }
  | { kind: "pairing"; principal: Principal; tokenHash: string };

export type AuthenticateInput = {
  authorization: string | undefined;
  /** Rejected outright: a token in the URL is never accepted (security §3.1). */
  urlHasToken: boolean;
  connectionId: string;
};

/**
 * The header-profile authenticator. A device token yields the device's
 * principal; a still-valid pairing token yields an unprivileged principal
 * that may only call `connection/pair`.
 */
export class DeviceTokenAuthenticator {
  constructor(
    private readonly store: DeviceCredentialStore,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async authenticate(input: AuthenticateInput): Promise<ConnectionAuth | null> {
    if (input.urlHasToken) return null;
    const token = bearerToken(input.authorization);
    return this.authenticateToken(token, input.connectionId);
  }

  /** Authenticate a token obtained from a header or a browser cookie. */
  async authenticateToken(token: string | null, connectionId: string): Promise<ConnectionAuth | null> {
    if (!token) return null;
    const tokenHash = hashToken(token);
    if (isDeviceToken(token)) {
      const device = await this.store.findDeviceByTokenHash(tokenHash);
      if (
        !device ||
        device.revokedAt ||
        (device.expiresAt !== undefined && Date.parse(device.expiresAt) <= this.now()) ||
        !hashesEqual(device.tokenHash, tokenHash)
      ) return null;
      await this.store.touchDevice(device.deviceId, new Date(this.now()).toISOString());
      return {
        kind: "device",
        device,
        principal: {
          subject: device.deviceId,
          roles: [...device.roles],
          pairedDevice: true,
          connectionId,
        },
      };
    }
    if (isPairingToken(token)) {
      const pairing = await this.store.findPairing(tokenHash);
      if (
        !pairing ||
        pairing.consumedAt ||
        (pairing.expiresAt !== undefined && Date.parse(pairing.expiresAt) <= this.now())
      ) return null;
      return {
        kind: "pairing",
        tokenHash,
        principal: { subject: `pairing:${tokenHash.slice(0, 12)}`, roles: [], connectionId },
      };
    }
    return null;
  }

  /** Mint a pairing token; only explicit reusable invitations survive an exchange. */
  async issuePairingToken(
    lifetimeMs: number | null,
    options: { deviceLifetimeMs?: number | null; roles?: RacpRole[]; reusable?: boolean } = {},
  ): Promise<{ token: string; expiresAt?: string; deviceExpiresAt?: string }> {
    const token = newPairingToken();
    const expiresAt = lifetimeMs === null ? undefined : new Date(this.now() + lifetimeMs).toISOString();
    const deviceExpiresAt =
      options.deviceLifetimeMs === undefined || options.deviceLifetimeMs === null
        ? undefined
        : new Date(this.now() + options.deviceLifetimeMs).toISOString();
    await this.store.savePairing({
      tokenHash: hashToken(token),
      ...(expiresAt ? { expiresAt } : {}),
      ...(deviceExpiresAt ? { deviceExpiresAt } : {}),
      ...(options.reusable ? { reusable: true } : {}),
      roles: options.roles ? [...options.roles] : ["owner"],
    });
    return { token, ...(expiresAt ? { expiresAt } : {}), ...(deviceExpiresAt ? { deviceExpiresAt } : {}) };
  }

  /** Exchange a pairing token (already authenticated on the upgrade) for a device credential. */
  async pair(tokenHash: string, label: string, roles?: RacpRole[]): Promise<{ deviceId: string; token: string }> {
    const consumedAt = new Date(this.now()).toISOString();
    const pairing = await this.store.findPairing(tokenHash);
    if (!pairing) throw pairingError("PAIRING_FAILED", "the pairing token is unknown");
    if (pairing.expiresAt !== undefined && Date.parse(pairing.expiresAt) <= this.now()) {
      throw pairingError("PAIRING_TOKEN_EXPIRED", "the pairing token has expired");
    }
    if (!(await this.store.consumePairing(tokenHash, consumedAt))) {
      throw pairingError("PAIRING_FAILED", "the pairing token was already used");
    }
    const token = newDeviceToken();
    const deviceId = `dev_${randomBytes(9).toString("base64url")}`;
    await this.store.saveDevice({
      deviceId,
      label,
      roles: roles ? [...roles] : [...(pairing.roles ?? ["owner"])],
      tokenHash: hashToken(token),
      createdAt: consumedAt,
      ...(pairing.deviceExpiresAt ? { expiresAt: pairing.deviceExpiresAt } : {}),
    }, pairing.reusable ? pairing : undefined);
    return { deviceId, token };
  }
}

function pairingError(code: string, message: string): Error & { errorCode: string } {
  return Object.assign(new Error(message), { errorCode: code });
}
