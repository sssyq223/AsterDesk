import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import { isRecord } from "./agent-messages.js";

export const SUBAGENT_SEND_TOOL_NAME = "TaskSend";
const MAX_MESSAGE_CHARS = 4_000;
const MAX_DELEGATION_ID_CHARS = 128;

export function validTaskMessage(message: unknown): message is string {
  return typeof message === "string" && message.length <= MAX_MESSAGE_CHARS && message.trim().length > 0;
}

export function createTaskSendTool(send: (delegationId: string, message: string) => boolean): AgentTool {
  return {
    name: SUBAGENT_SEND_TOOL_NAME,
    label: "Task Send",
    description: "Queue a correction or additional context for a running Task in this conversation at its next model or tool boundary. This cannot change its scope, role, or permissions. Queued does not mean delivered; do not poll for acknowledgement.",
    parameters: Type.Object({
      delegationId: Type.String({ minLength: 1, maxLength: MAX_DELEGATION_ID_CHARS, description: "The running delegationId returned by Task." }),
      message: Type.String({ minLength: 1, maxLength: MAX_MESSAGE_CHARS, description: "Coordinator guidance for the existing task, not a new task or user approval." }),
    }, { additionalProperties: false }),
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted) throw new Error("TaskSend was cancelled.");
      if (!isRecord(params) || typeof params.delegationId !== "string" ||
          params.delegationId.length > MAX_DELEGATION_ID_CHARS || !params.delegationId.trim()) {
        throw new Error("TaskSend requires a valid delegationId from Task.");
      }
      if (!validTaskMessage(params.message)) {
        throw new Error(`TaskSend requires a non-blank message of at most ${MAX_MESSAGE_CHARS} characters.`);
      }
      const delegationId = params.delegationId.trim();
      if (!send(delegationId, params.message.trim())) {
        throw new Error("No matching running Task is accepting messages. Use Task resume only for an eligible settled delegation.");
      }
      return {
        content: [{ type: "text", text: "Message queued for the running Task; delivery is not confirmed." }],
        details: { delegationId, queued: true },
      };
    },
  };
}
