import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { projectSessionTaskWait } from "./session-task-projection.js";

function delivery(id = "A", text = "Same words from independent reviewers") {
  const receipt = { messageId: "message-" + id, turnId: "turn-" + id, status: "completed" };
  return {
    result: { ready: true, message: {
      targetSessionId: id, id: receipt.messageId, turnId: receipt.turnId, status: receipt.status, result: text,
    } },
    worker: { sessionId: id, ...receipt, report: text, result: { ...receipt, text },
      recentExchanges: [{ preview: text.slice(0, 5) }], acceptanceStatus: "accepted", acceptance: { note: "Reviewed" } },
  };
}
function wait() {
  const { worker, result } = delivery();
  return { action: "wait", timedOut: false, workers: [worker], results: [result] };
}
function tool(payload: unknown): ToolResultMessage<unknown> {
  return {
    role: "toolResult", toolName: "plugin_pi_session_orchestrator_SessionTask",
    toolCallId: "wait-id", timestamp: 42, isError: false, details: payload,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}
function visible(message: ToolResultMessage<unknown>) {
  const block = message.content[0];
  if (block.type !== "text") throw new Error("Expected wait text");
  return JSON.parse(block.text) as ReturnType<typeof wait>;
}

describe("SessionTask wait projection", () => {
  it("preserves independent deliveries, previews, metadata and the original result", () => {
    const input = wait();
    for (const { worker, result } of [delivery("B"), delivery("C", "Different conclusion")]) {
      input.workers.push(worker);
      input.results.push(result);
    }
    const original = tool(input);
    const snapshot = structuredClone(original);
    const projected = projectSessionTaskWait(original);
    expect(original).toEqual(snapshot);
    expect(projected).toEqual({ ...snapshot, content: expect.any(Array) });
    expect(visible(projected)).toEqual({ ...input, workers: input.workers.map(({ report, result: { text, ...receipt }, ...worker }) => ({
      ...worker, result: receipt,
    })) });
    expect(projectSessionTaskWait(projected)).toBe(projected);
  });

  it("handles the receipt-specific wait that has no nested status result", () => {
    const input = wait();
    const { result: _status, ...worker } = input.workers[0];
    const projected = projectSessionTaskWait(tool({ ...input, workers: [worker] }));
    const { report: _report, ...expected } = worker;
    expect(visible(projected)).toEqual({ ...input, workers: [expected] });
  });

  it.each(["messageId", "turnId", "status", "text"] as const)("keeps a distinct status snapshot by %s", field => {
    const input = wait();
    input.workers[0].result[field] = "other";
    const projected = visible(projectSessionTaskWait(tool(input)));
    expect(projected.workers[0]).not.toHaveProperty("report");
    expect(projected.workers[0].result).toEqual(input.workers[0].result);
  });

  it("keeps a distinct report and the failure of another worker", () => {
    const input = wait();
    input.workers[0].report += "\n";
    const failed = delivery("B");
    failed.worker.status = failed.result.message.status = "failed";
    input.workers.push(failed.worker);
    input.results.push(failed.result);
    const projected = visible(projectSessionTaskWait(tool(input)));
    expect(projected.workers[0].report).toBe(input.workers[0].report);
    expect(projected.workers[0].result).not.toHaveProperty("text");
    expect(projected.workers[1]).toEqual(failed.worker);
    expect(projected.results).toEqual(input.results);
  });

  it.each(["sessionId", "messageId", "turnId", "status"] as const)("requires matching worker %s", field => {
    const input = wait();
    input.workers[0][field] = "other";
    const message = tool(input);
    expect(projectSessionTaskWait(message)).toBe(message);
  });

  it("leaves errors, timeouts, partial receipts and other tools unchanged", () => {
    const input = wait();
    const { message } = input.results[0];
    const full = tool(input);
    const cases: ToolResultMessage<unknown>[] = [
      { ...full, toolName: "plugin_other_SessionTask" }, { ...full, isError: true },
      { ...full, content: [{ type: "text", text: JSON.stringify(input, null, 2), textSignature: "signed" }] },
      { ...full, content: [{ type: "text", text: JSON.stringify(input) }] },
      { ...full, content: [...full.content, { type: "text", text: "extra" }] },
      { ...full, content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
      tool({ ...input, action: "status" }), tool({ ...input, timedOut: true }),
      tool({ ...input, timedOut: undefined }), tool({ ...input, results: [] }), tool({ ...input, workers: [null] }),
      tool({ ...input, results: [{ ready: false, message }] }),
      tool({ ...input, results: [{ ready: true, message: { ...message, status: "failed" } }] }),
      tool({ ...input, results: [{ ready: true, message: { ...message, turnId: undefined } }],
        workers: [{ ...input.workers[0], turnId: undefined }] }),
    ];
    for (const value of cases) expect(projectSessionTaskWait(value)).toBe(value);
  });

  it("cannot recover filtered or truncated text from private details", () => {
    const full = tool(wait());
    const filtered = wait();
    filtered.results[0].message.result = "[filtered]";
    for (const text of ["[omitted]", '{"action":"wait",', JSON.stringify(filtered, null, 2)]) {
      const message: ToolResultMessage<unknown> = { ...full, content: [{ type: "text", text }] };
      expect(projectSessionTaskWait(message)).toBe(message);
    }
  });
});
