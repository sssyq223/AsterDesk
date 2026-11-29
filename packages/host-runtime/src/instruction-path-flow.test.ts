import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, realpath, stat, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadInstructionChain } from "@asterdesk/agent-runtime";
import { SessionSidecarPool } from "./session-sidecar-pool.js";
import type { SidecarHostLink } from "./agent-sidecar.js";
import { appendExternalInstructions, resolveInstructionTarget } from "./instruction-target.js";

type Request = { sessionId: string; toolName: string; toolCallId?: string; args: { path: string } };
type Result = { decision?: string | null; ok?: boolean; denied?: boolean; errorCode?: string; content?: unknown };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(project = false) {
  const base = await mkdtemp(join(tmpdir(), "instruction-flow-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const sibling = join(base, "sibling");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(sibling);
  await writeFile(join(sibling, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "sibling")}\n`);
  await writeFile(join(repo, "AGENTS.md"), "Primary rules");
  await writeFile(join(sibling, "AGENTS.md"), "Sibling rules");
  const pool = new SessionSidecarPool({ launch: { command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/session-worker.mjs", import.meta.url))] }, onStderr() {} });
  cleanups.push(() => pool.dispose());
  // Only the host boundary is simulated. It owns decisions and the filesystem
  // Read result, including directory errors and the production numbered window.
  const execute = async (_method: string, params: Request): Promise<Result> => {
    if (params.toolName === "Glob") return { ok: true, content: { matches: [] } };
    try {
      if ((await stat(params.args.path)).isDirectory()) return { ok: false, errorCode: "INVALID_ARGUMENT", content: { suggestedTool: "Glob" } };
      const text = (await readFile(params.args.path, "utf8")).replace(/\r\n/g, "\n");
      const rows = text ? text.replace(/\n$/, "").split("\n") : [];
      return { ok: true, content: { path: await realpath(params.args.path), content: `[${params.args.path}#AAAA]\n${rows.map((row, i) => `${i + 1}:${row}`).join("\n")}`,
        lineCount: rows.length, totalLines: rows.length, truncated: false } };
    } catch { return { ok: false, errorCode: "TOOL_FAILED" }; }
  };
  const call = vi.fn(async (method: string, params: Request): Promise<Result> =>
    method === "permissions.evaluate" ? { decision: "allow-once" } : execute(method, params));
  const host: SidecarHostLink = { call: call as SidecarHostLink["call"], onNotification: () => () => {}, onExit: () => () => {} };
  pool.setHost(host);
  pool.setProjectInstructionRoot("A", project ? repo : undefined);
  const global = join(base, "global.md");
  await writeFile(global, "Global rules");
  const resolver = vi.fn(({ projectPath, path }: { projectPath?: string; path: string }) => loadInstructionChain(projectPath, path, global));
  pool.setProjectInstructionResolver(resolver);
  const proxy = (path: string, extra: Record<string, unknown> = {}, sourceSessionId = "A") =>
    pool.call<{ result?: { entries: Array<{ source: string; content: string }> }; error?: unknown }>("test.proxy", {
      sessionId: "A", request: { method: "project.instructions.resolve", sourceSessionId,
        params: { sessionId: "A", path, ...extra } },
    });
  return { base, repo, sibling, pool, call, proxy, execute, host, resolver };
}
const contents = (value: { result?: { entries: Array<{ content: string }> } }) => value.result?.entries.map((entry) => entry.content);
const inside = (root: string, path: string) => { const tail = relative(root, path); return tail !== ".." && !tail.startsWith(`..${sep}`); };

