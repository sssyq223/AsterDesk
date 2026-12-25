export type PluginLauncherTriggerContrib = {
  id: string;
  pattern: string;
  flags?: string;
  title?: string | { en: string; "zh-CN": string };
};

/** One-shot input sent only to the chosen plugin panel. */
export type LauncherPayload = { triggerId: string; payload: string };

/** The host resolves localized titles before sending metadata to the launcher. */
export type LauncherTriggerMeta = Omit<PluginLauncherTriggerContrib, "title"> & { title?: string };

export const LAUNCHER_TRIGGER_INPUT_MAX_LENGTH = 256;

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

/** Match only a whole trimmed input, even with multiline anchors or alternatives. */
export function matchLauncherTrigger(
  trigger: Pick<LauncherTriggerMeta, "id" | "pattern" | "flags">,
  input: string,
): boolean {
  try {
    if (typeof input !== "string") return false;
    const text = input.trim();
    if (!text || text.length > LAUNCHER_TRIGGER_INPUT_MAX_LENGTH) return false;
    const { id, pattern, flags = "" } = trigger;
    if (typeof id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id) ||
        !validFlags(flags) || !safePattern(pattern)) return false;
    // Sticky starts at zero; the negative lookahead, unlike $, cannot end at a newline.
    return new RegExp(`(?:${pattern})(?![\\s\\S])`, `${flags}y`).test(text);
  } catch {
    // Stale metadata or unsupported JavaScript syntax must not interrupt typing.
    return false;
  }
}
