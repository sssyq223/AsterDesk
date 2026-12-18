import type { AgentBehaviorMode, CommandShellOption } from "@asterdesk/shared";

function shellScratchVariable(shell: CommandShellOption): string {
  switch (shell.dialect) {
    case "powershell": return "$env:PI_SCRATCH_DIR";
    case "cmd": return "%PI_SCRATCH_DIR%";
    case "posix": return "$PI_SCRATCH_DIR";
  }
}

export function commandShellGuidance(shell: CommandShellOption, scratchDir?: string, tools?: ReadonlySet<string>): string {
  const syntax = shell.dialect === "powershell"
    ? "Use native PowerShell syntax and Windows paths."
    : shell.dialect === "cmd"
      ? "Use native cmd.exe syntax and Windows paths."
      : "Use native POSIX shell syntax and paths.";
  return [
    `Shell commands run through ${shell.label} (${shell.id}); the tool is named Bash for compatibility.`,
    syntax,
    "Bash completion, timeout and abort clean up owned descendants. Start-Process, hidden windows and redirected output do not detach ownership.",
    !tools || tools.has("Process")
      ? "For a persistent server or watcher use Process start with a foreground command. Process runs until explicit stop, command exit or app/host exit."
      : "No Process tool is available to this delegate. If a persistent service is required, report that prerequisite to the main agent; do not attempt WMI or other detachment workarounds.",
    tools
      ? "Delegate Bash runs in the foreground until completion, timeout or cancellation. Pass command and, if needed, timeout."
      : "Any foreground Bash command can yield its wait when user input arrives, even if it was expected to be quick. A returned running taskId is not completion: handle the user input, then use Bash action wait/status/stop with taskId; never relaunch the command to collect its output. Wait polls are bounded to 10 seconds and also yield to new input.",
    `Use ${shellScratchVariable(shell)} for the session scratch directory${scratchDir ? ` (${scratchDir})` : " when available"}.`,
  ].join(" ");
}

export function commandShellToolDescription(shell: CommandShellOption, tools?: ReadonlySet<string>): string {
  const persistent = !tools || tools.has("Process")
    ? "Use Process for persistent servers."
    : "Persistent services require the main agent; this delegate has no Process tool.";
  const execution = tools
    ? "Runs in the foreground until completion, timeout or cancellation."
    : "A running taskId can be queried with action wait/status/stop.";
  return `Run a non-interactive ${shell.label} command in the workspace root using ${shell.dialect} syntax. ${execution} ${persistent}`;
}

