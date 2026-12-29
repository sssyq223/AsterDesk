import { estimateTokens as estimatePiTokens } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";

// Preserve desktop system/tool accounting. Pi's compaction estimator
// uses the same four-character window heuristic for ordinary messages.
export function estimateTokens(message: AgentMessage): number {
  return message.role === "system" ? estimateMessageTokens(message) : estimatePiTokens(message);
}

export function estimateContextTokens(messages: AgentMessage[]) {
  let trailingTokens = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "assistant" && message.usage &&
        message.stopReason !== "error" && message.stopReason !== "aborted") {
      const usageTokens = calculateContextTokens(message.usage);
      if (usageTokens > 0) return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: index };
    }
    trailingTokens += estimateTokens(message);
  }
  return { tokens: trailingTokens, usageTokens: 0, trailingTokens, lastUsageIndex: null };
}
