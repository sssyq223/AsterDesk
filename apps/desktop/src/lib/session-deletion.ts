import type { SessionSummary } from "@asterdesk/shared";

/** Renderer-only tombstones: never persisted as successful deletion receipts. */
export type SessionDeletionStates = Record<string, "pending" | "deleted">;

export function visibleAfterSessionDeletion(
  sessions: SessionSummary[],
  deletions: SessionDeletionStates | undefined,
): SessionSummary[] {
  if (!deletions || Object.keys(deletions).length === 0) return sessions;
  return sessions.filter(session => !deletions[session.id]);
}
