import { mkdir, appendFile, stat, rename, rm } from "node:fs/promises";
import { join } from "node:path";

const EVENTS = new Set(["start", "first-frame", "end", "frame", "scroll", "input", "resize", "mutation", "write-bottom", "load-older", "restore-history", "reveal-pane", "submitted-placement"]);
const NUMBERS = ["ms", "top", "height", "viewport", "width", "body", "inset", "count"] as const;
const OPTIONAL_NUMBERS = ["runway", "viewportTop", "contentTop", "anchor", "anchorTop", "anchorDocumentTop", "anchorHeight", "gap", "dropped", "frames", "dockH", "dockVar", "dockRev"] as const;
const FLAGS = ["loading", "more", "running", "older"] as const;
const OPTIONAL_FLAGS = ["input", "focused", "anchorPresent", "geometryReused", "revealed", "dockPub"] as const;
/** Bounded labels: a mutation target, dock row heights, and an owning session. */
const LABELS = {
  mut: /^[A-Za-z0-9 .#_@[\]|+~\-]{0,180}$/,
  dockRows: /^[0-9,]{0,40}$/,
  dockOwner: /^[a-f0-9]{0,8}$/i,
} as const;

/** Copy only bounded geometry. Never serialize arbitrary renderer objects. */
export function sanitizeScrollDiagnostics(value: unknown): object | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  if (typeof input.capture !== "string" || !/^[a-f0-9-]{36}$/i.test(input.capture) ||
      typeof input.startedAt !== "number" || !Number.isFinite(input.startedAt) ||
      !Array.isArray(input.samples) || input.samples.length < 1 || input.samples.length > 120) return null;
  const samples = [];
  for (const value of input.samples) {
    if (!value || typeof value !== "object") return null;
    const row = value as Record<string, unknown>;
    if (typeof row.event !== "string" || !EVENTS.has(row.event)) return null;
    const clean: Record<string, string | number | boolean> = { event: row.event };
    for (const key of NUMBERS) {
      const number = row[key];
      if (typeof number !== "number" || !Number.isFinite(number) || Math.abs(number) > 1e9) return null;
      clean[key] = number;
    }
    for (const key of FLAGS) {
      if (typeof row[key] !== "boolean") return null;
      clean[key] = row[key];
    }
    for (const key of OPTIONAL_NUMBERS) {
      if (row[key] === undefined) continue;
      const number = row[key];
      if (typeof number !== "number" || !Number.isFinite(number) || Math.abs(number) > 1e9) return null;
      clean[key] = number;
    }
    for (const key of OPTIONAL_FLAGS) {
      if (row[key] === undefined) continue;
      if (typeof row[key] !== "boolean") return null;
      clean[key] = row[key];
    }
    for (const [key, pattern] of Object.entries(LABELS)) {
      const label = row[key];
      if (label === undefined) continue;
      if (typeof label !== "string" || !pattern.test(label)) return null;
      clean[key] = label;
    }
    if (typeof row.messageId === "string" && /^[a-f0-9-]{36}$/i.test(row.messageId)) clean.messageId = row.messageId;
    samples.push(clean);
  }
  const sessionId = typeof input.sessionId === "string" && /^[a-f0-9-]{36}$/i.test(input.sessionId) ? input.sessionId : undefined;
  return { version: 3, capture: input.capture, sessionId, startedAt: input.startedAt, samples };
}

export function createScrollDiagnosticWriter(dataDir: string) {
  const directory = join(dataDir, "logs");
  const file = join(directory, "scroll-diagnostics.jsonl");
  let tail = Promise.resolve();
  let pending = 0;
  let windowStart = 0;
  let batches = 0;
  return (value: unknown): Promise<boolean> => {
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; batches = 0; }
    if (pending >= 8 || batches++ >= 12) return Promise.resolve(false);
    const sanitized = sanitizeScrollDiagnostics(value);
    if (!sanitized) return Promise.resolve(false);
    const line = JSON.stringify(sanitized) + "\n";
    if (Buffer.byteLength(line) > 64 * 1024) return Promise.resolve(false);
    pending++;
    const job = tail.then(async () => {
      await mkdir(directory, { recursive: true });
      const size = await stat(file).then(info => info.size).catch(() => 0);
      if (size + Buffer.byteLength(line) > 2 * 1024 * 1024) {
        await rm(file + ".1", { force: true });
        await rename(file, file + ".1");
      }
      await appendFile(file, line, "utf8");
    });
    tail = job.catch(() => {});
    return job.then(() => true, () => false).finally(() => { pending--; });
  };
}
