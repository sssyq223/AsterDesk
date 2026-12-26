export type PluginLauncherTriggerContrib = {
  id: string;
  pattern: string;
  flags?: string;
  title?: string | { en: string; "zh-CN": string };
};

/** One-shot input sent only to the chosen plugin panel. */
export type LauncherPayload = { triggerId: string; payload: string };

/** Launcher portion of the isolated panel's window.pluginBridge, not the worker API. */
export type PluginPanelLauncherApi = {
  consumeLauncherPayload(): LauncherPayload | null;
};

// Shared and the standalone SDK cannot import one another. Keep this structural
// check in sync with host-core's plugins/validation/launcher_triggers.rs.
function safePattern(pattern: string): boolean {
  if (typeof pattern !== "string" || pattern.length > 400 || !pattern.trim() ||
      [...pattern].length > 200) return false;
  const groups = [false];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      if (++i === pattern.length) return false;
    } else if (inClass) {
      if (ch === "]") inClass = false;
    } else if (ch === "[") {
      inClass = true;
    } else if (ch === "]") {
      return false;
    } else if (ch === "(") {
      groups.push(false);
      if (pattern[i + 1] === "?") i++; // Group modifier, not a quantifier.
    } else if (ch === ")") {
      if (groups.length === 1) return false;
      if (groups.pop()) {
        if (/^(?:[?*+]|\{\d+(?:,\d*)?\})/.test(pattern.slice(i + 1))) return false;
        groups[groups.length - 1] = true; // Extra parentheses do not remove ambiguity.
      }
    } else if (ch === "|" || ch === "*" || ch === "+" || ch === "?" ||
        (ch === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i)))) {
      groups[groups.length - 1] = true;
    }
  }
  return groups.length === 1 && !inClass;
}

function validFlags(flags: unknown): flags is string {
  return typeof flags === "string" && flags.length <= 4 && /^[ismu]*$/.test(flags) &&
    new Set(flags).size === flags.length;
}

function validLabel(text: unknown): boolean {
  return typeof text === "string" && text.length <= 240 && !!text.trim() && [...text].length <= 120;
}

function validTitle(title: unknown): boolean {
  return validLabel(title) || (!!title && typeof title === "object" && !Array.isArray(title) &&
    "en" in title && "zh-CN" in title && validLabel(title.en) && validLabel(title["zh-CN"]));
}

export function validateLauncherTriggers(entries: unknown): string | undefined {
  if (entries === undefined) return;
  const field = "contributes.launcherTriggers";
  if (!Array.isArray(entries)) return `${field} must be an array`;
  if (entries.length > 8) return `${field} is limited to 8 entries`;
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return `${field} entries must be objects`;
    }
    const { id, pattern, flags = "", title } = entry;
    if (typeof id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id)) {
      return `${field} entries need a valid id`;
    }
    if (ids.has(id)) return `${field} has duplicate id ${id}`;
    ids.add(id);
    if (!validFlags(flags)) return `${field} ${id} has invalid flags`;
    if (title !== undefined && !validTitle(title)) return `${field} ${id} has an invalid title`;
    if (!safePattern(pattern)) return `${field} ${id} has an unsafe or invalid pattern`;
    try {
      new RegExp(pattern, flags);
    } catch {
      return `${field} ${id} has an invalid pattern`;
    }
  }
}
