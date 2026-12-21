import { isRecord } from "./agent-messages.js";

export type AssistantReconciliationOutcome = {
  status: "skipped" | "saved" | "unchanged" | "rejected" | "failed";
  counts?: { saved: number; candidates: number; duplicates: number; rejected: number };
  error?: "rpc_failed" | "invalid_response";
};

/** Only safe aggregate diagnostics cross into the compaction checkpoint. */
export async function reconcileAssistantCandidates(
  submit: () => Promise<unknown>,
): Promise<AssistantReconciliationOutcome> {
  let response: unknown;
  try {
    response = await submit();
  } catch {
    return { status: "failed", error: "rpc_failed" };
  }
  if (!isRecord(response) || response.ok !== true) {
    return { status: "failed", error: "invalid_response" };
  }
  const count = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const saved = count(response.saved);
  const candidates = count(response.candidates);
  const rejected = count(response.rejected);
  // Older Hosts omit duplicates; no other aggregate field is optional.
  const duplicates = response.duplicates === undefined ? 0 : count(response.duplicates);
  if (saved === undefined || candidates === undefined || rejected === undefined || duplicates === undefined) {
    return { status: "failed", error: "invalid_response" };
  }
  const counts = { saved, candidates, duplicates, rejected };
  if (saved + candidates > 0) return { status: "saved", counts };
  if (rejected > 0) return { status: "rejected", counts };
  return { status: "unchanged", counts };
}
