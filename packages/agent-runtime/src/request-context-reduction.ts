import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { estimateTokens } from "./pi-runtime-estimates.js";
import { type AgentMessage } from "@earendil-works/pi-agent-core";

// Retain diagnostic field names for existing metadata consumers. Ordinary
// requests preserve history; only installed checkpoints replace a prefix.
export type RequestContextReductionDiagnostics = {
  originalTokens: number;
  reducedTokens: number;
  toolResultsShortened: number;
  thinkingBlocksRemoved: number;
  applied: boolean;
};

/**
 * Estimate the durable window without letting a request-local reduction lower
 * it. pi's `estimateContextTokens` intentionally trusts the newest successful
 * assistant usage. That is correct for one outbound request, but a reduced
 * request can report a much smaller usage than the complete transcript that we
 * still retain. Taking the strongest usage base in this checkpoint generation
 * and adding the messages after it gives us a monotonic durable ledger. A
 * compaction naturally resets the ledger because `buildSessionContext` removes
 * the covered messages and starts with the new checkpoint summary.
 */
export function estimateDurableContextTokens(messages: AgentMessage[]): number {
  let trailingTokens = 0;
  let strongest = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.role === "assistant" &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "error" &&
      message.usage
    ) {
      const usageTokens = calculateContextTokens(message.usage);
      if (usageTokens > 0) {
        strongest = Math.max(strongest, usageTokens + trailingTokens);
      }
    }
    trailingTokens += estimateTokens(message);
  }
  return Math.max(strongest, trailingTokens);
}
