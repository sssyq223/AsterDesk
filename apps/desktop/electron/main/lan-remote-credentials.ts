import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { DeviceCredentialStore, DeviceRecord, PairingRecord } from "@asterdesk/racp";

type IdentityFile = { hostId: string; createdAt: string };
type CredentialFile = { devices: DeviceRecord[]; pairings: PairingRecord[] };

const FILE_MODE = 0o600;
const TOUCH_PERSIST_INTERVAL_MS = 60_000;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: FILE_MODE });
  try {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await rename(temp, path);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException).code;
        if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, 15 * 2 ** attempt));
      }
    }
    throw lastError;
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function loadOrCreateLanHostId(dataDir: string): Promise<string> {
  const path = join(dataDir, "lan-remote", "identity.json");
  const existing = await readJson<IdentityFile>(path);
  if (existing?.hostId) return existing.hostId;
  const created: IdentityFile = { hostId: `host_${randomBytes(12).toString("base64url")}`, createdAt: new Date().toISOString() };
  await writeJsonAtomic(path, created);
  return created.hostId;
}

/** Persistent LAN device credentials; only token hashes are written to disk. */
export class LanCredentialStore implements DeviceCredentialStore {
  private readonly path: string;
  private state: CredentialFile | null = null;
  private chain = Promise.resolve();
  private readonly lastPersistedTouchAt = new Map<string, number>();

  constructor(dataDir: string) {
    this.path = join(dataDir, "lan-remote", "credentials.json");
  }

  private async load(): Promise<CredentialFile> {
    if (!this.state) this.state = (await readJson<CredentialFile>(this.path)) ?? { devices: [], pairings: [] };
    return this.state;
  }

  private async mutate<T>(operation: (state: CredentialFile) => T): Promise<T> {
    let result!: T;
    const run = this.chain.then(async () => {
      const state = await this.load();
      result = operation(state);
      if (operation.name !== "consumePairing") {
        const now = Date.now();
        state.pairings = state.pairings.filter(
          (pairing) => !pairing.consumedAt && (pairing.expiresAt === undefined || Date.parse(pairing.expiresAt) > now),
        );
      }
      await writeJsonAtomic(this.path, state);
    });
    this.chain = run.catch(() => undefined);
    await run;
    return result;
  }

  async findDeviceByTokenHash(tokenHash: string): Promise<DeviceRecord | null> {
    return (await this.load()).devices.find((device) => device.tokenHash === tokenHash) ?? null;
  }
  async saveDevice(record: DeviceRecord, reusablePairing?: PairingRecord): Promise<void> {
    await this.mutate((state) => {
      if (reusablePairing && !state.pairings.some((pairing) =>
        pairing.tokenHash === reusablePairing.tokenHash && pairing.reusable && !pairing.consumedAt &&
        (pairing.expiresAt === undefined || Date.parse(pairing.expiresAt) > Date.now()),
      )) throw new Error("the pairing token was revoked or expired");
      state.devices = [...state.devices.filter((device) => device.deviceId !== record.deviceId), record];
    });
  }
  async touchDevice(deviceId: string, seenAt: string): Promise<void> {
    const state = await this.load();
    const device = state.devices.find((candidate) => candidate.deviceId === deviceId);
    if (!device) return;
    const hadPersistedTouch = device.lastSeenAt !== undefined;
    device.lastSeenAt = seenAt;
    const seenMs = Date.parse(seenAt);
    const nowMs = Number.isFinite(seenMs) ? seenMs : Date.now();
    const lastPersisted = this.lastPersistedTouchAt.get(deviceId) ?? 0;
    if (hadPersistedTouch && nowMs - lastPersisted < TOUCH_PERSIST_INTERVAL_MS) return;
    this.lastPersistedTouchAt.set(deviceId, nowMs);
    try {
      await this.mutate((current) => {
        const target = current.devices.find((candidate) => candidate.deviceId === deviceId);
        if (target) target.lastSeenAt = seenAt;
      });
    } catch {
      // Telemetry flush must not break authentication on transient Windows file locks.
      this.lastPersistedTouchAt.delete(deviceId);
    }
  }
  async revokeDevice(deviceId: string, revokedAt: string): Promise<boolean> {
    return this.mutate((state) => {
      const device = state.devices.find((candidate) => candidate.deviceId === deviceId);
      if (!device || device.revokedAt) return false;
      device.revokedAt = revokedAt;
      return true;
    });
  }
  async revokePairingAuthorizations(revokedAt: string): Promise<void> {
    await this.mutate((state) => {
      state.pairings = [];
      for (const device of state.devices) if (!device.revokedAt) device.revokedAt = revokedAt;
    });
  }
  async revokePairingInvitations(): Promise<void> {
    await this.mutate((state) => { state.pairings = []; });
  }
  async listDevices(): Promise<DeviceRecord[]> { return [...(await this.load()).devices]; }
  async listActiveDevices(now = Date.now()): Promise<DeviceRecord[]> {
    const pendingCutoff = now - 5 * 60 * 1000;
    return (await this.load()).devices
      .filter((device) =>
        !device.revokedAt &&
        (device.expiresAt === undefined || Date.parse(device.expiresAt) > now) &&
        (device.lastSeenAt !== undefined || Date.parse(device.createdAt) > pendingCutoff),
      )
      .sort((left, right) =>
        Date.parse(right.lastSeenAt ?? right.createdAt) - Date.parse(left.lastSeenAt ?? left.createdAt),
      );
  }
  async findPairing(tokenHash: string): Promise<PairingRecord | null> {
    return (await this.load()).pairings.find((pairing) => pairing.tokenHash === tokenHash) ?? null;
  }
  async savePairing(record: PairingRecord): Promise<void> {
    await this.mutate((state) => { state.pairings = [...state.pairings.filter((pairing) => pairing.tokenHash !== record.tokenHash), record]; });
  }
  async consumePairing(tokenHash: string, consumedAt: string): Promise<boolean> {
    return this.mutate(function consumePairing(state) {
      const pairing = state.pairings.find((candidate) => candidate.tokenHash === tokenHash);
      if (!pairing || pairing.consumedAt || (pairing.expiresAt !== undefined && Date.parse(pairing.expiresAt) <= Date.parse(consumedAt))) return false;
      if (!pairing.reusable) pairing.consumedAt = consumedAt;
      return true;
    });
  }
}
