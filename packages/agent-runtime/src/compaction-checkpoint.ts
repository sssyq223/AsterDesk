import { checkpointGeneration, type ContextCompactionRecord } from "@asterdesk/shared";

/** Stamp a checkpoint's generation without dropping opaque producer details. */
export function checkpointDetailsWithGeneration(
  details: unknown,
  previous?: ContextCompactionRecord,
): Record<string, unknown> {
  const base =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as Record<string, unknown>)
      : details === undefined
        ? {}
        : { value: details };
  return {
    ...base,
    generation: previous ? checkpointGeneration(previous.details) + 1 : 1,
  };
}
