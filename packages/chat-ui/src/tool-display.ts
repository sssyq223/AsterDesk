export type ToolAction =
  | "read"
  | "view-image"
  | "list"
  | "search"
  | "write"
  | "edit"
  | "run"
  | "script"
  | "fetch"
  | "fork"
  | "delegate"
  | "use";

export type BrowserToolAction =
  | "navigate"
  | "snapshot"
  | "screenshot"
  | "click"
  | "fill"
  | "evaluate"
  | "console"
  | "cdp";

const SUMMARY_KEYS: Record<ToolAction, string[]> = {
  read: ["path", "file_path", "filePath"],
  "view-image": ["path", "file_path", "filePath"],
  list: ["path", "pattern", "glob"],
  search: ["query", "pattern", "path"],
  write: ["path", "file_path", "filePath"],
  edit: ["path", "file_path", "filePath"],
  run: ["command", "cmd"],
  script: ["code"],
  fetch: ["url", "query"],
  fork: ["prompt", "task", "description", "name"],
  // `description` is the short label the model writes for the delegation; the
  // `task` brief is a paragraph and belongs in the expanded detail. A lifecycle
  // tool (ADR 0089) carries only delegation ids, which read as bare UUIDs, so
  // it summarizes from the agent names in its own result roster instead (D268).
  delegate: ["description", "agent"],
  use: [
    "command",
    "cmd",
    "path",
    "file_path",
    "filePath",
    "url",
    "query",
    "pattern",
    "prompt",
  ],
};

