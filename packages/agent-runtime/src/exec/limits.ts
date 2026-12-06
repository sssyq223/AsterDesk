export const EXEC_TOOL_NAME = "exec";
export const EXEC_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Read", "ReadContext", "Glob", "Grep",
]);

export const EXEC_LIMITS = {
  maxCodeChars: 32 * 1024,
  memoryLimitBytes: 64 * 1024 * 1024,
  defaultTimeoutMs: 60_000,
  maxTimeoutMs: 120_000,
  maxCalls: 32,
  maxConcurrentCalls: 8,
  maxArgumentBytes: 64 * 1024,
  maxRecordedArgumentChars: 2 * 1024,
  defaultOutputChars: 32 * 1024,
  maxOutputChars: 64 * 1024,
  maxWorkers: 2,
} as const;

export type ExecCallRecord = {
  id: string;
  name: string;
  status: "running" | "ok" | "error" | "cancelled";
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  arguments?: unknown;
  argumentsChars?: number;
  error?: string;
};

export type ExecDetails = {
  status: "running" | "completed" | "failed";
  calls: ExecCallRecord[];
  complete: boolean;
  truncated?: boolean;
  errorKind?: string;
};
