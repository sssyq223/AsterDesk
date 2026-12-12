/**
 * Adapted from PI-Desktop at 22c68e487 (LGPL-3.0; repository LICENSE).
 * https://github.com/vastsa/PI-Desktop
 *
 * Pure parsing helpers for host-side application discovery (issue #2085).
 *
 * Everything here is string-in / string-out so the discovery scan in
 * `local-apps.ts` stays unit-testable without touching a real filesystem.
 * Path helpers are separator agnostic on purpose: the Windows scan sees `\`
 * paths while the macOS/Linux scans see `/` paths, and one test process
 * exercises all three platform readers.
 */
import { createHash } from "node:crypto";

/** Prefix of every discovered application id handed to the renderer. */
export const LOCAL_APP_ID_PREFIX = "app:";

/** A freedesktop `.desktop` entry, reduced to the fields the launcher needs. */
export interface ParsedDesktopEntry {
  name: string;
  exec: string;
  noDisplay: boolean;
  hidden: boolean;
  type: string;
  terminal: boolean;
  icon?: string;
  workingDirectory?: string;
}

/**
 * Field codes defined by the Desktop Entry Specification. They are
 * placeholders substituted by the launcher, never literal arguments, so they
 * must be removed before the executable is resolved.
 */
const DESKTOP_FIELD_CODE = /%[fFuUdDnNickvm]/g;

/** Shortcut / bundle names that are never launchable user applications. */
const NOISE_MARKERS = ["uninstall", "readme", "help", "documentation", "卸载"] as const;

/**
 * Parse the `[Desktop Entry]` group of a `.desktop` file.
 *
 * Returns `null` when the entry cannot describe a launchable application
 * (`Name` or `Exec` missing). `NoDisplay` / `Hidden` / `Type` are reported
 * verbatim so the caller decides visibility; see `isLaunchableDesktopEntry`.
 */
export function parseDesktopEntry(text: string): ParsedDesktopEntry | null {
  if (text.length > 262_144 || text.includes("\0")) return null;
  const values = new Map<string, string>();
  let parsedGroupHeader = false;
  let inMainGroup = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      parsedGroupHeader = true;
      inMainGroup = line === "[Desktop Entry]";
      continue;
    }
    if (!parsedGroupHeader || !inMainGroup) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    // Localized keys such as `Name[de]` never override the unlocalized value,
    // and the first occurrence of a key wins.
    if (key.includes("[") || values.has(key)) continue;
    values.set(key, line.slice(separator + 1).trim());
  }
  const name = values.get("Name") ?? "";
  const exec = values.get("Exec") ?? "";
  if (name.length === 0 || name.length > 256 || exec.length === 0) return null;
  return {
    name,
    exec,
    noDisplay: (values.get("NoDisplay") ?? "").toLowerCase() === "true",
    hidden: (values.get("Hidden") ?? "").toLowerCase() === "true",
    type: values.get("Type") ?? "",
    terminal: (values.get("Terminal") ?? "").toLowerCase() === "true",
    icon: values.get("Icon") || undefined,
    workingDirectory: values.get("Path") || undefined,
  };
}

/** `true` when the parsed entry should appear in the launcher. */
export function isLaunchableDesktopEntry(entry: ParsedDesktopEntry): boolean {
  if (entry.noDisplay || entry.hidden || entry.terminal) return false;
  return entry.type.toLowerCase() === "application";
}

