import { randomUUID } from "node:crypto";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SidecarHostLink } from "./agent-sidecar.js";

type Instruction = { source: string; content: string };
type ReadResult = {
  ok?: boolean; isError?: boolean; denied?: boolean; errorCode?: string;
  content?: { content?: string; truncated?: boolean; lineCount?: number; totalLines?: number; suggestedTool?: string };
};

function within(root: string, target: string): boolean {
  const path = relative(root, target);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}
function missing(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/** Match host-core's existing-ancestor resolution, including dangling links. */
async function canonicalTarget(path: string): Promise<string> {
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    const suffix: string[] = [];
    let ancestor = current;
    for (;;) {
      try {
        const info = await lstat(ancestor);
        if (info.isSymbolicLink()) {
          current = resolve(dirname(ancestor), await readlink(ancestor), ...suffix);
          break;
        }
        return resolve(await realpath(ancestor), ...suffix);
      } catch (error) {
        if (!missing(error)) throw error;
        const parent = dirname(ancestor);
        if (parent === ancestor) throw error;
        suffix.unshift(relative(parent, ancestor));
        ancestor = parent;
      }
    }
  }
  throw new Error("INSTRUCTION_TARGET_INVALID: too many symlink hops");
}

/** Decode the host's Read window; never reopen an external rule in Node. */
function readText(result: ReadResult): string {
  const window = result.content;
  if (!window || typeof window.content !== "string" || !Number.isInteger(window.lineCount) || window.truncated ||
      window.lineCount !== window.totalLines) {
    throw new Error("INSTRUCTION_READ_INCOMPLETE");
  }
  const rows = window.lineCount === 0 ? [] : window.content.split("\n").slice(1);
  return rows.map((row, index) => {
    const prefix = `${index + 1}:`;
    if (!row.startsWith(prefix)) throw new Error("INSTRUCTION_READ_INVALID");
    return row.slice(prefix.length);
  }).join("\n");
}

/** Apply the loader's shared UTF-8 budget after global defaults. */
export function appendExternalInstructions(base: unknown, entries: Instruction[]): { entries: Instruction[] } {
  const result: Instruction[] = [];
  let remaining = 32 * 1024;
  const globals = base && typeof base === "object" && "entries" in base && Array.isArray(base.entries)
    ? base.entries as Instruction[] : [];
  for (const entry of [...globals, ...entries]) {
    if (remaining <= 0) break;
    let content = "";
    for (const char of entry.content) {
      const bytes = Buffer.byteLength(char, "utf8");
      if (bytes > remaining) break;
      remaining -= bytes;
      content += char;
    }
    if (content) result.push({ source: entry.source, content });
  }
  return { entries: result };
}

