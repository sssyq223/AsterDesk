import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HostProcess } from "./host-process";

type MessageAppend = {
  key: string;
  sessionId: string;
  message: unknown;
  turnId?: string;
};

type OutboxLogger = (level: "warn" | "error", message: string, data?: unknown) => void;

const MAX_ENTRIES = 1024;

/** A recovery refusal, not a host failure. Only a fresh load can clear it. */
export class PersistenceOutboxRecoveryError extends Error {
  constructor(path: string, cause: unknown) {
    super(`session persistence outbox disk replacement blocked; preserve and repair ${path}, then restart`, { cause });
    this.name = "PersistenceOutboxRecoveryError";
  }
}

/**
 * Keeps transcript appends away from a dead host pipe. The file is an
 * application-owned outbox, while SQLite remains exclusively host-owned.
 * Message ids make replay idempotent after a host restart.
 */
export class PersistenceOutbox {
  private readonly path: string;
  private readonly tempPath: string;
  private readonly logger: OutboxLogger;
  private entries: MessageAppend[] = [];
  private flushing: Promise<void> | null = null;
  private readonly drainListeners = new Set<() => void>();
  private persistChain = Promise.resolve();
  private readonly loaded: Promise<void>;
  private recoveryError: PersistenceOutboxRecoveryError | null = null;

  constructor(dataDir: string, logger: OutboxLogger) {
    this.path = join(dataDir, "session-message-outbox.json");
    this.tempPath = `${this.path}.tmp`;
    this.logger = logger;
    this.loaded = this.load();
  }

  async enqueue(
    entry: MessageAppend,
    getHost: () => HostProcess | null,
  ): Promise<void> {
    await this.loaded;
    const existing = this.entries.findIndex((item) => item.key === entry.key);
    if (existing >= 0) this.entries[existing] = entry;
    else {
      if (this.entries.length >= MAX_ENTRIES) await this.flush(getHost);
      if (this.entries.length >= MAX_ENTRIES) {
        this.logger("error", "session persistence outbox is full", {
          size: this.entries.length,
          max: MAX_ENTRIES,
        });
        return;
      }
      this.entries.push(entry);
    }
    await this.persist();
    void this.flush(getHost).catch((error: unknown) => {
      this.logger("error", "session persistence background flush failed", String(error));
    });
  }

  async flush(getHost: () => HostProcess | null): Promise<void> {
    await this.loaded;
    if (this.flushing) {
      await this.flushing;
      if (this.entries.length === 0) return;
    }
    if (this.flushing) return this.flushing;
    this.flushing = this.flushLoop(getHost).finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  /** Join the single FIFO writer only until this session is caught up. */
  async drainSession(sessionId: string, getHost: () => HostProcess | null, timeoutMs: number): Promise<boolean> {
    await this.assertRecoveryReady();
    if (!this.size(sessionId)) return true;
    return new Promise<boolean>((resolve, reject) => {
      const cleanup = () => {
        this.drainListeners.delete(check);
        clearTimeout(timer);
      };
      const check = () => {
        if (this.size(sessionId)) return;
        cleanup();
        resolve(true);
      };
      // A timeout only withdraws the waiter. The writer still owns the append.
      const timer = setTimeout(() => {
        cleanup();
        resolve(false);
      }, timeoutMs);
      this.drainListeners.add(check);
      this.flush(getHost).then(() => {
        cleanup();
        resolve(this.size(sessionId) === 0);
      }, (error: unknown) => {
        cleanup();
        reject(error);
      });
    });
  }

  /**
   * Drop queued appends for a session that the user deleted so a later
   * host-side stub recreate cannot resurrect it (D318).
   */
  async dropSession(sessionId: string): Promise<void> {
    await this.assertRecoveryReady();
    const next = this.entries.filter((entry) => entry.sessionId !== sessionId);
    if (next.length === this.entries.length) return;
    this.entries = next;
    await this.persist();
  }

  /** Admit destructive host operations only after recovery is known safe. */
  async assertRecoveryReady(): Promise<void> {
    await this.loaded;
    this.assertWritable();
  }

  size(sessionId?: string): number {
    return sessionId === undefined
      ? this.entries.length
      : this.entries.filter((entry) => entry.sessionId === sessionId).length;
  }

  private async flushLoop(getHost: () => HostProcess | null): Promise<void> {
    while (this.entries.length > 0) {
      // Do not acknowledge/remove pending rows while their recovery file is
      // unreadable or unpreserved. Enqueue keeps new snapshots in memory.
      this.assertWritable();
      const current = this.entries[0];
      const currentHost = getHost();
      if (!currentHost || !currentHost.isAvailable()) return;
      try {
        await currentHost.call("session.appendMessage", {
          sessionId: current.sessionId,
          message: current.message,
          turnId: current.turnId,
        });
      } catch (error) {
        // A duplicate message id means the host already has the row; drop it
        // and keep draining (D318/#560).
        if (isDuplicateMessageIdError(error)) {
          this.logger("warn", "session persistence flush skipped duplicate message id", {
            key: current.key,
            data: String(error),
          });
        } else if (isPoisonMessageError(error)) {
          // The host will reject this row forever (provenance / permission
          // on this message). Drop only this entry and keep draining so one
          // poisoned head cannot starve later transcript rows (D597).
          this.logger("warn", "session persistence flush dropped poisoned message", {
            key: current.key,
            data: String(error),
          });
        } else {
          // Transient failure (host busy/overloaded/pipe dead). Keep the head
          // and retry on the next enqueue.
          this.logger("warn", "session persistence flush paused", {
            key: current.key,
            data: String(error),
          });
          return;
        }
      }
      // A newer snapshot may have replaced this key while the host wrote it.
      // Only remove the exact entry acknowledged by that write.
      if (this.entries[0] === current) this.entries.shift();
      await this.persist();
      for (const check of this.drainListeners) check();
    }
  }

  private async load(): Promise<void> {
    let raw: Buffer;
    try {
      raw = await readFile(this.path);
    } catch (error: unknown) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        // An I/O failure says nothing about the file's validity. Never replace
        // an unread file, and do not mislabel it as corrupt.
        this.recoveryError = new PersistenceOutboxRecoveryError(this.path, error);
        this.logger("error", "session persistence outbox read failed", {
          error: String(error),
          recovery: String(this.recoveryError),
        });
      }
      return;
    }