/** Remove desktop field codes (`%f`, `%U`, `%i`, `%c`, `%k`, ...). */
export function stripFieldCodes(exec: string): string {
  return exec
    .replace(DESKTOP_FIELD_CODE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** First whitespace-delimited token, honouring double-quoted tokens. */
export function firstToken(command: string): string {
  const trimmed = command.trim();
  if (trimmed.startsWith('"')) {
    const closing = trimmed.indexOf('"', 1);
    if (closing > 0) return trimmed.slice(1, closing);
  }
  const space = trimmed.search(/\s/);
  return space < 0 ? trimmed : trimmed.slice(0, space);
}

/**
 * Resolve the executable of an `Exec` line: the first token after field-code
 * removal is either an absolute path or a bare command name looked up on
 * `PATH`. Returns `null` when nothing is left.
 */
export function desktopExecutable(exec: string): string | null {
  return parseDesktopCommand(exec)?.executable ?? null;
}

/** Desktop Exec quoting is parsed as data; shell interpolation never runs. */
export function parseDesktopCommand(
  exec: string,
  fields: { name?: string; desktopFile?: string; icon?: string } = {},
): { executable: string; args: string[] } | null {
  if (exec.length > 16_384 || /[\0\r\n]/.test(exec)) return null;
  const tokens: string[] = [];
  let token = "";
  let quoted = false;
  let started = false;
  for (let index = 0; index < exec.length; index += 1) {
    const char = exec[index];
    if (char === "\\") {
      const next = exec[++index];
      if (next === undefined) return null;
      if (!quoted || ['"', "`", "$", "\\"].includes(next)) token += next;
      else token += `\\${next}`;
      started = true;
    } else if (char === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/.test(char)) {
      if (started) tokens.push(token);
      token = "";
      started = false;
    } else {
      token += char;
      started = true;
    }
    if (tokens.length > 128) return null;
  }
  if (quoted) return null;
  if (started) tokens.push(token);
  const expanded: string[] = [];
  for (const value of tokens) {
    // No files/URLs are supplied by this launcher. Multi-argument placeholders
    // are legal only as complete arguments; malformed codes reject the entry.
    if (value === "%c" && fields.name) expanded.push(fields.name);
    if (value === "%k" && fields.desktopFile) expanded.push(fields.desktopFile);
    if (value === "%i" && fields.icon) expanded.push("--icon", fields.icon);
    if (/^%[fFuUdDnNickvm]$/.test(value)) continue;
    const literal = value.replace(/%%/g, "\0");
    if (literal.includes("%")) return null;
    expanded.push(literal.replace(/\0/g, "%"));
  }
  const [executable, ...args] = expanded;
  if (!executable || executable.startsWith("-") || executable.includes("=")) return null;
  if (!isAbsolutePath(executable) && /[\\/]/.test(executable)) return null;
  return { executable, args };
}

/** Last path segment, for both `/` and `\` separated paths. */
export function basename(target: string): string {
  const normalized = target.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index < 0 ? normalized : normalized.slice(index + 1);
}

/** Strip a known, case-insensitive suffix such as `.lnk` or `.app`. */
export function stripExtension(name: string, extension: string): string {
  return name.toLowerCase().endsWith(extension.toLowerCase())
    ? name.slice(0, name.length - extension.length)
    : name;
}

/** Strip the final `.ext` of a file name; dotfiles are left untouched. */
export function stripFileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Join two path segments while keeping the separator style of `base`. */
export function joinPath(base: string, name: string): string {
  if (base.length === 0) return name;
  if (base.endsWith("/") || base.endsWith("\\")) return `${base}${name}`;
  const separator = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base}${separator}${name}`;
}

/** `true` for POSIX absolute paths, drive-letter paths and UNC shares. */
export function isAbsolutePath(target: string): boolean {
  return (
    target.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(target) ||
    target.startsWith("\\\\")
  );
}

/** Lowercase slug usable inside an application id. */
export function slugIdPart(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "app";
}

/**
 * Stable application id: `app:<executable>-<sha1(seed)[0..8]>`.
 *
 * The seed is the absolute launch target (or bundle / desktop-file path), so
 * an id survives renaming the visible entry but changes when the installed
 * executable moves.
 */
export function localAppId(executableName: string, seed: string): string {
  const digest = createHash("sha1").update(seed).digest("hex").slice(0, 8);
  return `${LOCAL_APP_ID_PREFIX}${slugIdPart(executableName)}-${digest}`;
}

/**
 * Uninstallers, readme files and help documents are shipped next to the real
 * shortcuts but are not applications; match case-insensitively on either the
 * shortcut name or the resolved target.
 */
export function isNoiseShortcut(...candidates: string[]): boolean {
  return candidates.some((candidate) => {
    const lowered = candidate.toLowerCase();
    return NOISE_MARKERS.some((marker) => lowered.includes(marker));
  });
}
