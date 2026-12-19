import type { AgentEventEnvelope, UiMessage } from "@asterdesk/shared";
import { applyMessageUpdate } from "@asterdesk/shared";
import { upsertLiveSessionMessage, reconcileUserMessageEvent, projectMessageEnd } from "./session-transcript";
import { formatToolValue } from "./tool-display";

type ProjectionOptions = {
  optimisticIds?: ReadonlySet<string>;
  toolStart?: { createdAt: string; toolName: string; args: unknown };
};

export function projectTranscriptEvent(
  current: UiMessage[],
  envelope: AgentEventEnvelope,
  options: ProjectionOptions = {},
): UiMessage[] {
  const { event } = envelope;
  let next = current;
  switch (event.type) {
    case "message_start":
      next = event.message.role === "user"
        ? reconcileUserMessageEvent(
            current,
            event.message,
            options.optimisticIds,
          )
        : upsertLiveSessionMessage(current, event.message);
      break;
    case "message_update": {
      const previous = current.find((message) => message.id === event.message.id);
      next = upsertLiveSessionMessage(current, applyMessageUpdate(previous, event));
      break;
    }
      break;
    case "message_end": {
      next = event.message.role === "user"
        ? reconcileUserMessageEvent(
            current,
            event.message,
            options.optimisticIds,
          )
        : projectMessageEnd(current, event);
      break;
    }
    case "tool_start":
      next = upsertLiveSessionMessage(current, {
        id: event.toolCallId,
        role: "tool",
        content: "",
        createdAt: new Date(envelope.ts).toISOString(),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        toolArgs: event.args,
        toolStatus: "running",
        status: "streaming",
        ...(envelope.parentToolCallId
          ? { parentToolCallId: envelope.parentToolCallId }
          : {}),
        ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      });
      break;
    case "tool_update": {
      if (event.partialResult === undefined) return current;
      const existing = current.find(
        (message) =>
          message.toolCallId === event.toolCallId &&
          message.toolStatus === "running",
      );
      if (!existing) return current;
      next = upsertLiveSessionMessage(current, {
        ...existing,
        content:
          typeof event.partialResult === "string"
            ? event.partialResult
            : formatToolValue(event.partialResult),
        toolResult: event.partialResult,
      });
      break;
    }
    case "tool_end": {
      const existingStart = current.find(message => message.toolCallId === event.toolCallId);
      const toolStart = options.toolStart ?? (existingStart ? { createdAt: existingStart.createdAt, toolName: existingStart.toolName, args: existingStart.toolArgs } : undefined);
      const completedAt = new Date(envelope.ts).toISOString();
      const completed: UiMessage = {
        id: event.toolCallId,
        role: "tool",
        content:
          typeof event.result === "string"
            ? event.result
            : JSON.stringify(event.result, null, 2),
        createdAt: toolStart?.createdAt ?? completedAt,
        toolCallId: event.toolCallId,
        ...(toolStart?.toolName ? { toolName: toolStart.toolName } : {}),
        ...(toolStart ? { toolArgs: toolStart.args } : {}),
        toolCompletedAt: completedAt,
        toolDurationMs: toolStart
          ? Math.max(0, envelope.ts - Date.parse(toolStart.createdAt))
          : 0,
        toolStatus: event.isError ? "error" : "success",
        toolResult: event.result,
        ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
        status: "complete",
        isError: event.isError,
      };
      const existing = current.find(
        (message) => message.toolCallId === event.toolCallId,
      );
      next = existing
        ? upsertLiveSessionMessage(current, {
            ...existing,
            ...completed,
            toolName: existing.toolName ?? completed.toolName,
            toolArgs: existing.toolArgs ?? completed.toolArgs,
            createdAt: existing.createdAt || completed.createdAt,
          })
        : upsertLiveSessionMessage(current, completed);
      break;
    }
    default:
      return current;
  }

  return next;
}