/** Only the trusted parent calls this; the worker supplies a target, never a root. */
export async function resolveInstructionTarget(
  host: SidecarHostLink | null,
  sessionId: string,
  projectPath: string | undefined,
  input: string,
  assertCurrent: () => void = () => {},
  signal?: AbortSignal,
): Promise<{ projectPath?: string; path: string; externalInstructions?: Instruction[]; revalidate: () => Promise<void> }> {
  if (!input.trim() || input.includes("\0") || (!projectPath && !isAbsolute(input))) {
    throw new Error("INSTRUCTION_TARGET_INVALID: an absolute target is required without a project");
  }
  const absolute = resolve(projectPath ?? dirname(input), input);
  const evaluate = async (path: string): Promise<boolean> => {
    checkCurrent();
    if (!host) throw new Error("INSTRUCTION_TARGET_UNAUTHORIZED: host unavailable");
    const permission = await host.call<{ decision?: string | null }>("permissions.evaluate", {
      sessionId, toolName: "Read", args: { path },
    });
    checkCurrent();
    if (permission.decision === "deny") throw new Error("INSTRUCTION_TARGET_UNAUTHORIZED: Read denied");
    return permission.decision === "allow-once" || permission.decision === "allow-session";
  };
  const checkCurrent = () => {
    assertCurrent();
    if (signal?.aborted) throw new Error("INSTRUCTION_TARGET_UNAUTHORIZED: cancelled");
  };
  const execute = async (toolName: string, args: Record<string, unknown>): Promise<ReadResult> => {
    checkCurrent();
    if (!host) throw new Error("INSTRUCTION_TARGET_UNAUTHORIZED: host unavailable or cancelled");
    const toolCallId = `instruction:${randomUUID()}`;
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        void host.call("tools.abort", { sessionId, toolCallId }).then(
          () => reject(new Error("INSTRUCTION_TARGET_UNAUTHORIZED: cancelled")), reject,
        );
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    let result: ReadResult;
    try {
      result = await Promise.race([host.call<ReadResult>("tools.execute", {
        sessionId, toolCallId, toolName, mode: "agent", args,
      }), cancelled]);
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    checkCurrent();
    if (result.denied || result.errorCode === "TOOL_DENIED" || result.errorCode === "TOOL_ABORTED") {
      throw new Error(`INSTRUCTION_TARGET_UNAUTHORIZED: ${result.errorCode ?? "Read denied"}`);
    }
    return result;
  };
  const read = (path: string) => execute("Read", { path, limit: 4000 });
  // External targets are evaluated before filesystem probes. Pending decisions use
  // the real host request/wait/cancel path; they never become a local grant.
  const lexicalBound = projectPath && within(resolve(projectPath), absolute);
  if (!lexicalBound && !(await evaluate(absolute))) {
    const approval = await read(absolute);
    // A new leaf can fail to read after approval. Only then may metadata be
    // resolved; no failed Read result authorizes reading rule contents locally.
    if (!approval.ok && !(approval.errorCode === "INVALID_ARGUMENT" && approval.content?.suggestedTool === "Glob") && approval.errorCode !== "TOOL_FAILED") {
      throw new Error("INSTRUCTION_TARGET_UNAUTHORIZED: target Read failed");
    }
  }
  const target = await canonicalTarget(absolute);
  const bound = projectPath ? await canonicalTarget(resolve(projectPath)) : undefined;
  const assertStable = async (expectedRoot?: string) => {
    checkCurrent();
    const currentTarget = await canonicalTarget(absolute);
    checkCurrent();
    const currentBound = projectPath ? await canonicalTarget(resolve(projectPath)) : undefined;
    checkCurrent();
    const currentRoot = expectedRoot ? await canonicalTarget(expectedRoot) : undefined;
    checkCurrent();
    if (currentTarget !== target || currentBound !== bound || currentRoot !== expectedRoot) {
      throw new Error("INSTRUCTION_TARGET_CHANGED: canonical target or project root changed");
    }
  };
  checkCurrent();
  const directory = await stat(target).then((info) => info.isDirectory(), (error: unknown) => {
    if (missing(error)) return false;
    throw error;
  });
  const path = directory ? join(target, ".asterdesk-instruction-target") : target;
  await assertStable();
  if (bound && within(bound, target)) {
    return { projectPath: projectPath && bound === resolve(projectPath) ? projectPath : bound, path, revalidate: assertStable };
  }
  if (lexicalBound) {
    if (!(await evaluate(target))) {
      const approval = await read(target);
      if (!approval.ok && !(approval.errorCode === "INVALID_ARGUMENT" && approval.content?.suggestedTool === "Glob") && approval.errorCode !== "TOOL_FAILED") {
        throw new Error("INSTRUCTION_TARGET_UNAUTHORIZED: target Read failed");
      }
    }
  }

  // A file approval does not cover its parents. Every directory must be
  // authorized separately before .git/filename metadata is inspected. Ancestor
  // approval never expands to an ancestor: each pending scope asks separately.
  const directories: string[] = [];
  let root: string | undefined;
  let start = directory ? target : dirname(target);
  for (;;) {
    try { await stat(start); break; }
    catch (error) {
      if (!missing(error) || dirname(start) === start) throw error;
      start = dirname(start);
    }
  }
  for (let current = start; ; current = dirname(current)) {
    if (!(await evaluate(current))) {
      const approval = await execute("Glob", {
        path: current, pattern: "{.git,AGENTS.override.md,AGENTS.md,CLAUDE.md,.claude/CLAUDE.md}", limit: 1,
      });
      if (!approval.ok || approval.isError || approval.denied) {
        throw new Error("INSTRUCTION_TARGET_UNAUTHORIZED: directory discovery denied");
      }
    }
    assertCurrent();
    directories.unshift(current);
    try {
      const marker = join(current, ".git");
      const info = await lstat(marker);
      if (info.isDirectory()) root = current;
      else if (info.isFile()) {
        const result = await read(marker);
        if (!result.ok || result.isError) throw new Error("INSTRUCTION_MARKER_READ_FAILED");
        if (/^gitdir:\s*\S+/m.test(readText(result))) root = current;
      }
      if (root) break;
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (dirname(current) === current) break;
  }
  if (!root) {
    await assertStable();
    return { path, externalInstructions: [], revalidate: assertStable };
  }

  const entries: Instruction[] = [];
  for (const current of directories) {
    for (const name of ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md", join(".claude", "CLAUDE.md")]) {
      assertCurrent();
      try {
        const file = join(current, name);
        const canonical = await realpath(file);
        if (!within(root, canonical)) continue;
        const result = await read(canonical);
        if (!result.ok || result.isError) throw new Error("INSTRUCTION_RULE_READ_FAILED");
        const content = readText(result).trim();
        if (!content) continue;
        entries.push({ source: relative(root, file).replace(/\\/g, "/") || name, content });
        break;
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
  }
  // The regular resolver receives no external root: it supplies global/group
  // defaults only. All external bytes above came through authoritative Read.
  await assertStable(root);
  return { path, externalInstructions: entries, revalidate: () => assertStable(root) };
}
