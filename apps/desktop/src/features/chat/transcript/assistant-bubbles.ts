/**
 * Waiting-bubble visibility for personal assistant turns.
 *
 * Each assistant reply message renders as one cohesive bubble; multiple bubbles
 * appear naturally only when the model emits separate replies across thinking
 * or tool steps, with the waiting dots bridging active pauses in between.
 */

import type { AssistantTurnPart } from "../../../lib/assistant-turns";

/**
 * Show the pending three-dot bubble whenever the assistant turn is active and
 * not currently streaming visible reply text (both before the first bubble and
 * during mid-turn tool / thinking / steering pauses between replies).
 */
export function shouldShowAssistantWaitingBubble(
  parts: readonly AssistantTurnPart[],
  { isActive, hasAnchor }: { isActive: boolean; hasAnchor: boolean },
): boolean {
  if (!isActive) return false;
  if (!hasAnchor) return true;
  const last = parts[parts.length - 1];
  if (!last) return true;
  if (last.kind === "message") {
    if (last.message.role === "user") return true;
    return !(last.message.content || "").trim();
  }
  return true;
}
