export const DEFAULT_RPC_TIMEOUT_MS = 130_000;
export const PERMISSION_TIMEOUT_MS = 120_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const COMMAND_RPC_BUFFER_MS = 10_000;
export const DEFAULT_BASH_RPC_TIMEOUT_MS =
  PERMISSION_TIMEOUT_MS + DEFAULT_COMMAND_TIMEOUT_MS + COMMAND_RPC_BUFFER_MS;
/** Mirrors the sidecar stream watchdog used by provider requests. */
export const STREAM_IDLE_TIMEOUT_MS = 180_000;
/** Mirrors the compaction-summary retry budget. */
export const COMPACTION_SUMMARY_MAX_RETRIES = 2;
export const COMPACTION_SUMMARY_RETRY_BUDGET_MS = 6_000;
/**
 * Manual compaction is a blocking RPC around a model summary request. Give it
 * enough time for every bounded stream attempt plus retry backoff, while
 * keeping the normal RPC deadline unchanged for other methods.
 */
export const AGENT_COMPACT_RPC_TIMEOUT_MS =
  (1 + COMPACTION_SUMMARY_MAX_RETRIES) * STREAM_IDLE_TIMEOUT_MS +
  COMPACTION_SUMMARY_RETRY_BUDGET_MS +
  COMMAND_RPC_BUFFER_MS;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Transport deadline errors produced by the local RPC layers. */
export function isRpcTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^(?:host|sidecar|parent host proxy) RPC timeout: /.test(message);
}

/**
 * Return the transport deadline for an RPC call. Bash includes the permission
 * wait, the effective command timeout, and transport slack. Every call has a
 * finite deadline so a lost response cannot leave a pending promise forever.
 */
export function rpcTimeoutMs(
  method: string,
  params: unknown,
): number {
  if (method === "agent.configureModel") return 5_000;
  if (method === "agent.compact") return AGENT_COMPACT_RPC_TIMEOUT_MS;
  if (method !== "tools.execute") return DEFAULT_RPC_TIMEOUT_MS;

  const input = isRecord(params) ? params : undefined;
  if (input?.toolName !== "Bash") return DEFAULT_RPC_TIMEOUT_MS;
  if (input?.timeoutMs === undefined) return DEFAULT_BASH_RPC_TIMEOUT_MS;

  const commandTimeoutMs = input.timeoutMs;
  if (
    typeof commandTimeoutMs !== "number" ||
    !Number.isFinite(commandTimeoutMs) ||
    commandTimeoutMs <= 0
  ) {
    return DEFAULT_BASH_RPC_TIMEOUT_MS;
  }

  return Math.min(
    MAX_TIMER_DELAY_MS,
    PERMISSION_TIMEOUT_MS + Math.ceil(commandTimeoutMs) + COMMAND_RPC_BUFFER_MS,
  );
}
