// Adapted from PI-Desktop agent-runtime (pi-runtime-messages.ts), LGPL-3.0.
import { convertToLlm as convertPiMessages } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

export type CompactionSummaryMessage = Extract<AgentMessage, { role: "compactionSummary" }> & {
  resumeActiveTurn?: true;
};
export type BranchSummaryMessage = Extract<AgentMessage, { role: "branchSummary" }>;
export type CustomMessage = Extract<AgentMessage, { role: "custom" }>;

const ACTIVE_TURN_SUMMARY_PREFIX =
  "This harness-generated checkpoint is newer than the original request above. " +
  "That request defines the goal, not the current state. Continue from the first unchecked step below; " +
  "do not restart completed work. Follow any newer user message that comes after this checkpoint.\n\n<summary>\n";
function normalizeTimestamp(timestamp: string | number): number {
  return typeof timestamp === "number" ? timestamp : new Date(timestamp).getTime();
}

export function createCompactionSummaryMessage(
  summary: string,
  tokensBefore: number,
  timestamp: string | number,
  resumeActiveTurn = false,
): CompactionSummaryMessage {
  return {
    role: "compactionSummary",
    summary,
    ...(resumeActiveTurn ? { resumeActiveTurn: true } : {}),
    tokensBefore,
    timestamp: normalizeTimestamp(timestamp),
  };
}

export function createBranchSummaryMessage(
  summary: string,
  fromId: string | null,
  timestamp: string | number,
): BranchSummaryMessage {
  return {
    role: "branchSummary",
    summary,
    fromId,
    timestamp: normalizeTimestamp(timestamp),
  };
}

/** Only active checkpoints override Pi's provider projection. */
export function convertToLlm(messages: AgentMessage[]): Message[] {
  const active = (message: AgentMessage): message is CompactionSummaryMessage & { resumeActiveTurn: true } =>
    message.role === "compactionSummary" && "resumeActiveTurn" in message && message.resumeActiveTurn === true;
  if (!messages.some(active)) return convertPiMessages(messages);
  return convertPiMessages(messages.map((message): AgentMessage => {
    if (!active(message)) return message;
    return {
      role: "user",
      content: [{ type: "text", text: `${ACTIVE_TURN_SUMMARY_PREFIX}${message.summary}\n</summary>` }],
      timestamp: message.timestamp,
    };
  }));
}

/** Match pi-ai's `contentText` projection while accepting hosted-search blocks. */
export function textFromContent(content: unknown, separator = "\n"): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: unknown) => {
    if (!block || typeof block !== "object") return [];
    if (Reflect.get(block, "type") !== "text") return [];
    const text = Reflect.get(block, "text");
    return typeof text === "string" ? [text] : [];
  }).join(separator);
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

/** Pi 1.10 text summaries use visible evidence. Replay retains its original blocks. */
export function serializeConversation(messages: Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const content = textFromContent(message.content, "");
      if (content) parts.push(`[User]: ${content}`);
      continue;
    }
    if (message.role === "assistant") {
      const toolCalls: string[] = [];
      for (const block of message.content) {
        if (block.type === "toolCall") {
          const args = Object.entries(block.arguments)
            .map(([key, value]) => `${key}=${safeJsonStringify(value)}`)
            .join(", ");
          toolCalls.push(`${block.name}(${args})`);
        }
      }
      if (message.content.some((block) => block.type === "text")) {
        parts.push(`[Assistant]: ${textFromContent(message.content)}`);
      }
      if (toolCalls.length) parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
      continue;
    }
    if (message.role === "toolResult") {
      const content = textFromContent(message.content, "");
      if (content) parts.push(`[Tool result]: ${truncateForSummary(content, 2_000)}`);
    }
  }
  return parts.join("\n\n");
}
