import { describe, expect, it } from "vitest";
import { mobileToolPresentation } from "../browser/tool-presentation.js";
import { isToolRunning } from "../../chat-ui/src/tool-lifecycle.js";

const bash = { toolName: "Bash", toolArgs: { command: "cargo check" } };
describe("tool lifecycle presentation", () => {
  it.each(["success", "error", "denied", "aborted"])("does not revive a %s tool from a stale streaming flag", toolStatus => {
    const message = { ...bash, toolStatus, status: "streaming" };
    expect(isToolRunning(message)).toBe(false);
    expect(mobileToolPresentation(message)).toMatchObject({ running: false, label: "已运行命令" });
  });
  it("honors a recorded completion before a stale running status", () => {
    expect(mobileToolPresentation({ ...bash, toolStatus: "running", status: "streaming", toolCompletedAt: new Date(2000).toISOString() })).toMatchObject({ running: false, label: "已运行命令" });
  });
  it("keeps genuinely running tools live and supports legacy streaming rows", () => {
    for (const message of [{ toolStatus: "running" }, { status: "streaming" }]) {
      expect(mobileToolPresentation({ ...bash, ...message })).toMatchObject({ running: true, label: "正在运行命令" });
    }
    expect(mobileToolPresentation({ ...bash, status: "complete" }).running).toBe(false);
  });
});
