import type { AgentEvent, RacpSession, UiMessage } from "@asterdesk/shared";
import { applyMessageUpdate } from "@asterdesk/shared";

type Activity = RacpSession["activity"];
const summaryFields = ["action", "command", "file_path", "path", "pattern", "query", "url", "description", "name", "agent", "mode"];
function toolArgs(args: unknown): Record<string, string> {
  if (!args || typeof args !== "object") return {};
  return Object.fromEntries(summaryFields.flatMap(key => {
    const value = (args as Record<string, unknown>)[key];
    return typeof value === "string" ? [[key, value.replace(/\s+/g, " ").slice(0, 180)]] : [];
  }));
}

/** Small catalogue projection. Full results and message bodies stay in the transcript. */
export function sessionActivity(previous: Activity, event: AgentEvent, message?: UiMessage): Activity {
  if (event.type === "agent_start") return undefined;
  if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
    if (event.message.role !== "assistant") return previous;
    const current = event.type === "message_update" ? applyMessageUpdate(message, event) : event.message;
    const text = current.content?.replace(/\s+/g, " ").trim().slice(-240);
    return text ? { kind: "assistant", text } : previous;
  }
  if (event.type === "tool_start") {
    const tools = previous?.kind === "tools" ? previous.tools.filter(tool => tool.id !== event.toolCallId) : [];
    return { kind: "tools", tools: [...tools, { id: event.toolCallId, toolName: event.toolName,
      toolArgs: toolArgs(event.args), status: "running" as const }].slice(-4) };
  }
  if (event.type === "tool_end" && previous?.kind === "tools") {
    return { kind: "tools", tools: previous.tools.map(tool => tool.id === event.toolCallId
      ? { ...tool, status: event.isError ? "error" : "completed" } : tool) };
  }
  return previous;
}
