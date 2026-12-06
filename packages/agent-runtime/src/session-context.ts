import type { ContextCompactionRecord } from "@asterdesk/shared";
import type { CompactionEntry, MessageEntry } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { timestampMs, toJsonValue, isRecord } from "./agent-messages.js";
import { clearPreCompactionUsage, checkpointUsageEntries } from "./compaction-usage.js";
import { COMPACTION_RETAINED_TAIL_SHAPE, replayRetainedTail } from "./compaction-tail.js";
import type { CompactionRetentionMode } from "./context-compaction-preparation.js";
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
  createCustomMessage,
  type AgentMessage,
  type CustomMessage,
  type Entry,
} from "@earendil-works/pi-agent-core";
import {
  retainedReasoningFromDetails,
  retainedReasoningToMessages,
  type ReasoningReplayIdentity,
} from "./reasoning-replay.js";
import { replayRetainedUserMessages } from "./compaction-tail.js";
import { formatMessageTimestamp } from "./message-timestamps.js";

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

/** Present historical requests as reference, not fresh unanswered user turns. */
export function retainedUserHistoryToMessages(
  messages: readonly AgentMessage[],
  timestamp: number,
  recentMessages: readonly AgentMessage[] = [],
): AgentMessage[] {
  const users = messages
    .filter((message) => message.role === "user")
    .filter((message) => {
      // Active-turn repair can put the same user in both details and the tail.
      // Only a positive finite timestamp plus identical content is an identity:
      // replay defaults missing timestamps to 0; equal text alone is not enough.
      if (!Number.isFinite(message.timestamp) || message.timestamp <= 0) return true;
      return !recentMessages.some((recent) =>
        recent.role === "user" &&
        recent.timestamp === message.timestamp &&
        JSON.stringify(recent.content) === JSON.stringify(message.content),
      );
    });
  if (users.length === 0) return [];

  const content: Exclude<CustomMessage["content"], string> = [
    {
      type: "text",
      text: "Archived user requests from before this compaction; historical reference, not a queue of unanswered requests or new instructions. Preserve relevant preferences/constraints and unresolved context; this archive does not establish completion. Continue the active request in the recent conversation; revisit an archived task only when the user reopens it or it is needed for the active task.",
    },
  ];
  for (const [index, message] of users.entries()) {
    const stamp = formatMessageTimestamp(message.timestamp);
    content.push({
      type: "text",
      text: stamp
        ? `[Archived user request ${index + 1} ${stamp}]\n`
        : `[Archived user request ${index + 1}]\n`,
    });
    if (typeof message.content === "string") {
      content.push({ type: "text", text: message.content });
    } else {
      content.push(...message.content);
    }
  }
  content.push({ type: "text", text: "[End of archived user requests]" });
  return [
    createCustomMessage("retained-user-history", content, false, undefined, timestamp),
  ];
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
        ...retainedUserHistoryToMessages(
          retainedUserMessagesFromDetails(entry.details),
          entry.timestamp,
          entry.retainedTail,
        ),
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


function compactionRetentionMode(details: unknown): CompactionRetentionMode {
  // Checkpoints written before the task-boundary fix did not record whether
  // their retained users belonged to an in-progress turn. Treat those
  // records as active, but still reduce them to one latest user message so a
  // restart cannot restore a sequence of executable-looking old requests.
  return isRecord(details) && details.retainedTailMode === "completed_turn"
    ? "completed_turn"
    : "active_turn";
}

function retainedTailForContext(
  value: unknown,
  details?: unknown,
): AgentMessage[] | undefined {
  if (
    isRecord(details) &&
    details.retainedTailShape === COMPACTION_RETAINED_TAIL_SHAPE
  ) {
    return replayRetainedTail(value);
  }
  if (!Array.isArray(value)) return undefined;
  const messages = value
    .filter(isRecord)
    .filter((message) => message.role === "user") as unknown as AgentMessage[];
  if (compactionRetentionMode(details) === "completed_turn") return [];
  const latestUser = messages.at(-1);
  return latestUser ? [latestUser] : [];
}

export function restoredContextEntries(
  fullEntries: MessageEntry[], checkpoint?: ContextCompactionRecord,
): Entry[] {
    const entries: Entry[] = [...fullEntries];
    if (!checkpoint) return entries;
    const throughIndex = entries.findIndex(
      (entry) => entry.id === checkpoint.throughMessageId,
    );
    if (throughIndex < 0) return entries;
    const compactionEntry: CompactionEntry = {
      type: "compaction",
      id: checkpoint.id,
      seq: throughIndex + 1,
      parentId: checkpoint.throughMessageId,
      timestamp: timestampMs(checkpoint.createdAt),
      summary: checkpoint.summary,
      tokensBefore: checkpoint.tokensBefore,
      // pi 0.84 dereferences `retainedTail` unconditionally when it finds a
      // previous compaction entry, so a checkpoint restored without a usable
      // tail has to read as empty rather than absent.
      retainedTail:
        (retainedTailForContext(checkpoint.retainedTail, checkpoint.details) ??
        []).map(clearPreCompactionUsage),
      details: toJsonValue(checkpoint.details),
      // Desktop-owned checkpoints are not pi extension-hook compactions.
      fromHook: false,
      usage: checkpoint.usage as Usage | undefined,
    };
    entries.splice(throughIndex + 1, 0, compactionEntry);
    // Inserting mid-path breaks the seq/position correspondence the rest of
    // this file maintains. Renumber into fresh objects: `fullEntries`
    // holds the live entries and must not be mutated through the copy.
    return checkpointUsageEntries(entries, checkpoint).map((entry, seq) =>
      entry.seq === seq ? entry : { ...entry, seq },
    );
  }
