import { posix } from "node:path";
import { isUtf8 } from "node:buffer";
import {
  EXPERT_AVATAR_MAX_BYTES,
  EXPERT_PROMPT_MAX_BYTES,
  type PluginExpertContrib,
} from "@asterdesk/plugin-sdk";
import type { CheckIssue } from "./check.js";

type Resource = { path: string; size: number; read: () => Promise<Uint8Array> };

function validAvatar(path: string, bytes: Uint8Array): boolean {
  const header = Buffer.from(bytes.subarray(0, 12));
  switch (posix.extname(path).toLowerCase()) {
    case ".png": return header.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    case ".jpg":
    case ".jpeg": return header.subarray(0, 3).toString("hex") === "ffd8ff";
    case ".gif": return /^GIF8[79]a/.test(header.toString("latin1"));
    case ".webp": return /^RIFF.{4}WEBP$/s.test(header.toString("latin1"));
    case ".svg": {
      if (!isUtf8(bytes)) return false;
      const svg = Buffer.from(bytes).toString("utf8").toLowerCase();
      if (!/<svg\b/.test(svg) || /<(script|iframe|object|embed|animate|set)|:script|foreignobject|(?:java|vb)script:|data:text\/html|\bon[a-z]+\s*=/.test(svg)) {
        return false;
      }
      if (/<\s*[^<>\s]*&#/.test(svg)) return false;
      if (svg.includes("&#") && svg.split(/[<>]/).some(part => part.includes("script") && part.includes("&#"))) {
        return false;
      }
      for (const attr of svg.matchAll(/(?:^|[\s<:])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/g)) {
        const value = (attr[1] ?? attr[2] ?? attr[3]).replace(/[\s\x00-\x1f\x7f]/g, "");
        if (value.includes("&#") || /^(?:(?:https?:)?\/\/|(?:java|vb)script:|data:text\/html)/.test(value)) return false;
      }
      return true;
    }
    default: return false;
  }
}

/** Only selected regular files can satisfy a contribution, never excluded files or symlinks. */
export async function checkExpertResources(
  experts: readonly PluginExpertContrib[],
  files: readonly Resource[],
): Promise<CheckIssue[]> {
  const selected = new Map(files.map(file => [file.path, file]));
  const checked = new Set<string>();
  const errors: CheckIssue[] = [];
  async function verify(field: string, path: string | undefined, kind: "avatar" | "text" | "file") {
    if (!path) return;
    const name = posix.normalize(path.replaceAll("\\", "/"));
    const key = kind + ":" + name;
    if (checked.has(key)) return;
    checked.add(key);
    const file = selected.get(name);
    const label = field + ' "' + path + '"';
    if (!file) {
      errors.push({ code: "expert.resource-missing", message: label + " is missing from the package" });
      return;
    }
    if (kind === "file") return;
    const limit = kind === "avatar" ? EXPERT_AVATAR_MAX_BYTES : EXPERT_PROMPT_MAX_BYTES;
    if (file.size > limit || (kind === "avatar" && !file.size)) {
      errors.push({ code: "expert.resource-size", message: label + " has invalid size (limit " + limit + " bytes)" });
      return;
    }
    const data = await file.read();
    if (data.length > limit || !(kind === "avatar" ? validAvatar(name, data) : isUtf8(data))) {
      errors.push({ code: "expert.resource-invalid", message: label + " has invalid " + (kind === "avatar" ? "image content" : "UTF-8 text") });
    }
  }
  for (const expert of experts) {
    const root = "contributes.experts." + expert.id;
    await verify(root + ".avatar", expert.avatar, "avatar");
    for (const [key, version] of Object.entries(expert.versions)) {
      const prefix = root + ".versions." + key;
      await verify(prefix + ".entry", version.entry, "file");
      await verify(prefix + ".promptFile", version.promptFile, "text");
      for (const skill of version.skills ?? []) await verify(prefix + ".skills", skill, "text");
      for (const role of version.subagents?.local ?? []) {
        await verify(prefix + ".subagents.local." + role.name + ".promptFile", role.promptFile, "text");
      }
      for (const server of version.privateMcpServers ?? []) {
        if (server.transport === "stdio" && server.command && /[\\/]/.test(server.command)) {
          await verify(prefix + ".privateMcpServers." + server.id + ".command", server.command, "file");
        }
      }
    }
  }
  return errors;
}
