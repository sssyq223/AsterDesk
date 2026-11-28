export type ToolLifecycle = {
  toolStatus?: string;
  status?: string;
  toolCompletedAt?: string;
};

/** Explicit tool completion wins over a stale message streaming flag. */
export function isToolRunning(message: ToolLifecycle): boolean {
  if (message.toolCompletedAt) return false;
  if (message.toolStatus) return message.toolStatus === "running";
  return message.status === "streaming";
}