    let recovered: MessageAppend[] = [];
    // Parser errors can embed file contents; expose only fixed stage reasons.
    let reason = "invalid UTF-8";
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
      reason = "invalid JSON";
      const parsed: unknown = JSON.parse(decoded);
      reason = "outbox must be an array";
      if (!Array.isArray(parsed)) throw new Error(reason);
      recovered = parsed.filter(isMessageAppend);
      reason = "outbox contains invalid entries";
      if (recovered.length !== parsed.length) throw new Error(reason);
      this.entries = recovered;
      return;
    } catch {
      const quarantinePath = `${this.path}.corrupt-${Date.now()}-${randomUUID()}`;
      try {
        // Exclusive creation prevents overwriting any previous recovery copy.
        // Preserve the original bytes, not decoded/re-serialized JSON. A failed
        // write/sync/close leaves the original authoritative and blocks writes.
        const file = await open(quarantinePath, "wx", 0o600);
        try {
          await file.writeFile(raw);
          await file.sync();
        } finally {
          await file.close();
        }
        this.logger("warn", "session persistence outbox quarantined", {
          path: quarantinePath,
          reason,
          recovered: recovered.length,
        });
      } catch (preserveError: unknown) {
        this.recoveryError = new PersistenceOutboxRecoveryError(this.path, preserveError);
        this.logger("error", "session persistence outbox recovery blocked", {
          path: this.path,
          reason,
          error: String(preserveError),
        });
      }
      // Salvage valid envelopes in their original order. Unusable bytes remain
      // in the original (on failure) or the quarantine copy (on success).
      this.entries = recovered;
    }
  }

  private assertWritable(): void {
    if (this.recoveryError) throw this.recoveryError;
  }

  private async persist(): Promise<void> {
    const write = this.persistChain.then(async () => {
      this.assertWritable();
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(this.tempPath, `${JSON.stringify(this.entries)}\n`, "utf8");
      await rename(this.tempPath, this.path);
    });
    this.persistChain = write.catch(() => undefined);
    await write;
  }
}

function isMessageAppend(entry: unknown): entry is MessageAppend {
  return typeof entry === "object" && entry !== null && !Array.isArray(entry)
    && "key" in entry && typeof entry.key === "string"
    && "sessionId" in entry && typeof entry.sessionId === "string"
    && "message" in entry
    && (!("turnId" in entry) || typeof entry.turnId === "string");
}

function isDuplicateMessageIdError(error: unknown): boolean {
  return /UNIQUE constraint failed: messages\.id/i.test(String(error));
}

/**
 * The host will reject this message on every retry. Match the host-core
 * provenance prefix in the JSON-RPC message body (append maps those failures
 * as INTERNAL). Do not treat PLUGIN_PERMISSION_DENIED or schema
 * INVALID_PARAMS as poison — those are a different surface, and serde
 * failures do not even put INVALID_PARAMS in the message text.
 */
function isPoisonMessageError(error: unknown): boolean {
  return /(?<![A-Z_])PERMISSION_DENIED:/i.test(String(error));
}
