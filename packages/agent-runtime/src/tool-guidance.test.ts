import { describe, expect, it } from "vitest";
import type { CommandShellOption } from "@asterdesk/shared";
import { commandShellGuidance, commandShellToolDescription, fileLocationGuidance } from "./tool-guidance.js";

describe("shell guidance follows the delegate's actual tools", () => {
  const shell: CommandShellOption = {
    id: "windows-powershell", label: "Windows PowerShell", dialect: "powershell",
    available: true, isDefault: true,
  };
  it("keeps the parent Process guidance", () => {
    expect(commandShellGuidance(shell)).toContain("use Process start");
    expect(commandShellToolDescription(shell)).toContain("Use Process");
    expect(commandShellGuidance(shell)).toContain("Bash action wait/status/stop with taskId");
    expect(commandShellToolDescription(shell)).toContain("action wait/status/stop");
  });
  it.each([false, true])("matches resolved Process availability: %s", (hasProcess) => {
    const tools = new Set(hasProcess ? ["Bash", "Process"] : ["Bash"]);
    const prompt = commandShellGuidance(shell, "C:/scratch", tools);
    const description = commandShellToolDescription(shell, tools);
    expect(prompt).toContain("$env:PI_SCRATCH_DIR for the session scratch directory (C:/scratch)");
    expect(prompt).toContain("Bash completion, timeout and abort clean up owned descendants");
    expect(prompt).toContain("Delegate Bash runs in the foreground until completion, timeout or cancellation");
    expect(description).toContain("Runs in the foreground until completion, timeout or cancellation");
    expect(prompt).not.toMatch(/taskId|wait\/status\/stop/);
    expect(description).not.toMatch(/taskId|wait\/status\/stop/);
    expect(prompt).not.toContain("handle the user input");
    if (hasProcess) {
      expect(prompt).toContain("use Process start");
      expect(description).toContain("Use Process");
    } else {
      expect(prompt).not.toContain("use Process start");
      expect(description).not.toContain("Use Process");
      expect(prompt).toContain("report that prerequisite to the main agent");
      expect(prompt).toContain("do not attempt WMI");
    }
  });
});


describe("file references preserve their real destinations", () => {
  it.each([undefined, "C:/scratch/session"])("guides main agents and delegates without requiring a scratch path: %s", (scratchDir) => {
    const prompt = fileLocationGuidance(scratchDir);
    expect(prompt).toContain("[filename](<complete path>)");
    expect(prompt).toContain("exact known absolute or workspace-relative path");
    expect(prompt).toContain("Only the visible label may be shortened");
    expect(prompt).toContain("never replace any part of the destination with ... or an ellipsis");
    expect(prompt).toContain("never invent a path");
    expect(prompt).toContain("If the full path is unknown, explain that");
    expect(prompt).toContain("requires permission unless the effective mode is Auto");
  });
});