function compact(value: string, limit = 220) {
  const singleLine = value.replace(/\s+/g, " ").trim();
  return singleLine.length > limit
    ? `${singleLine.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
    : singleLine;
}

export function formatToolValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function bareToolName(toolName?: string): string {
  const normalized = (toolName || "")
    .split(".")
    .pop()!
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  // Bundled plugin tools are exposed as names such as
  // `plugin_pi_browser_Browser`; retain the final tool identity after the
  // provider namespace has been stripped.
  return normalized.includes("browser") ? "browser" : normalized;
}

function recordFromUnknown(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || !value.trim().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

const SESSION_TASK_ACTIONS = ["models", "spawn", "send", "status", "list", "result", "wait", "supervise", "accept", "cancel"] as const;
export type SessionTaskAction = typeof SESSION_TASK_ACTIONS[number];

/** Session orchestration is one tool whose action determines its readable label. */
export function getSessionTaskAction(toolName: string | undefined, args: unknown): SessionTaskAction | null {
  const name = bareToolName(toolName);
  if (name !== "sessiontask" && name !== "pluginpisessionorchestratorsessiontask") return null;
  const action = recordFromUnknown(args)?.action;
  return typeof action === "string" && (SESSION_TASK_ACTIONS as readonly string[]).includes(action)
    ? action as SessionTaskAction : null;
}

function sessionTaskSummary(action: SessionTaskAction, args: unknown): string {
  const record = recordFromUnknown(args);
  if (!record) return "";
  const keys = action === "spawn" ? ["title", "task"]
    : action === "send" || action === "supervise" ? ["message"]
      : action === "accept" ? ["note"] : [];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return compact(value, 120);
  }
  // Model/provider keys, session IDs and raw argument envelopes belong in details.
  return "";
}

/** Only builtin Bash owns foreground task handles. */
export function getBashTaskAction(toolName: string | undefined, args: unknown): "wait" | "status" | "stop" | null {
  if (bareToolName(toolName) !== "bash") return null;
  const action = recordFromUnknown(args)?.action;
  return action === "wait" || action === "status" || action === "stop" ? action : null;
}

/** Only the builtin managed-process tool owns these lifecycle labels. */
export function getProcessToolAction(toolName: string | undefined, args: unknown): "start" | "status" | "logs" | "stop" | "list" | null {
  if (bareToolName(toolName) !== "process") return null;
  const action = recordFromUnknown(args)?.action;
  return typeof action === "string" && ["start", "status", "logs", "stop", "list"].includes(action)
    ? action as "start" | "status" | "logs" | "stop" | "list" : null;
}

/** Browser calls carry their meaning in `args.action`, not in a path/query. */
export function getBrowserToolAction(
  toolName: string | undefined,
  args: unknown,
): BrowserToolAction | null {
  if (bareToolName(toolName) !== "browser") return null;
  const action = recordFromUnknown(args)?.action;
  return typeof action === "string" &&
    ["navigate", "snapshot", "screenshot", "click", "fill", "evaluate", "console", "cdp"].includes(action)
    ? (action as BrowserToolAction)
    : null;
}

/** Agent-authored purpose, never the page title or a claimed tool outcome. */
export function getBrowserToolTitle(toolName: string | undefined, args: unknown): string {
  if (!getBrowserToolAction(toolName, args)) return "";
  const title = recordFromUnknown(args)?.title;
  return typeof title === "string" ? compact(title.replace(/[\u0000-\u001f\u007f]/g, " "), 120) : "";
}

const AX_ROLE_NAMES: Record<string, string> = {
  button: "按钮",
  link: "链接",
  textbox: "输入框",
  searchbox: "搜索框",
  combobox: "下拉框",
  checkbox: "勾选框",
  radio: "单选框",
  tab: "标签页",
  menuitem: "菜单项",
  menuitemcheckbox: "菜单项",
  switch: "开关",
  slider: "滑块",
  img: "图片",
  image: "图片",
  heading: "标题",
  listitem: "列表项",
  StaticText: "文本",
  RootWebArea: "页面",
  generic: "元素",
  Generic: "元素",
};

/** Turn an accessibility label (`button "刷新"`) into prose (`“刷新”按钮`). */
export function humanizeBrowserElementLabel(label: string): string {
  const raw = label.trim();
  if (!raw) return "";
  const parsed = raw.match(/^([A-Za-z]+)\s+"(.*)"$/);
  if (!parsed) return compact(raw, 120);
  const name = parsed[2].trim();
  // An unmapped AX role is a raw identifier (`generic`, `nonexistentrole`), not
  // something to show the reader: fall back to the element's own name.
  const known = AX_ROLE_NAMES[parsed[1]];
  const role = known ?? "";
  if (name && role) return compact(`“${name}”${role}`, 120);
  if (name) return compact(`“${name}”`, 120);
  return role || compact(raw, 120);
}

/**
 * The element an action touched, in the page's own words.
 *
 * A click is identified by a bare accessibility uid (`e12`), which says nothing
 * to the reader. The snapshot records `role "name"` per uid and the click
 * response carries that label back, so the row can name the control instead of
 * echoing the uid. The host result arrives either inline or wrapped in
 * `details` / `content[].text`, exactly like the other browser summaries.
 */
export function getBrowserElementLabel(result: unknown): string {
  const envelope = recordFromUnknown(result);
  if (!envelope) return "";
  const candidates: unknown[] = [
    envelope,
    envelope.details,
    recordFromUnknown(envelope.result),
  ];
  if (Array.isArray(envelope.content)) {
    for (const block of envelope.content) {
      const record = recordFromUnknown(block);
      if (!record) continue;
      candidates.push(record, recordFromUnknown(record.text));
    }
  }
  for (const candidate of candidates) {
    const record = recordFromUnknown(candidate);
    if (!record) continue;
    for (const payload of [record, recordFromUnknown(record.details), recordFromUnknown(record.result)]) {
      if (!payload) continue;
      // Browser.click returns its pre-action target in pointer.label. The
      // subsequent snapshot may describe a different page; never infer the
      // clicked name from its regenerated IDs or labels map.
      for (const label of [payload.label, recordFromUnknown(payload.pointer)?.label]) {
        if (typeof label === "string" && label.trim()) {
          return humanizeBrowserElementLabel(label);
        }
      }
    }
  }
  return "";
}

/** The site an action happened on, so a row names its page as well as its element. */
export function getBrowserToolSite(args: unknown, result: unknown): string {
  const fromUrl = (value: unknown): string => {
    if (typeof value !== "string" || !value.trim()) return "";
    try {
      return new URL(value).host.replace(/^www\./, "");
    } catch {
      return "";
    }
  };
  const direct = fromUrl(recordFromUnknown(args)?.url);
  if (direct) return direct;
  const envelope = recordFromUnknown(result);
  if (!envelope) return "";
  const payload = recordFromUnknown(envelope.details) ?? envelope;
  const page = recordFromUnknown(payload.page) ?? recordFromUnknown(payload.state);
  return (
    fromUrl(payload.url) ||
    fromUrl(page?.url) ||
    fromUrl(recordFromUnknown(payload.target)?.url)
  );
}

export function getBrowserToolTarget(args: unknown): string {
  const record = recordFromUnknown(args);
  if (!record) return "";
  const action = typeof record.action === "string" ? record.action : "";
  // Name the page when available. An opaque uid is only useful to the tool;
  // without a human label, the row's action alone is the meaningful summary.
  for (const key of ["url", "path"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return compact(value, 180);
    if (key === "url" && typeof value === "string") return "当前页面";
  }
  for (const key of ["method"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return compact(value, 180);
  }
  if (action === "evaluate") {
    // The expression is arbitrary JavaScript; printing it made the row read
    // like a stack trace. The page is the useful part, and the script stays
    // available in the expanded details.
    return "当前页面";
  }
  return "";
}

/** Short, human-readable result hint for collapsed browser rows. */
export function getBrowserToolResultSummary(
  action: BrowserToolAction,
  result: unknown,
): string {
  const envelope = recordFromUnknown(result);
  if (!envelope) return "";
  let payload = recordFromUnknown(envelope.details) ?? envelope;
  // Imported/live rows can carry the host result only in the text block.
  if (!payload.tree && Array.isArray(envelope.content)) {
    for (const block of envelope.content) {
      const record = recordFromUnknown(block);
      const parsed = recordFromUnknown(record?.text);
      if (parsed) {
        payload = recordFromUnknown(parsed.details) ?? parsed;
        break;
      }
    }
  }
  // Click/fill now include the fresh accessibility tree by default. Reuse the
  // same compact summary so the collapsed row explains the resulting page
  // state without forcing another snapshot round trip.
  if (action === "snapshot" || (typeof payload.tree === "string" && payload.tree.trim())) {
    const tree = typeof payload.tree === "string" ? payload.tree : "";
    const nodes = tree ? tree.split("\n").filter((line) => line.trim()).length : 0;
    const page = recordFromUnknown(payload.page) ?? recordFromUnknown(payload.state);
    const title = typeof payload.title === "string"
      ? payload.title.trim()
      : typeof page?.title === "string" ? page.title.trim() : "";
    const url = typeof payload.url === "string"
      ? payload.url.trim()
      : typeof page?.url === "string" ? page.url.trim() : "";
    const visibleText = tree
      .split("\n")
      .flatMap((line) => {
        const match = line.match(/(?:StaticText|link|button|heading)\s+"([^"]+)"/);
        return match?.[1] ? [match[1].trim()] : [];
      })
      .filter((text, index, all) => text && all.indexOf(text) === index)
      .filter((text) => text !== title)
      .slice(0, 2)
      .join(" · ");
    if (title && visibleText) return compact(`${title} · ${visibleText}`, 180);
    if (nodes > 0 && title) return `${title} · ${nodes} 个页面元素`;
    if (visibleText) return compact(visibleText, 180);
    if (nodes > 0) return `${nodes} 个页面元素`;
    if (title) return title;
    if (url) return compact(url, 180);
  }
  const page = recordFromUnknown(payload.page) ?? recordFromUnknown(payload.state);
  const title = typeof payload.title === "string"
    ? payload.title.trim()
    : typeof page?.title === "string" ? page.title.trim() : "";
  const url = typeof payload.url === "string"
    ? payload.url.trim()
    : typeof page?.url === "string" ? page.url.trim() : "";
  if (title && url) return compact(`${title} · ${url}`, 180);
  if (title) return title;
  if (url) return compact(url, 180);
  return "";
}

/** Favicon reported by the embedded browser for a browser result. */
export function getBrowserToolFavicon(result: unknown): string {
  if (!result || typeof result !== "object" || Array.isArray(result)) return "";
  const envelope = result as Record<string, unknown>;
  const candidates: unknown[] = [
    envelope.favicon,
    envelope.page && typeof envelope.page === "object"
      ? (envelope.page as Record<string, unknown>).favicon
      : undefined,
    envelope.state && typeof envelope.state === "object"
      ? (envelope.state as Record<string, unknown>).favicon
      : undefined,
    envelope.details && typeof envelope.details === "object"
      ? (envelope.details as Record<string, unknown>).favicon
      : undefined,
  ];
  return candidates.find((value): value is string => {
    if (typeof value !== "string" || !value.trim()) return false;
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "data:";
    } catch {
      return false;
    }
  })?.trim() ?? "";
}

/** The tool that STARTS a subagent (ADR 0062). The lifecycle tools of ADR 0089
 * (TaskWait/TaskList/TaskStop) drive an existing delegation and are not
 * delegation activity items themselves. */
export function isDelegationStartTool(toolName?: string): boolean {
  const bare = bareToolName(toolName);
  return bare === "task" || bare === "subagent";
}

/**
 * Which lifecycle tool this row is (ADR 0089), or `null` for the `Task` start
 * call and every non-delegation tool. The three lifecycle rows report on
 * subagents rather than doing workspace work, so the transcript presents them
 * as subagent rows rather than as generic tool calls (D268).
 */
export type DelegationLifecycleKind = "wait" | "list" | "stop";

export function delegationLifecycleKind(
  toolName?: string,
): DelegationLifecycleKind | null {
  switch (bareToolName(toolName)) {
    case "taskwait":
      return "wait";
    case "tasklist":
      return "list";
    case "taskstop":
      return "stop";
    default:
      return null;
  }
}

export function getToolAction(toolName?: string): ToolAction {
  const normalized = (toolName || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const matches = (aliases: string[]) =>
    aliases.some(
      (alias) => normalized === alias || normalized.endsWith(alias),
    );
  // Fast-mode tool names are intentionally explicit: ReadContext is still a
  // read, while PatchEdit is an edit even though neither name is a plain
  // provider tool alias.
  if (matches(["viewimage"])) return "view-image";
  if (normalized === "readcontext") return "read";
  if (normalized === "patchedit") return "edit";
  if (normalized === "read") return "read";
  if (normalized === "write") return "write";
  if (normalized === "edit") return "edit";
  if (normalized === "grep") return "search";
  if (normalized === "glob") return "list";
  if (normalized === "run" || normalized === "command") return "run";
  if (normalized === "bash") return "run";
  if (normalized === "exec") return "script";
  // Delegation (ADR 0062, ADR 0089) is matched on the exact name, minus any
  // provider namespace: a plugin tool called "CreateTask" is not a subagent
  // call and keeps its generic presentation.
  if (isDelegationStartTool(toolName) || delegationLifecycleKind(toolName)) {
    return "delegate";
  }
  if (matches(["websearch", "searchquery", "fetch", "http", "browser"])) {
    return "fetch";
  }
  if (matches(["read", "readfile", "fileread"])) return "read";
  if (matches(["glob", "list", "listfiles", "findfiles"])) return "list";
  if (matches(["grep", "rg", "search", "searchfiles"])) return "search";
  if (matches(["write", "writefile", "createfile"])) return "write";
  if (matches(["edit", "editfile", "applypatch", "patch"])) return "edit";
  if (matches(["fork", "forkagent", "forktask", "forksession"])) {
    return "fork";
  }
  if (
    matches(["bash", "shell", "exec", "execcommand", "runcommand", "terminal"])
  ) {
    return "run";
  }
  return "use";
}

export function getToolDisplayName(toolName?: string) {
  const raw = (toolName || "").replace(/^plugin[_-]/i, "");
  const spaced = raw
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
  if (!spaced) return "";
  return spaced.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * Renders a summarizable argument. A plain string is itself; a list of strings
 * is joined, because `TaskWait`/`TaskStop` summarize by their `delegationIds`
 * list (ADR 0089) and everything else summarizes by a scalar.
 */
function summaryText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value.join(", ");
  }
  return "";
}

/**
 * Which argument the collapsed row summary is showing, so expanded detail
 * blocks can skip repeating it.
 */
export function getToolSummaryKey(
  toolName: string | undefined,
  args: unknown,
): string | null {
  if (!args || typeof args !== "object") return null;
  const record = args as Record<string, unknown>;
  for (const key of SUMMARY_KEYS[getToolAction(toolName)]) {
    if (summaryText(record[key]).trim()) return key;
  }
  return null;
}

/**
 * The whole argument the collapsed row summarizes, unwrapped and untrimmed.
 * The summary is squeezed onto one line to fit the row; a reader copying a
 * multi-line command out of the head needs it the way it was written (D226).
 */
export function getToolSummaryValue(
  toolName: string | undefined,
  args: unknown,
): string {
  const key = getToolSummaryKey(toolName, args);
  if (!key) return "";
  return summaryText((args as Record<string, unknown>)[key]);
}

export function getToolSummary(toolName: string | undefined, args: unknown) {
  const action = getToolAction(toolName);
  if (getBashTaskAction(toolName, args)) return "";
  if (getProcessToolAction(toolName, args)) {
    const command = recordFromUnknown(args)?.command;
    return typeof command === "string" ? compact(command, 180) : "";
  }
  const sessionAction = getSessionTaskAction(toolName, args);
  if (sessionAction) return sessionTaskSummary(sessionAction, args);
  // A recognized browser action is already named by the row label. With no
  // target (for example a screenshot), leave its suffix empty rather than
  // falling back to raw arguments. Parse string envelopes the same way.
  if (getBrowserToolAction(toolName, args)) return getBrowserToolTarget(args);
  if (args && typeof args === "object") {
    const record = args as Record<string, unknown>;
    const key = getToolSummaryKey(toolName, args);
    if (key) {
      const value = compact(summaryText(record[key]));
      if (action === "list" && (key === "pattern" || key === "glob")) {
        const root = summaryText(record.path ?? record.cwd).trim();
        return root ? `匹配 ${value} · ${compact(root, 120)}` : `匹配 ${value}`;
      }
      return value;
    }
    // Browser calls describe themselves through `action`, not a path or query,
    // so they must never fall through to the raw-JSON fallback below: a row
    // reading `{"action":"evaluate",...}` tells the user nothing.
    const browserTarget = getBrowserToolTarget(args);
    if (browserTarget) return browserTarget;
    const fallback = formatToolValue(record);
    if (fallback && fallback !== "{}") return compact(fallback);
  }
  if (action === "use") return getToolDisplayName(toolName);
  return "";
}

export function formatToolDuration(totalSeconds: number) {
  const seconds = totalSeconds > 0 ? Math.max(1, Math.ceil(totalSeconds)) : 0;
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainingSeconds = seconds % 60;
  const parts: string[] = [];

  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (remainingSeconds > 0) parts.push(`${remainingSeconds}s`);
  if (parts.length === 0) parts.push("0s");

  return parts.join(" ");
}
