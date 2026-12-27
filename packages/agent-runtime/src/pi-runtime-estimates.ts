import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";

// Keep the 0.85.1 window boundaries. The provider estimator now uses
// 3.5 characters per token, while retained windows use four.
export function estimateTokens(message: AgentMessage): number {
  let chars = 0;
  switch (message.role) {
    case "system": return estimateMessageTokens(message);
    case "branchSummary":
    case "compactionSummary": chars = message.summary.length; break;
    case "bashExecution": chars = message.command.length + message.output.length; break;
    case "assistant":
      for (const part of message.content) {
        if (part.type === "text") chars += part.text.length;
        if (part.type === "thinking") chars += part.thinking.length;
        if (part.type === "toolCall") chars += part.name.length + JSON.stringify(part.arguments).length;
      }
      break;
    default:
      if (typeof message.content === "string") chars = message.content.length;
      else for (const part of message.content) {
        if (part.type === "text") chars += part.text.length;
        if (part.type === "image") chars += 4800;
      }
  }
  return Math.ceil(chars / 4);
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
