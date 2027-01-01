import type { PluginMcpServerContrib } from "./index.js";

export const MCP_SERVER_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const MCP_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MCP_HEADER_KEY = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const BARE_COMMAND = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const FORBIDDEN_REF_KEYS = new Set(
  [...Object.getOwnPropertyNames(Object.prototype), "prototype"].map((key) => key.toLowerCase()),
);
const PROTECTED_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "PYTHONSTARTUP",
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "PI_PLUGIN_ID",
]);

export type McpValidationResult =
  | { ok: true; server: PluginMcpServerContrib }
  | { ok: false; error: string };

/** Identify loopback hosts for callers that want to explain local endpoints. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function checkRelativePath(value: string, field: string): string | undefined {
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return `${field} must not be an absolute path`;
  }
  if (value.split(/[\\/]/).includes("..")) {
    return `${field} must not contain ".."`;
  }
  return undefined;
}

function hasControlBreak(value: string): boolean {
  return value.includes("\r") || value.includes("\n");
}

function isSettingRef(value: unknown): value is { setting: string } {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "setting")) {
    return false;
  }
  const setting = (value as { setting?: unknown }).setting;
  return typeof setting === "string" && setting.length > 0 && !setting.includes("\0") &&
    !FORBIDDEN_REF_KEYS.has(setting.toLowerCase());
}

function checkRefRecord(
  record: unknown,
  keyPattern: RegExp | undefined,
  field: string,
  mode?: "env" | "headers",
): string | undefined {
  if (record === undefined) return undefined;
  if (typeof record !== "object" || record === null || Array.isArray(record)) {
    return `${field} must be an object`;
  }
  for (const [key, value] of Object.entries(record)) {
    if (FORBIDDEN_REF_KEYS.has(key.toLowerCase()) || key.includes("\0") || (keyPattern && !keyPattern.test(key))) {
      return `${field} key "${key}" is not allowed`;
    }
    if (mode === "env" && PROTECTED_ENV_KEYS.has(key.toUpperCase())) {
      return `${field} key "${key}" is protected and cannot be overridden`;
    }
    if (typeof value === "string") {
      if (value.includes("\0")) return `${field}.${key} must not contain NUL bytes`;
      if (mode === "headers" && hasControlBreak(value)) {
        return `${field}.${key} literal or setting reference must not contain CR/LF characters`;
      }
      continue;
    }
    if (isSettingRef(value)) continue;
    return `${field}.${key} must be a string or setting reference { setting: "<key>" }`;
  }
  return undefined;
}

function urlAuthorityHasAt(url: string): boolean {
  const schemeEnd = url.indexOf("://");
  if (schemeEnd < 0) return false;
  const rest = url.slice(schemeEnd + 3);
  const endMatch = rest.search(/[/?#]/);
  const authority = endMatch >= 0 ? rest.slice(0, endMatch) : rest;
  return authority.includes("@");
}

/**
 * Validate one `contributes.mcpServers` entry.
 *
 * stdio servers may only name a bare executable or a plugin-relative one, and
 * remote servers may use either HTTP or HTTPS; callers should warn about
 * non-loopback HTTP because its requests are not encrypted.
 */
