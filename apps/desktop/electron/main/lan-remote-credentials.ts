import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { DeviceCredentialStore, DeviceRecord, PairingRecord } from "@asterdesk/racp";

type IdentityFile = { hostId: string; createdAt: string };
type CredentialFile = { devices: DeviceRecord[]; pairings: PairingRecord[] };

const FILE_MODE = 0o600;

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
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: FILE_MODE });
  await rename(temp, path);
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
    await this.mutate((state) => {
      const device = state.devices.find((candidate) => candidate.deviceId === deviceId);
      if (device) device.lastSeenAt = seenAt;
    });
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
