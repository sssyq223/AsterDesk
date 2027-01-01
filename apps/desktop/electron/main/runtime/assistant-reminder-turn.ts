type ToolCall = {
  toolName: string;
  turnId?: string;
  parentToolCallId?: string;
  agentName?: string;
};

/** Only an in-flight top-level reminder call belongs to the active owner turn. */
export function assistantReminderTurn(activeTurn: string | undefined, call: ToolCall | undefined) {
  if (!activeTurn || !call || call.toolName !== "AssistantReminder" ||
      call.turnId !== activeTurn || call.parentToolCallId !== undefined ||
      call.agentName !== undefined) return undefined;
  return activeTurn;
}