export function validateMcpServer(raw: unknown): McpValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "mcp server entry must be an object" };
  }
  const server = raw as PluginMcpServerContrib;
  if (typeof server.id !== "string" || !MCP_SERVER_ID.test(server.id)) {
    return { ok: false, error: "mcp server id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}" };
  }
  if (server.transport !== "stdio" && server.transport !== "http") {
    return { ok: false, error: `mcp server "${server.id}" transport must be "stdio" or "http"` };
  }
  const label = `mcp server "${server.id}"`;

  if (server.transport === "stdio") {
    if (server.url !== undefined || server.headers !== undefined) {
      return { ok: false, error: `${label} must not set url or headers` };
    }
    if (typeof server.command !== "string" || !server.command.trim()) {
      return { ok: false, error: `${label} requires command` };
    }
    if (server.command.includes("\0") || hasControlBreak(server.command)) {
      return { ok: false, error: `${label} command must not contain NUL, CR, or LF characters` };
    }
    const command = server.command.trim();
    const pathError = checkRelativePath(command, `${label} command`);
    if (pathError) return { ok: false, error: pathError };
    if (!/[\\/]/.test(command) && !BARE_COMMAND.test(command)) {
      return { ok: false, error: `${label} command is not a valid executable name` };
    }
    if (server.args !== undefined) {
      if (!Array.isArray(server.args) || server.args.some((arg) => typeof arg !== "string")) {
        return { ok: false, error: `${label} args must be an array of strings` };
      }
      if (server.args.some((arg) => arg.includes("\0") || hasControlBreak(arg))) {
        return { ok: false, error: `${label} args must not contain NUL, CR, or LF characters` };
      }
    }
    const envError = checkRefRecord(server.env, MCP_ENV_KEY, `${label} env`, "env");
    if (envError) return { ok: false, error: envError };
    return { ok: true, server };
  }

  if (server.command !== undefined || server.args !== undefined || server.env !== undefined) {
    return { ok: false, error: `${label} must not set command, args or env` };
  }
  if (typeof server.url !== "string" || !server.url.trim()) {
    return { ok: false, error: `${label} requires url` };
  }
  if (server.url.includes("\0")) {
    return { ok: false, error: `${label} url must not contain NUL bytes` };
  }
  if (urlAuthorityHasAt(server.url)) {
    return { ok: false, error: `${label} url must not contain "@" in authority` };
  }
  let parsed: URL;
  try {
    parsed = new URL(server.url);
  } catch {
    return { ok: false, error: `${label} url is not a valid absolute url` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `${label} url must use http or https` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: `${label} url must not contain credentials` };
  }
  const headerError = checkRefRecord(server.headers, MCP_HEADER_KEY, `${label} headers`, "headers");
  if (headerError) return { ok: false, error: headerError };
  return { ok: true, server };
}

export type McpRefResolution =
  | { ok: true; values: Record<string, string> }
  | { ok: false; error: string };

/**
 * Resolve literal values and `{ setting: "<key>" }` references against the
 * plugin's own settings. Host process environment is never consulted.
 * Pass the transport's mode to enforce its key and value restrictions.
 * Without a mode, special keys, malformed references and NUL remain forbidden.
 */
export function resolveMcpRefs(
  record: Record<string, string | { setting: string }> | undefined,
  settings: Record<string, unknown>,
  mode?: "env" | "headers",
): McpRefResolution {
  const keyPattern = mode === "env" ? MCP_ENV_KEY : mode === "headers" ? MCP_HEADER_KEY : undefined;
  const recordError = checkRefRecord(record, keyPattern, "mcp references", mode);
  if (recordError) return { ok: false, error: recordError };
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(record ?? {})) {
    let resolved: string;
    if (typeof value === "string") {
      resolved = value;
    } else {
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
        return { ok: false, error: "plugin settings must be an object" };
      }
      if (!Object.hasOwn(settings, value.setting)) {
        return { ok: false, error: `setting "${value.setting}" is not configured` };
      }
      const raw = settings[value.setting];
      if (raw === undefined || raw === null || raw === "") {
        return { ok: false, error: `setting "${value.setting}" is not configured` };
      }
      if (typeof raw !== "string" && typeof raw !== "boolean" && !(typeof raw === "number" && Number.isFinite(raw))) {
        return { ok: false, error: `setting "${value.setting}" must be a string, finite number or boolean` };
      }
      resolved = String(raw);
    }
    if (resolved.includes("\0")) {
      return { ok: false, error: `value for "${key}" must not contain NUL bytes` };
    }
    if (mode === "headers" && hasControlBreak(resolved)) {
      return { ok: false, error: `header "${key}" must not contain CR/LF characters` };
    }
    values[key] = resolved;
  }
  return { ok: true, values };
}
