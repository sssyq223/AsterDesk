import { describe, expect, it } from "vitest";
import { sessionStateBadge } from "../browser/session-state.js";

describe("mobile session result badges", () => {
  it("does not infer completion from idle alone", () => {
    expect(sessionStateBadge({ status: "idle" })).toBeNull();
    expect(sessionStateBadge({ status: "idle", lastTurnStatus: "completed" })).toEqual({ kind: "completed", label: "已完成" });
  });
  it.each([
    ["failed", "error", "失败"],
    ["canceled", "stopped", "已取消"],
    ["interrupted", "stopped", "已中断"],
  ] as const)("distinguishes %s from successful completion", (lastTurnStatus, kind, label) => {
    expect(sessionStateBadge({ status: "idle", lastTurnStatus })).toEqual({ kind, label });
  });
  it("prioritizes the current run and permission state over the previous result", () => {
    expect(sessionStateBadge({ status: "running", lastTurnStatus: "completed" })).toEqual({ kind: "running", label: "运行中" });
    expect(sessionStateBadge({ status: "waiting_permission", lastTurnStatus: "completed" })).toEqual({ kind: "waiting", label: "待确认" });
    expect(sessionStateBadge({ status: "error", lastTurnStatus: "completed" })).toEqual({ kind: "error", label: "失败" });
    expect(sessionStateBadge({ status: "aborted", lastTurnStatus: "completed" })).toEqual({ kind: "stopped", label: "已中断" });
  });
});
