import type { UiMessage } from "@asterdesk/shared";

export type AssistantMascotState = "waiting" | "thinking" | "replying";

/**
 * Maps the assistant run phase onto the three mascot states.
 *
 * `replying` only while the streamed assistant answer is the tail row: a tool
 * call appends its own row and returns the mascot to `thinking`. A retained
 * background session keeps its own transcript instead of the visible one.
 */
export function resolveAssistantMascotState({
  running,
  messages,
}: {
  running: boolean;
  messages: readonly Pick<UiMessage, "role" | "content" | "status">[];
}): AssistantMascotState {
  if (!running) return "waiting";
  const tail = messages[messages.length - 1];
  if (
    tail?.role === "assistant" &&
    tail.status === "streaming" &&
    tail.content.trim().length > 0
  ) {
    return "replying";
  }
  return "thinking";
}
