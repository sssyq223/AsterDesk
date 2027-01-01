import type { McpControlInvocationSource, McpControlRendererEvent } from "./mcp-control";

/** Preserve navigation even if OS window activation fails. */
export async function deliverControlRendererEvent(input: {
  operationId: string;
  source?: McpControlInvocationSource;
  userGesture?: boolean;
  isUserGestureActive?: () => boolean;
  event: McpControlRendererEvent | null;
  revealMainWindow: (isUserGestureActive?: () => boolean) => unknown | Promise<unknown>;
  send: (event: McpControlRendererEvent) => void;
  onRevealError: (error: unknown) => void;
}): Promise<void> {
  const event = input.event;
  if (!event) return;
  if (input.operationId === "session/open" && input.source === "plugin" && input.userGesture === true &&
      typeof event.selectSessionId === "string" && event.selectSessionId.trim()) {
    try {
      if (input.isUserGestureActive?.() === true) await input.revealMainWindow(input.isUserGestureActive);
    } catch (error) {
      input.onRevealError(error);
    }
  }
  input.send(event);
}
