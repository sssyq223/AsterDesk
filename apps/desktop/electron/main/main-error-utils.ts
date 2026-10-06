import { ErrorCodes } from "@asterdesk/shared";

/** One-line message for an error of unknown shape, for user-facing lists. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 300);
  return String(error).slice(0, 300);
}

/** Whether a rejection only reports that the host transport is unavailable. */
export function isHostUnavailable(error: unknown): boolean {
  return (
    (error as { errorCode?: string } | null | undefined)?.errorCode ===
    ErrorCodes.HOST_UNAVAILABLE
  );
}
