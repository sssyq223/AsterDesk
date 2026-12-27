import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client.js";

const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp", mode: "lan" })
  .match(/<script>([\s\S]*)<\/script>/)![1];

function section(start: string, end: string): string {
  const first = script.indexOf(start);
  const last = script.indexOf(end, first + start.length);
  expect(first).toBeGreaterThanOrEqual(0);
  expect(last).toBeGreaterThan(first);
  return script.slice(first, last);
}

const count = new Function(
  section("const countTurnProcessSteps=", "const applyMessageUpdate=") +
  section("function turnProcessMetrics(", "let transcriptScrollSignature=") +
  ";return (responses,active)=>turnProcessMetrics({responses},active).steps;",
)() as (responses: Record<string, unknown>[], active: boolean) => number;

describe("mobile failed-turn process count", () => {
  it("retains earlier progress as a step when an empty terminal error ends the turn", () => {
    const progress = { role: "assistant", text: "Investigating", status: "complete" };
    for (const terminal of [
      { error: { message: "Provider failed" }, status: "error" },
      { status: "aborted" },
      { status: "error" },
    ]) {
      for (const active of [false, true]) {
        expect(count([progress, { role: "assistant", text: "", ...terminal }], active)).toBe(1);
      }
    }
  });

  it("keeps only the final successful reply outside the process after recovery", () => {
    const failed = [
      { role: "assistant", text: "Investigating", status: "complete" },
      { role: "assistant", text: "", status: "error", error: { message: "Provider failed" } },
    ];
    expect(count(failed, false)).toBe(1);
    expect(count([...failed, { role: "assistant", text: "Recovered answer", status: "complete" }], false)).toBe(1);
    expect(count([{ role: "assistant", text: "", status: "error", error: { message: "Rejected" } }], false)).toBe(0);
  });

  it("matches desktop and host-core by excluding running/valid UpdateProgress receipts while counting failures", () => {
    const snapshot = {
      kind: "task_progress",
      version: 1,
      taskId: "t1",
      title: "Fix mobile",
      status: "active",
      steps: [{ id: "s1", label: "Inspect", status: "in_progress" }],
      updatedAt: "2026-12-27T08:00:00.000Z",
    };
    expect(count([
      { role: "tool", toolName: "Read", toolStatus: "success" },
      { role: "tool", toolName: "UpdateProgress", toolStatus: "running" },
      { role: "tool", toolName: "UpdateProgress", toolStatus: "success", toolResult: { details: snapshot } },
      { role: "assistant", text: "Done", status: "complete" },
    ], false)).toBe(1);
    expect(count([
      { role: "tool", toolName: "Read", toolStatus: "success" },
      { role: "tool", toolName: "UpdateProgress", toolStatus: "error", isError: true },
      { role: "tool", toolName: "UpdateProgress", toolStatus: "success", toolResult: "invalid" },
      { role: "assistant", text: "Done", status: "complete" },
    ], false)).toBe(3);
  });
});