/** Location policy is independent of shell availability (e.g. Write-only delegates). */
export function fileLocationGuidance(scratchDir?: string): string {
  return [
    "File locations: keep project/source deliverables in the workspace or the user's specified destination.",
    `Put temporary/intermediate files${scratchDir ? ` in the session scratch directory \`${scratchDir}\`` : " in the session scratch directory when available"}, using absolute paths.`,
    "For standalone reports/images intended to open from chat, use scratch unless the user specifies another destination. Keep workspace deliverables in place; create a scratch preview copy when needed and link its absolute path.",
    "When referencing a file in a reply, use a Markdown link [filename](<complete path>) with the exact known absolute or workspace-relative path as its destination. Only the visible label may be shortened; never replace any part of the destination with ... or an ellipsis, and never invent a path. If the full path is unknown, explain that rather than presenting an abbreviated name as an openable file.",
    "Scratch persists across turns and is removed when the session is deleted.",
    "Native file tools accept workspace-relative paths or absolute scratch paths. An explicit path outside these roots requires permission unless the effective mode is Auto; do not retry a denied path blindly.",
  ].join(" ");
}

export function searchToolGuidance(tools: ReadonlySet<string>): string | undefined {
  if (!["Read", "ReadContext", "Grep", "Glob"].some(name => tools.has(name))) return;
  return [
    "Searching and reading: prefer available native file/search tools over shell text utilities. Scope each search and read only the needed range; do not repeat searches already answered.",
    ...(tools.has("exec") ? ["In this Agent session these read/search names are callable only inside exec as tools.Read, tools.ReadContext, tools.Glob and tools.Grep. Use exec for a single read too; schemas are in its description. Do not try ToolSearch to activate direct read/search calls."] : []),
    ...(tools.has("Glob") ? ["Use Glob to discover unknown filenames or list directories before Read."] :
      ["Discover unknown filenames with an available bounded listing tool; never Read a directory or guess a path."]),
    ...(tools.has("Grep") ? ["Use Grep to locate content before reading large files; request filenames/counts when content is unnecessary."] : []),
    ...(tools.has("ToolSearch") ? ["Activate tools listed on demand with ToolSearch before calling them."] : []),
  ].join(" ");
}

export function editingToolGuidance(tools: ReadonlySet<string>): string | undefined {
  const editor = tools.has("PatchEdit") ? "PatchEdit" : tools.has("Edit") ? "Edit" : undefined;
  if (!editor && !tools.has("Write")) return;
  return [
    "Editing workflow:",
    ...(editor ? [`Use ${editor} for a grounded change to existing content.`] : []),
    ...(tools.has("Write") ? ["Use Write for a new file or coherent whole-file rewrite."] : []),
    "Change only requested files. Never issue concurrent mutations for the same path.",
    "Classify failures: refresh stale tags/unseen lines (or use a complete reveal), but correct syntax/range errors directly. A path may have three counted failures per prompt; after the third, stop and report the exact mismatch.",
    ...(tools.has("Bash") ? [
      "Do not invoke shell apply_patch, git apply, or patch commands; do not create or hand-edit unified-diff files to repair failed hunks.",
      "For a dedicated worktree outside the advertised workspace, use one guarded deterministic Bash edit under the active permissions, then verify the diff.",
    ] : []),
  ].join(" ");
}

/** Shared execution strategy, without the parent's user-facing cadence. */
export function behaviorPrompt(mode: AgentBehaviorMode): string {
  const boundaries = "Use only the tools actually available and only within the task's scope. This profile never means full auto, unrestricted paths, skipped approvals, concurrent writes, or ignoring failures. Keep operations serial per path. Plan and Goal remain read-only contract stages.";
  return mode === "fast"
    ? "Fast behavior profile: bound exploration to the relevant symbols, dependencies, and tests; stop searching once there is enough evidence to act. Move directly from locating the relevant code to one coherent implementation. Batch independent reads and searches with a reasonable context budget; this is guidance, not a hard call-count or failure budget. Use ReadContext when available for a bounded, padded range around the complete symbol or block you will change. In Agent mode use PatchEdit when available for structured replace/insert/delete changes; do not emit textual PUT/CUT operations inside PatchEdit content. Keep each file's changes in one coherent call when possible, then reread the affected range and run the narrowest relevant check. Broaden verification only for affected dependencies, material risk, or failures; do not repeat a full survey or review without new evidence. Report checks skipped or failures honestly. " + boundaries
    : "Safe behavior profile: inspect the complete symbol or block before editing, use the smallest unique Edit range when available, reread after every successful structural change, and stop after the configured mutation recovery limit. Run relevant verification and report failures or skipped checks honestly. " + boundaries;
}

/**
 * Concise routing priorities for on-demand browser and desktop automation tools.
 * Emitted only when matching deferred tools exist so unrelated sessions pay zero tokens.
 */
export function onDemandToolRoutingGuidance(deferredToolNames: ReadonlySet<string>): string | undefined {
  const hasBuiltinBrowser = deferredToolNames.has("plugin_pi_browser_Browser");
  const hasPlaywright = [...deferredToolNames].some(name => /playwright/i.test(name));
  const hasSlipwing = [...deferredToolNames].some(name => /slipwing/i.test(name));
  const hasCua = [...deferredToolNames].some(name => /computer_use/i.test(name));
  const parts: string[] = [];
  if (hasBuiltinBrowser) {
    parts.push(
      hasPlaywright
        ? "Web routing: prefer plugin_pi_browser_Browser first for web search, opening URLs, reading rendered pages, and ordinary web browsing instead of shell/curl web scraping. Use Playwright for project E2E or CI-reproducible tests, network interception, file downloads, complex hover/keyboard flows, or as a browser fallback when plugin_pi_browser_Browser cannot reliably read or click a noisy/complex page."
        : "Web routing: prefer plugin_pi_browser_Browser for web search, opening URLs, reading rendered pages, and ordinary web browsing instead of shell/curl web scraping.",
    );
  } else if (hasPlaywright) {
    parts.push(
      "Web routing: use Playwright to browse and interact with web pages instead of shell/curl web scraping.",
    );
  }
  if (hasSlipwing && hasCua) {
    parts.push(
      "Desktop/local-browser routing: use Slipwing or Computer Use only when the user explicitly asks to automate desktop apps or a signed-in local browser; prefer Slipwing over Computer Use unless the user explicitly asks for CUA/Computer Use.",
    );
  } else if (hasSlipwing) {
    parts.push(
      "Desktop/local-browser routing: use Slipwing only when the user explicitly asks to automate desktop apps or a signed-in local browser.",
    );
  } else if (hasCua) {
    parts.push(
      "Desktop routing: use Computer Use only when the user explicitly asks to automate desktop apps.",
    );
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}
