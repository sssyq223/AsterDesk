/**
 * Project pi session entries into the model context.
 *
 * pi 0.85 moved `buildSessionContext` off the public package export and made
 * the remaining helper async for custom-entry projectors. AsterDesk
 * synthesizes only message and compaction entries, so the projection stays
 * synchronous and keeps the `{ messages }` shape the runtime already uses.
 *
 * The slice-from-latest-compaction and compactionSummary-before-retainedTail
 * order are copied from pi-agent-core; D203 depends on that order. Retained
 * reasoning turns (#296) sit between the summary and the user tail so strict
 * DeepSeek relays still see real thinking without replaying tool-call pairs.
 */

import {
  createBranchSummaryMessage,
  createCompactionSummaryMessage,
  type AgentMessage,
  type Entry,
} from "@earendil-works/pi-agent-core";
import {
  retainedReasoningFromDetails,
  retainedReasoningToMessages,
  type ReasoningReplayIdentity,
} from "./reasoning-replay.js";
import { replayRetainedUserMessages } from "./compaction-tail.js";

/**
 * Failed, aborted, and deferred assistants are transcript rows, not context.
 * An assistant with no content blocks is not worth resending either: the
 * runtime never appends one live, a restored transcript drops them, and a
 * provider would reject or silently skip it (D446).
 */
function isContextMessage(message: AgentMessage): boolean {
  return (
    message.role !== "assistant" ||
    (message.stopReason !== "error" &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "deferred" &&
      message.content.length > 0)
  );
}

/**
 * Provider usage on a retained tail belongs to the pre-compaction request.
 * It is an absolute context size, so replaying it after the checkpoint makes
 * the durable occupancy look as large as the old window. Usage for messages
 * written after the checkpoint remains intact because those messages do not
 * pass through this projector.
 */
function stripRetainedTailUsage(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant" || !message.usage) return message;
  const { usage: _usage, ...withoutUsage } = message;
  return withoutUsage as AgentMessage;
}

/**
 * Codex keeps a bounded copy of historical user messages beside its rolling
 * summary. AsterDesk stores those anchors in the checkpoint details so the
 * normal retained tail can remain a provider-valid contiguous tool window.
 */
function retainedUserMessagesFromDetails(details: unknown): AgentMessage[] {
  if (typeof details !== "object" || details === null) return [];
  return (
    replayRetainedUserMessages(
      (details as { retainedUserMessages?: unknown }).retainedUserMessages,
    ) ?? []
  );
}

type ToolCallBlock = Extract<
  Extract<AgentMessage, { role: "assistant" }>["content"][number],
  { type: "toolCall" }
>;

type PendingToolTurn = {
  assistant: Extract<AgentMessage, { role: "assistant" }>;
  calls: Map<string, ToolCallBlock>;
  results: Array<Extract<AgentMessage, { role: "toolResult" }>>;
};

/**
 * Responses-style APIs reject a function_call_output when its function_call
 * is not present in the same request. A compaction boundary, an interrupted
 * tool, or an older persisted transcript can leave exactly that shape behind.
 * Keep only complete assistant-call/result groups before handing context to
 * the provider. This is deliberately provider-neutral: Chat Completions and
 * Anthropic also accept the resulting normal message sequence.
 */
export function normalizeToolCallPairs(messages: AgentMessage[]): AgentMessage[] {
  const normalized: AgentMessage[] = [];
  let pending: PendingToolTurn | undefined;

  const callParts = (id: string): string[] =>
    id.split("|").filter((part) => part.length > 0);
  const callsMatch = (left: string, right: string): boolean => {
    if (left === right) return true;
    const rightParts = new Set(callParts(right));
    return callParts(left).some((part) => rightParts.has(part));
  };

  const flushPending = () => {
    const current = pending;
    if (!current) return;
    pending = undefined;
    const content = current.assistant.content.filter((block) => {
      if (block.type !== "toolCall") return true;
      return current.results.some((result) =>
        callsMatch(block.id, result.toolCallId),
      );
    });
    const validResults = current.results.filter((result) => {
      return [...current.calls.keys()].some((id) =>
        callsMatch(id, result.toolCallId),
      );
    });
    if (validResults.length > 0) {
      normalized.push({
        ...current.assistant,
        content,
        stopReason: "toolUse",
      });
      normalized.push(...validResults);
    } else if (content.some((block) => block.type !== "toolCall")) {
      normalized.push({
        ...current.assistant,
        content: content.filter((block) => block.type !== "toolCall"),
        stopReason: "stop",
      });
    }
  };

  for (const message of messages) {
    if (message.role === "assistant") {
      const calls = message.content.filter(
        (block): block is ToolCallBlock => block.type === "toolCall",
      );
      if (calls.length > 0) {
        flushPending();
        pending = {
          assistant: message,
          calls: new Map(calls.map((call) => [call.id, call])),
          results: [],
        };
      } else {
        flushPending();
        normalized.push(message);
      }
      continue;
    }
    if (message.role === "toolResult") {
      if (!pending) continue;
      if ([...pending.calls.keys()].some((id) =>
        callsMatch(id, message.toolCallId),
      )) {
        pending.results.push(message);
      }
      continue;
    }
    flushPending();
    normalized.push(message);
  }
  flushPending();
  return normalized;
}

export function buildContextEntries(pathEntries: readonly Entry[]): Entry[] {
  for (let index = pathEntries.length - 1; index >= 0; index--) {
    const entry = pathEntries[index];
    if (entry?.type === "compaction") {
      return [entry, ...pathEntries.slice(index + 1)];
    }
  }
  return [...pathEntries];
}

export function sessionEntryToContextMessages(
  entry: Entry,
  identity?: ReasoningReplayIdentity,
): AgentMessage[] {
  switch (entry.type) {
    case "message":
      return isContextMessage(entry.message) ? [entry.message] : [];
    case "compaction":
      return [
        createCompactionSummaryMessage(
          entry.summary,
          entry.tokensBefore,
          entry.timestamp,
        ),
        ...(identity?.requiresCompletionsReasoningReplay === false
          ? []
          : retainedReasoningToMessages(
              retainedReasoningFromDetails(entry.details),
              entry.timestamp,
              identity,
            )),
        ...retainedUserMessagesFromDetails(entry.details),
        ...entry.retainedTail
          .filter(isContextMessage)
          .map(stripRetainedTailUsage),
      ];
    case "branch_summary":
      return entry.summary
        ? [
            createBranchSummaryMessage(
              entry.summary,
              entry.fromId,
              entry.timestamp,
            ),
          ]
        : [];
    case "custom":
      return [];
  }
}

export function buildSessionContext(
  pathEntries: readonly Entry[],
  identity?: ReasoningReplayIdentity,
): {
  messages: AgentMessage[];
} {
  return {
    messages: normalizeToolCallPairs(
      buildContextEntries(pathEntries).flatMap((entry) =>
        sessionEntryToContextMessages(entry, identity),
      ),
    ),
  };
}
