import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { isRecord } from "./agent-messages.js";

/** SessionTask.wait pairs workers and results in selection order. Only the
 * completed delivery is authoritative for this particular worker's report. */
function omitCopies(worker: unknown, result: unknown): boolean {
  if (!isRecord(worker) || !isRecord(result) || result.ready !== true || !isRecord(result.message)) return false;
  const message = result.message;
  if (message.status !== "completed" || worker.status !== "completed" ||
      typeof message.result !== "string" || !message.result ||
      typeof message.targetSessionId !== "string" || !message.targetSessionId.trim() ||
      typeof message.id !== "string" || !message.id.trim() ||
      typeof message.turnId !== "string" || !message.turnId.trim() ||
      worker.sessionId !== message.targetSessionId || worker.messageId !== message.id ||
      worker.turnId !== message.turnId) return false;

  let changed = false;
  if (worker.report === message.result) {
    delete worker.report;
    changed = true;
  }
  const snapshot = worker.result;
  if (isRecord(snapshot) && snapshot.status === "completed" &&
      snapshot.messageId === message.id && snapshot.turnId === message.turnId &&
      snapshot.text === message.result) {
    delete snapshot.text;
    changed = true;
  }
  return changed;
}

/** Project only the visible JSON. Details can contain text filtered out of a
 * request, and must never be used to reconstruct missing or shortened output. */
export function projectSessionTaskWait(message: ToolResultMessage<unknown>): ToolResultMessage<unknown> {
  if (message.toolName !== "plugin_pi_session_orchestrator_SessionTask" ||
      message.isError || message.content.length !== 1) return message;
  const block = message.content[0];
  if (block.type !== "text" || block.textSignature !== undefined || !block.text.includes('"wait"')) return message;

  try {
    const value: unknown = JSON.parse(block.text);
    if (!isRecord(value) || value.action !== "wait" || value.timedOut !== false ||
        !Array.isArray(value.workers) || !Array.isArray(value.results) ||
        value.workers.length !== value.results.length) return message;

    // Re-encode only the runtime's own lossless JSON format. This also avoids
    // rewriting duplicate keys or precision-sensitive numbers in opaque text.
    if (JSON.stringify(value, null, 2) !== block.text) return message;
    let changed = false;
    for (const [index, worker] of value.workers.entries()) {
      if (omitCopies(worker, value.results[index])) changed = true;
    }
    return changed
      ? { ...message, content: [{ ...block, text: JSON.stringify(value, null, 2) }] }
      : message;
  } catch (error) {
    // Truncated or deeply nested tool output remains valid transcript text.
    if (error instanceof SyntaxError || error instanceof RangeError) return message;
    throw error;
  }
}
