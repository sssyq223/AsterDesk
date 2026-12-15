import type { HostProcess } from "../host-process";
import type { PersistenceOutbox } from "../persistence-outbox";

const PROMPT_DRAIN_TIMEOUT_MS = 5_000;

/** Direct user appends must never pass queued replies from the previous turn. */
export async function awaitPreviousTurnWrites(
  outbox: PersistenceOutbox,
  sessionId: string,
  getHost: () => HostProcess | null,
): Promise<void> {
  try {
    if (await outbox.drainSession(sessionId, getHost, PROMPT_DRAIN_TIMEOUT_MS)) return;
  } catch (cause) {
    throw Object.assign(new Error("Session persistence unavailable", { cause }), { errorCode: "APP_DEGRADED" });
  }
  throw Object.assign(new Error("Session messages are still being saved. Retry shortly."), {
    errorCode: "APP_DEGRADED",
    data: { sessionPersistencePending: true },
  });
}

/** Called while holding the session operation lock, before any turn/message write. */
export function assertPromptAdmission(activeTurnId: string | undefined, replacingHistory: boolean): void {
  if (activeTurnId && !replacingHistory) {
    throw Object.assign(new Error("Session already has an active turn; this input was not accepted"), {
      errorCode: "AGENT_BUSY",
    });
  }
}
