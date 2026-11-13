import { mkdir, appendFile, stat, rename, rm } from "node:fs/promises";
import { join } from "node:path";

const EVENTS = new Set(["switch", "start", "stop", "sample", "state", "input", "send-attempt", "rpc-start", "rpc-end", "rpc-pending", "runtime", "unresponsive", "responsive", "suspend", "resume"]);
const PHASES = new Set(["idle", "running", "starting", "waiting-model", "preparing", "compacting", "recovering", "retrying", "waiting-subagents"]);
const NUMBERS = new Set(["traceId", "elapsedMs", "offsetMs", "guestId", "revision", "guestFrameMs", "guestNowMs", "navigationStartMs", "loadEndMs", "guestLongTasks", "guestLongTaskMaxMs", "width", "height", "at", "uptimeMs", "durationMs", "id", "pid", "heapBytes", "heapLimitBytes", "rssBytes", "cpuPercent", "workingSetBytes", "privateBytes", "loopMaxMs", "loopP99Ms", "heartbeatAgeMs", "longTasks", "longTaskMaxMs", "longTaskTotalMs", "inputCount", "inputMaxMs", "messages", "retainedPanes", "retainedMessages", "readingViews", "runningSessions", "mountedRows", "markers", "pendingRpc", "oldestRpcMs", "dropped", "activityAgeMs", "lastContentChars", "retryAttempt", "sequence"]);
const UUID = /^[a-f0-9-]{36}$/i;

/** Fixed fields only: never persist renderer objects, errors, paths or content. */
export function sanitizePerformanceRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.event !== "string" || !EVENTS.has(row.event)) return null;
  const clean: Record<string, unknown> = { event: row.event };
  for (const key of NUMBERS) {
    const n = row[key];
    if (typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1e15) clean[key] = n;
  }
  for (const key of ["sessionId", "selectingSessionId", "rendererId"]) {
    if (typeof row[key] === "string" && UUID.test(row[key] as string)) clean[key] = row[key];
  }
  for (const key of ["visible", "focused", "ok", "running"]) if (typeof row[key] === "boolean") clean[key] = row[key];
  if (["select-start", "cache-commit", "detail-request", "detail-received", "detail-prepared", "detail-commit",
    "cache-frame", "detail-frame", "transcript-commit", "transcript-frame", "superseded", "renderer-longtask", "guest-created", "guest-snapshot",
    "guest-presented", "guest-layout-slow", "guest-dom-ready", "guest-loading-start", "guest-loading-stop",
    "guest-load-finish", "guest-probe-start", "guest-probe-end"].includes(row.stage as string)) clean.stage = row.stage;
  if (typeof row.phase === "string" && PHASES.has(row.phase)) clean.phase = row.phase;
  if (["first-output", "agent_start", "agent_end", "turn_start", "turn_end", "tool_start", "tool_end", "user_message_persisted"].includes(row.runtimeEvent as string)) clean.runtimeEvent = row.runtimeEvent;
  if (["user", "assistant", "tool", "system"].includes(row.lastRole as string)) clean.lastRole = row.lastRole;
  if (["complete", "streaming", "error"].includes(row.lastStatus as string)) clean.lastStatus = row.lastStatus;
  if (["keydown", "pointerdown", "click"].includes(row.inputKind as string)) clean.inputKind = row.inputKind;
  if (["Browser", "Tab", "GPU", "Utility", "other"].includes(row.processType as string)) clean.processType = row.processType;
  // Only fixed IPC operation paths, never renderer-provided channel-like text.
  if (typeof row.operation === "string" && /^asterdesk\/(session\/(get|list|delete)|agent\/(prompt|steer|stop|queue\/push)|composer\/pasteFiles)$/.test(row.operation)) clean.operation = row.operation;
  return clean;
}

/** Four 8 MiB files and at most eight queued batches; disk failures are nonfatal. */
export function createPerformanceWriter(dataDir: string, runId: string, build: string, maxBytes = 8 * 1024 * 1024) {
  const dir = join(dataDir, "logs");
  const file = join(dir, "performance-diagnostics.jsonl");
  let tail = Promise.resolve();
  let pending = 0;
  let dropped = 0;
  let sequence = 0;
  return (source: "main" | "renderer", values: unknown[]): Promise<boolean> => {
    if (values.length > 64 || pending >= 8) { dropped++; return Promise.resolve(false); }
    const rows = values.map(sanitizePerformanceRecord).filter((r): r is Record<string, unknown> => r !== null);
    if (!rows.length) return Promise.resolve(false);
    const text = rows.map(row => JSON.stringify({ ...row, version: 1, ts: new Date().toISOString(), runId, build, source, sequence: ++sequence, writerDropped: dropped }) + "\n").join("");
    if (Buffer.byteLength(text) > 64 * 1024) { dropped++; return Promise.resolve(false); }
    pending++;
    const job = tail.then(async () => {
      await mkdir(dir, { recursive: true });
      const size = await stat(file).then(info => info.size).catch(() => 0);
      if (size && size + Buffer.byteLength(text) > maxBytes) {
        await rm(file + ".3", { force: true });
        for (let i = 2; i >= 0; i--) {
          await rename(i ? `${file}.${i}` : file, `${file}.${i + 1}`).catch(error => {
            if (error.code !== "ENOENT") throw error;
          });
        }
      }
      await appendFile(file, text, "utf8");
    });
    tail = job.catch(() => { dropped++; });
    return job.then(() => true, () => false).finally(() => { pending--; });
  };
}