describe("session-bound instruction discovery over real stdio", () => {
  it("loads external rules for a new leaf using authoritative host Reads", async () => {
    const { repo, proxy, call, resolver } = await fixture();
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "AGENTS.md"), "Nested rules");
    const path = join(repo, "src", "new", "file.ts");
    const result = await proxy(path, { projectPath: "forged-root" });
    expect(result.error).toBeUndefined();
    expect(contents(result)).toEqual(["Global rules", "Primary rules", "Nested rules"]);
    expect(call.mock.calls[0]).toEqual(["permissions.evaluate", { sessionId: "A", toolName: "Read", args: { path } }]);
    expect(call).toHaveBeenCalledWith("tools.execute", expect.objectContaining({ toolName: "Read", args: { path: join(repo, "AGENTS.md"), limit: 4000 } }));
    expect(resolver.mock.calls[0][0].projectPath).toBeUndefined();
  });

  it("waits for allow-once through host execution when static evaluation is pending", async () => {
    const { repo, proxy, call, execute } = await fixture();
    let approve!: () => void;
    let requested!: () => void;
    const pending = new Promise<void>((resolve) => { requested = resolve; });
    const approval = new Promise<void>((resolve) => { approve = resolve; });
    const path = join(repo, "new.txt");
    call.mockImplementation(async (method, params) => {
      if (method === "permissions.evaluate") return { decision: null };
      if (params.args.path === path) { requested(); await approval; }
      return execute(method, params);
    });
    const response = proxy(path);
    await pending;
    expect(call.mock.calls.filter(([method]) => method === "tools.execute").map(([, p]) => p.args.path)).toEqual([path]);
    approve();
    expect(contents(await response)).toEqual(["Global rules", "Primary rules"]);
    expect(call.mock.calls.some(([method, p]) => method === "tools.execute" && p.toolName === "Glob" && p.args.path === repo)).toBe(true);
  });

  it.each(["TOOL_DENIED", "TOOL_ABORTED"])("returns no chain after host %s", async (errorCode) => {
    const { repo, proxy, call, resolver } = await fixture();
    call.mockImplementation(async (method) => method === "permissions.evaluate" ? { decision: null } : { ok: false, errorCode });
    expect((await proxy(join(repo, "file.ts"))).error).toBeDefined();
    expect(call.mock.calls).toHaveLength(2);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("aborts only its own pending host preflight when the session is cancelled", async () => {
    const { repo, proxy, call, pool, resolver } = await fixture();
    let requested!: () => void;
    let finish!: (result: Result) => void;
    const pending = new Promise<void>((resolve) => { requested = resolve; });
    const approval = new Promise<Result>((resolve) => { finish = resolve; });
    call.mockImplementation(async (method) => {
      if (method === "permissions.evaluate") return { decision: null };
      if (method === "tools.abort") { finish({ ok: false, errorCode: "TOOL_ABORTED" }); return { ok: true }; }
      requested();
      return approval;
    });
    const response = proxy(join(repo, "file.ts"));
    await pending;
    const request = call.mock.calls.find(([method]) => method === "tools.execute")?.[1];
    await pool.call("agent.abort", { sessionId: "A" });
    expect((await response).error).toBeDefined();
    expect(call).toHaveBeenCalledWith("tools.abort", { sessionId: "A", toolCallId: request?.toolCallId });
    expect(resolver).not.toHaveBeenCalled();
  });
  it("does not expand a file grant into a parent directory grant", async () => {
    const { repo, proxy, call, execute, resolver } = await fixture();
    const path = join(repo, "new.ts");
    call.mockImplementation(async (method, params) => {
      if (method === "permissions.evaluate") return { decision: params.args.path === path ? "allow-once" : null };
      return params.toolName === "Glob" ? { ok: false, denied: true, errorCode: "TOOL_DENIED" } : execute(method, params);
    });
    expect((await proxy(path)).error).toBeDefined();
    expect(resolver).not.toHaveBeenCalled();
    expect(call.mock.calls.some(([method, p]) => method === "tools.execute" && p.args.path.endsWith("AGENTS.md"))).toBe(false);
  });

  it("does not expand a directory grant into parent metadata or rules", async () => {
    const { base, repo, proxy, call, execute } = await fixture();
    const scope = join(repo, "nested");
    await mkdir(scope);
    await writeFile(join(scope, "AGENTS.md"), "Scoped rules");
    call.mockImplementation(async (method, params) => {
      if (method === "permissions.evaluate") return { decision: inside(scope, params.args.path) ? "allow-once" : null };
      if (!inside(scope, params.args.path)) return { ok: false, denied: true, errorCode: "TOOL_DENIED" };
      return execute(method, params);
    });
    expect((await proxy(join(scope, "new.ts"))).error).toBeDefined();
    expect(call.mock.calls.filter(([method, p]) => method === "tools.execute" && p.toolName === "Read").every(([, p]) => inside(scope, p.args.path))).toBe(true);
    expect(call.mock.calls.some(([, p]) => p.args.path === base)).toBe(false);
  });

  it("loads sibling worktree rules without following its gitdir", async () => {
    const { sibling, repo, proxy, call } = await fixture(true);
    expect(contents(await proxy(join(sibling, "file.ts")))).toEqual(["Global rules", "Sibling rules"]);
    expect(call.mock.calls.some(([, p]) => p.args.path.startsWith(join(repo, ".git")))).toBe(false);
  });

  it("rejects denied/forged sessions before discovery", async () => {
    const { repo, proxy, call } = await fixture();
    call.mockResolvedValue({ decision: "deny" });
    expect((await proxy(join(repo, "file.ts"))).error).toBeDefined();
    expect(call.mock.calls).toHaveLength(1);
    call.mockClear();
    expect((await proxy(join(repo, "file.ts"), { sessionId: "B" }, "B")).error).toBeDefined();
    expect(call).not.toHaveBeenCalled();
  });

  it("keeps contained targets independent of the host and preserves global-only scratch", async () => {
    const { base, repo, proxy, pool, call } = await fixture(true);
    expect(contents(await proxy(join(repo, "new.ts")))).toEqual(["Global rules", "Primary rules"]);
    expect(call).not.toHaveBeenCalled();
    pool.setProjectInstructionRoot("A");
    const scratch = join(base, "scratch");
    await mkdir(scratch);
    expect(contents(await proxy(join(scratch, "new.txt")))).toEqual(["Global rules"]);
    call.mockClear();
    expect((await proxy("../repo/file.ts")).error).toBeDefined();
    expect(call).not.toHaveBeenCalled();
  });

  it("does not follow an instruction junction outside the confirmed repository", async () => {
    const { base, repo, proxy, call } = await fixture();
    const privateDir = join(base, "private");
    await mkdir(privateDir);
    await writeFile(join(privateDir, "CLAUDE.md"), "PRIVATE RULES");
    await symlink(privateDir, join(repo, ".claude"), process.platform === "win32" ? "junction" : "dir");
    await writeFile(join(repo, "AGENTS.md"), "");
    expect(contents(await proxy(join(repo, "file.ts")))).toEqual(["Global rules"]);
    expect(call.mock.calls.some(([, p]) => p.args.path.startsWith(privateDir))).toBe(false);
  });

  it.each([[false, false], [false, true], [true, true]])("resolves a directory link (existing=%s, ancestor=%s) to the external worktree", async (existing, ancestor) => {
    const { repo, sibling, proxy, call } = await fixture(true);
    const destination = existing ? sibling : join(sibling, "missing");
    const link = join(repo, "linked");
    await symlink(destination, link, process.platform === "win32" ? "junction" : "dir");
    const path = ancestor ? join(link, "new.ts") : link;
    expect(contents(await proxy(path))).toEqual(["Global rules", "Sibling rules"]);
    expect(call.mock.calls.some(([, p]) => p.args.path === sibling)).toBe(true);
  });

  it("does not read a linked git marker or its destination", async () => {
    const { repo, sibling, base, proxy, call } = await fixture();
    await rm(join(sibling, ".git"));
    await symlink(join(repo, ".git"), join(sibling, ".git"), process.platform === "win32" ? "junction" : "dir");
    expect(contents(await proxy(join(sibling, "new.ts")))).toEqual(["Global rules"]);
    expect(call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
    expect(call.mock.calls.some(([, params]) => params.args.path.startsWith(join(repo, ".git")))).toBe(false);
    expect(call.mock.calls.some(([, params]) => params.args.path === base)).toBe(true);
  });
  it("rejects link cycles and stale bindings without reading rules", async () => {
    const { repo, proxy, call, pool, execute } = await fixture();
    await symlink(join(repo, "b"), join(repo, "a"), process.platform === "win32" ? "junction" : "dir");
    await symlink(join(repo, "a"), join(repo, "b"), process.platform === "win32" ? "junction" : "dir");
    expect((await proxy(join(repo, "a", "leaf"))).error).toBeDefined();
    call.mockImplementation(async (method, params) => {
      pool.clearProjectInstructionRoot("A");
      return method === "permissions.evaluate" ? { decision: "allow-once" } : execute(method, params);
    });
    call.mockClear();
    expect((await proxy(join(repo, "file.ts"))).error).toBeDefined();
    expect(call.mock.calls).toHaveLength(1);
  });

  it("keeps the host denylist authoritative for instruction reads", async () => {
    const { repo, proxy, call, execute } = await fixture();
    const rule = join(repo, "AGENTS.md");
    call.mockImplementation(async (method, params) => {
      if (method === "permissions.evaluate") return { decision: "allow-once" };
      return params.args.path === rule ? { ok: false, errorCode: "WORKSPACE_PATH_DENIED" } : execute(method, params);
    });
    expect((await proxy(join(repo, "file.ts"))).error).toBeDefined();
  });

  it("preserves the global-first UTF-8 budget and rejects truncated host reads", async () => {
    expect(appendExternalInstructions({ entries: [{ source: "global", content: "x".repeat(32766) }] },
      [{ source: "external", content: "😀rules" }]).entries).toHaveLength(1);
    const { repo, host, call } = await fixture();
    call.mockImplementation(async (method) => method === "permissions.evaluate" ? { decision: "allow-once" } :
      { ok: true, content: { content: "[file#AAAA]\n1:rules", totalLines: 2, lineCount: 1, truncated: true } });
    await expect(resolveInstructionTarget(host, "A", undefined, join(repo, "file.ts"))).rejects.toThrow("INSTRUCTION_READ_INCOMPLETE");
  });
});
