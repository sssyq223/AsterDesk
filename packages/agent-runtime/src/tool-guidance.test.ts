import { describe, expect, it } from "vitest";
import type { CommandShellOption } from "@asterdesk/shared";
import {
  commandShellGuidance,
  commandShellToolDescription,
  fileLocationGuidance,
  onDemandToolRoutingGuidance,
} from "./tool-guidance.js";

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
  it.each([
    ["powershell", "$env:PI_OUTPUT_DIR"], ["cmd", "%PI_OUTPUT_DIR%"], ["posix", "$PI_OUTPUT_DIR"],
  ] as const)("distinguishes script deliverables from scratch for %s", (dialect, output) => {
    const prompt = commandShellGuidance({ ...shell, dialect });
    expect(prompt).toContain(output);
    expect(prompt).toContain("only requested deliverables");
    expect(prompt).toContain("present: true");
    expect(commandShellGuidance({ ...shell, dialect }, undefined, new Set(["Bash"]))).not.toContain("present: true");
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

describe("on-demand browser and desktop tool routing guidance", () => {
  it("omits routing guidance when no browser or desktop automation tools are deferred", () => {
    expect(onDemandToolRoutingGuidance(new Set(["BrowserPreview", "PluginCheck"]))).toBeUndefined();
  });

  it("prefers built-in Browser, keeps selected pages off external fallbacks, and scopes desktop tools", () => {
    const prompt = onDemandToolRoutingGuidance(new Set([
      "plugin_pi_browser_Browser",
      "mcp_playwright_browser_navigate",
      "plugin_cn_star_slipwing_native_run",
      "plugin_cn_star_computer_use_list_apps",
    ]));
    expect(prompt).toContain("prefer plugin_pi_browser_Browser first");
    expect(prompt).toContain("instead of shell/curl web scraping");
    expect(prompt).toContain("project E2E or CI-reproducible tests");
    expect(prompt).toContain("network interception");
    expect(prompt).toContain("Keep downloads, hover and keyboard workflows in the built-in browser");
    expect(prompt).toContain("do not use it as a fallback for a built-in browser request");
    expect(prompt).toContain("already-open built-in browser page");
    expect(prompt).toContain("Do not switch to Playwright/Edge, external browsers or desktop automation");
    expect(prompt).toContain("action=tabs");
    expect(prompt).toContain("title and URL");
    expect(prompt).toContain("action=selectTab with its exact tabId");
    expect(prompt).toContain("ask the user if ambiguous");
    expect(prompt).toContain("do not automatically navigate or reload");
    expect(prompt).toContain("silently select another tab");
    expect(prompt).not.toContain("handoff button");
    expect(prompt).not.toContain("only when the user explicitly requests Playwright");
    expect(prompt).toContain("use Slipwing or Computer Use only when the user explicitly asks");
    expect(prompt).toContain("prefer Slipwing over Computer Use");
  });

  it("routes stateful browser tasks only when BrowserREPL is available", () => {
    const guidance = onDemandToolRoutingGuidance(new Set(["plugin_pi_browser_Browser", "BrowserREPL"]));
    expect(guidance).toContain("ToolSearch");
    expect(guidance).toContain("BrowserREPL");
    expect(guidance).toContain("tab.mouse");
    expect(guidance).toContain("Do not bypass the UI with evaluate, DOM mutations or app-internal JS hooks");
    expect(guidance).toContain("Do not split an already multi-step workflow into single-action Browser calls");
    expect(guidance).toContain("tab.wait({text");
    expect(guidance).toContain("setTimeout");
    expect(guidance).toContain("Do not replay");
    expect(guidance).toContain("single-step");
    expect(guidance).toContain("start in BrowserREPL, including tab selection");
    expect(guidance).not.toContain("first use Browser action=tabs");
    expect(guidance).toContain("tab.tabs()");
    expect(guidance).toContain("tab.select(tabId)");
    expect(guidance).toContain("without automatic navigation, reload or external fallback");
    expect(onDemandToolRoutingGuidance(new Set(["plugin_pi_browser_Browser"]))).not.toContain("BrowserREPL");
  });

  it("emits scoped guidance when only built-in Browser and Slipwing are present", () => {
    const prompt = onDemandToolRoutingGuidance(new Set([
      "plugin_pi_browser_Browser",
      "plugin_cn_star_slipwing_native_run",
    ]));
    expect(prompt).toContain("prefer plugin_pi_browser_Browser");
    expect(prompt).toContain("instead of shell/curl web scraping");
    expect(prompt).not.toContain("Playwright");
    expect(prompt).toContain("keep that target");
    expect(prompt).toContain("Do not switch to external browsers or desktop automation");
    expect(prompt).toContain("action=tabs");
    expect(prompt).toContain("action=selectTab");
    expect(prompt).not.toContain("handoff button");
    expect(prompt).toContain("use Slipwing only when the user explicitly asks");
    expect(prompt).not.toContain("Computer Use");
  });

  it("reserves Playwright for testing and interception when built-in Browser is absent", () => {
    const prompt = onDemandToolRoutingGuidance(new Set([
      "mcp_playwright_browser_navigate",
    ]));
    expect(prompt).toContain("network interception");
    expect(prompt).toContain("ordinary browsing is unavailable");
    expect(prompt).not.toContain("plugin_pi_browser_Browser");
  });
});
