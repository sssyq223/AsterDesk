import type {
  AgentEventEnvelope,
  SessionCollaborationWatchdogAlert,
} from "@asterdesk/shared";

export const WATCHDOG_CHECK_INTERVAL_MS = 10_000;
export const WATCHDOG_PERMISSION_WAIT_MS = 30_000;
export const WATCHDOG_STALL_SILENCE_MS = 120_000;

type TrackedDispatch = {
  sessionId: string;
  messageId: string;
  title: string;
  startedAt: number;
  lastActivityAt: number;
  lastToolName?: string;
  waitingPermissionSince?: number;
  alertedPermission: boolean;
  alertedStall: boolean;
};

export type SessionCollaborationWatchdogOptions = {
  onAlert: (alert: SessionCollaborationWatchdogAlert) => void;
  now?: () => number;
  checkIntervalMs?: number;
  permissionWaitMs?: number;
  stallSilenceMs?: number;
};

/**
 * Event-driven, zero-token watchdog for active delegated SessionTask workers.
 * Healthy long-running work that keeps producing agent/tool events stays quiet;
 * only prolonged permission waits or silent stalls surface an alert.
 */
export function createSessionCollaborationWatchdog(
  options: SessionCollaborationWatchdogOptions,
) {
  const now = options.now ?? (() => Date.now());
  const checkIntervalMs = options.checkIntervalMs ?? WATCHDOG_CHECK_INTERVAL_MS;
  const permissionWaitMs = options.permissionWaitMs ?? WATCHDOG_PERMISSION_WAIT_MS;
  const stallSilenceMs = options.stallSilenceMs ?? WATCHDOG_STALL_SILENCE_MS;

  const tracked = new Map<string, TrackedDispatch>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  const ensureTimer = () => {
    if (disposed || timer || tracked.size === 0) return;
    timer = setInterval(evaluate, checkIntervalMs);
    timer.unref?.();
  };

  const stopTimerIfIdle = () => {
    if (tracked.size > 0 || !timer) return;
    clearInterval(timer);
    timer = undefined;
  };

  const evaluate = () => {
    if (disposed || tracked.size === 0) return;
    const current = now();
    for (const entry of tracked.values()) {
      const elapsedMs = Math.max(0, current - entry.startedAt);
      if (entry.waitingPermissionSince !== undefined) {
        const silentMs = Math.max(0, current - entry.waitingPermissionSince);
        if (!entry.alertedPermission && silentMs >= permissionWaitMs) {
          entry.alertedPermission = true;
          options.onAlert({
            kind: "waiting_permission",
            sessionId: entry.sessionId,
            messageId: entry.messageId,
            title: entry.title,
            elapsedMs,
            silentMs,
            ...(entry.lastToolName ? { toolName: entry.lastToolName } : {}),
          });
        }
        continue;
      }

      const silentMs = Math.max(0, current - entry.lastActivityAt);
      if (!entry.alertedStall && silentMs >= stallSilenceMs) {
        entry.alertedStall = true;
        options.onAlert({
          kind: "stalled",
          sessionId: entry.sessionId,
          messageId: entry.messageId,
          title: entry.title,
          elapsedMs,
          silentMs,
          ...(entry.lastToolName ? { toolName: entry.lastToolName } : {}),
        });
      }
    }
  };

  const track = (info: { sessionId: string; messageId: string; title?: string }) => {
    if (disposed || !info.sessionId || !info.messageId) return;
    const timestamp = now();
    tracked.set(info.sessionId, {
      sessionId: info.sessionId,
      messageId: info.messageId,
      title: info.title?.trim() || info.sessionId,
      startedAt: timestamp,
      lastActivityAt: timestamp,
      alertedPermission: false,
      alertedStall: false,
    });
    ensureTimer();
  };

  const untrack = (sessionId: string) => {
    if (!sessionId) return;
    tracked.delete(sessionId);
    stopTimerIfIdle();
  };

  const observeEvent = (envelope: AgentEventEnvelope) => {
    if (disposed) return;
    const entry = tracked.get(envelope.sessionId);
    if (!entry) return;
    const timestamp = now();
    const event = envelope.event;
    switch (event.type) {
      case "tool_start":
        entry.lastActivityAt = timestamp;
        entry.lastToolName = event.toolName;
        entry.waitingPermissionSince = undefined;
        entry.alertedPermission = false;
        entry.alertedStall = false;
        break;
      case "tool_call_delta":
      case "tool_update":
        entry.lastActivityAt = timestamp;
        entry.waitingPermissionSince = undefined;
        entry.alertedPermission = false;
        entry.alertedStall = false;
        break;
      case "tool_end":
        entry.lastActivityAt = timestamp;
        entry.lastToolName = undefined;
        entry.waitingPermissionSince = undefined;
        entry.alertedPermission = false;
        entry.alertedStall = false;
        break;
      case "tool_permission_request":
        entry.lastActivityAt = timestamp;
        entry.lastToolName = event.request.toolName;
        entry.waitingPermissionSince = entry.waitingPermissionSince ?? timestamp;
        entry.alertedStall = false;
        break;
      case "asktool_request":
        entry.lastActivityAt = timestamp;
        entry.waitingPermissionSince = entry.waitingPermissionSince ?? timestamp;
        entry.alertedStall = false;
        break;
      case "message_start":
      case "message_update":
      case "message_end":
      case "status":
      case "compaction_start":
      case "compaction_end":
        entry.lastActivityAt = timestamp;
        entry.waitingPermissionSince = undefined;
        entry.alertedPermission = false;
        entry.alertedStall = false;
        break;
      case "agent_end":
      case "turn_end":
      case "error":
        untrack(envelope.sessionId);
        break;
      default:
        break;
    }
  };

  const dispose = () => {
    disposed = true;
    tracked.clear();
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  return {
    track,
    untrack,
    observeEvent,
    evaluate,
    dispose,
    size: () => tracked.size,
  };
}
