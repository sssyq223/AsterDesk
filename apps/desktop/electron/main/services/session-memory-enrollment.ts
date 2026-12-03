type HostMemoryClient = {
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>;
};

const MAX_ENROLLED_SESSIONS = 100;

/**
 * Enroll a newly created user conversation into active memory without changing
 * the application-wide pause switch (`enabled`). When the 100-session cap is
 * full (often due to deleted historical sessions), retry once via `sessionIds`
 * so the host prunes stale deleted ids and retains the newest conversations.
 * Never throws so session creation is never blocked by memory settings.
 */
export async function enrollNewSessionMemory(
  host: HostMemoryClient,
  sessionId: string,
  onError?: (error: unknown) => void,
): Promise<boolean> {
  const id = sessionId.trim();
  if (!id) return false;
  try {
    await host.call("memory.settings.set", {
      sessionEnrollment: { id, enrolled: true },
    });
    return true;
  } catch (firstError) {
    try {
      const current = await host.call<{ sessionIds?: unknown }>("memory.settings.get", {
        sessionId: id,
      });
      const existing = Array.isArray(current?.sessionIds)
        ? current.sessionIds.filter(
            (item): item is string => typeof item === "string" && item !== id,
          )
        : [];
      const next = [...existing.slice(-(MAX_ENROLLED_SESSIONS - 1)), id];
      await host.call("memory.settings.set", { sessionIds: next });
      return true;
    } catch (fallbackError) {
      onError?.(fallbackError ?? firstError);
      return false;
    }
  }
}
