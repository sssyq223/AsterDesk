import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "../pi-runtime-estimates.js";
import { cloneSnapshot } from "../clone-snapshot.js";
import type { TrustedExtensionRunner } from "./runner.js";

/** Preserve the existing trusted `context` hook and compaction-veto owner contract. */
export async function extensionContext(messages: AgentMessage[], runner: TrustedExtensionRunner | undefined,
  guard: { owner: string } | undefined, check: () => void, hardLimit: (messages: AgentMessage[]) => number,
  enforceBudget = false,
): Promise<AgentMessage[]> {
  if (!guard && !runner?.hasHandlers("context") && !enforceBudget) return messages;
  let projectedBy: string | undefined;
  let failed = false;
  const result = await runner?.emit<{ messages?: AgentMessage[] }>("context",
    { type: "context", messages: cloneSnapshot(messages) },
    (_acc, next, owner) => { projectedBy = owner; return next; }, () => { failed = true; });
  if (guard) {
    check();
    if (failed || projectedBy !== guard.owner || !Array.isArray(result?.messages) || !result.messages.length) {
      throw new Error("CONTEXT_COMPACTION_FAILED: missing the required extension context projection");
    }
  }
  const projected = Array.isArray(result?.messages) ? result.messages : messages;
  if (guard || enforceBudget) {
    check();
    const limit = hardLimit(projected);
    const tokens = projected.reduce((total, message) => total + estimateTokens(message), 0);
    if (!Number.isFinite(tokens) || tokens >= limit) {
      throw new Error("CONTEXT_COMPACTION_FAILED: projected request exceeds the safe model budget");
    }
  }
  return projected;
}
