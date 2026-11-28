import type { UiMessage } from "./types.js";

/** Structural projection shared by transcript hosts; tool details do not affect counting. */
export type ProcessCountPart =
  | { kind: "compaction" }
  | { kind: "message"; message: Pick<UiMessage, "content"> }
  | {
      kind: "activity";
      items: readonly (
        | { kind: "thinking"; message: Pick<UiMessage, "content" | "thinking" | "status"> }
        | { kind: "tool" | "hostedSearch" }
      )[];
    };

/** Preserve the desktop count, including the historical thinking fallback after an answer starts. */
export function countTurnProcessSteps(
  parts: readonly ProcessCountPart[],
  active: boolean,
  responseStarted = false,
  showThinking = false,
  historical = true,
): number {
  function visible(active: boolean, responseStarted: boolean): number {
    let count = 0;
    for (const part of parts) {
      if (part.kind === "compaction") continue;
      if (part.kind === "message") {
        if (part.message.content.trim()) count += 1;
        continue;
      }
      let previousThinking = false;
      for (const item of part.items) {
        if (item.kind === "thinking" && !item.message.thinking?.trim()) continue;
        if (item.kind === "thinking") {
          // Enabled thoughts count once per adjacent run. Otherwise only the
          // live thinking status contributes a step.
          if (showThinking
            ? !previousThinking
            : !responseStarted && active && item.message.status === "streaming" &&
              !item.message.content.trim()) {
            count += 1;
          }
        } else {
          count += 1;
        }
        previousThinking = item.kind === "thinking";
      }
    }
    return count;
  }
  const count = visible(active, responseStarted);
  return historical && responseStarted ? Math.max(count, visible(true, false)) : count;
}
