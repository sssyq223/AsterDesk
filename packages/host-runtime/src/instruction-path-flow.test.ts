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
async function fixture(project = false, worker = "session-worker.mjs") {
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
    args: [fileURLToPath(new URL(`./fixtures/${worker}`, import.meta.url))] }, onStderr() {} });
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
  const cancel = (requestId: unknown, extra: Record<string, unknown> = {}, sourceSessionId = "A") =>
    pool.call<{ result?: { cancelled: boolean }; error?: unknown }>("test.proxy", {
      sessionId: "A", request: { method: "project.instructions.cancel", sourceSessionId,
        params: { sessionId: "A", requestId, ...extra } },
    });
  return { base, repo, sibling, pool, call, proxy, cancel, execute, host, resolver };
}
const contents = (value: { result?: { entries: Array<{ content: string }> } }) => value.result?.entries.map((entry) => entry.content);
const inside = (root: string, path: string) => { const tail = relative(root, path); return tail !== ".." && !tail.startsWith(`..${sep}`); };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("session-bound instruction discovery over real stdio", () => {
  it.each(["target", "root", "external", "scratch"])("rejects a %s junction retarget during the instruction loader await", async (kind) => {
    const { base, repo, sibling, pool, proxy, resolver, call } = await fixture(kind === "target" || kind === "root");
    const first = kind === "scratch" ? join(base, "scratch-first") : repo;
    const second = kind === "scratch" ? join(base, "scratch-second") : sibling;
    if (kind === "scratch") { await mkdir(first); await mkdir(second); }
    const link = join(base, "loader-link");
    await symlink(first, link, process.platform === "win32" ? "junction" : "dir");
    if (kind === "root") pool.setProjectInstructionRoot("A", link);
    if (kind === "target") pool.setProjectInstructionRoot("A", base);
    const started = deferred<void>(), release = deferred<void>();
    const original = resolver.getMockImplementation()!;
    resolver.mockImplementation(async (input) => {
      const result = await original(input);
      started.resolve();
      await release.promise;
      return result;
    });
    const response = proxy(join(kind === "root" ? repo : link, "new.ts"));
    await started.promise;
    const permissionsAndReads = call.mock.calls.length;
    await rm(link, { recursive: true });
    await symlink(second, link, process.platform === "win32" ? "junction" : "dir");
    release.resolve();
    expect(await response).toMatchObject({ error: { message: expect.stringContaining("INSTRUCTION_TARGET_CHANGED") } });
    expect(call.mock.calls).toHaveLength(permissionsAndReads);
  });

  it.each(["Read", "Glob"])("cancels only the named pending %s approval and ignores a late success", async (toolName) => {
    const { repo, pool, proxy, cancel, call, execute, resolver } = await fixture();
    const left = join(repo, "left"), right = join(repo, "right");
    for (const scope of [left, right]) {
      await mkdir(scope);
      await writeFile(join(scope, "AGENTS.md"), `${scope === left ? "Left" : "Right"} rules`);
    }
    const firstStarted = deferred<void>(), secondStarted = deferred<void>();
    const firstApproval = deferred<void>(), secondApproval = deferred<void>();
    const pendingPath = (scope: string) => toolName === "Read" ? join(scope, "new.ts") : scope;
    call.mockImplementation(async (method, params) => {
      if (method === "permissions.evaluate") return { decision: toolName === "Read" || [left, right].includes(params.args.path) ? null : "allow-once" };
      if (method === "tools.abort") return { ok: true };
      if (params.toolName === toolName && params.args.path === pendingPath(left)) {
        firstStarted.resolve(); await firstApproval.promise;
      }
      if (params.toolName === toolName && params.args.path === pendingPath(right)) {
        secondStarted.resolve(); await secondApproval.promise;
      }
      return execute(method, params);
    });
    const first = proxy(join(left, "new.ts"), { requestId: "request" });
    const second = proxy(join(right, "new.ts"), { requestId: " request " });
    await Promise.all([firstStarted.promise, secondStarted.promise]);
    const firstTool = call.mock.calls.find(([method, params]) => method === "tools.execute" && params.args.path === pendingPath(left))?.[1];
    const forged = await cancel(" request ", { sessionId: "B" }, "B");
    const unknown = await cancel("unknown");
    const cancelled = await cancel("request");
    const firstResult = await first;
    // The cancelled Host execution intentionally ignores tools.abort and later
    // returns success. That reply must never resume discovery or return rules.
    firstApproval.resolve(); secondApproval.resolve();
    const secondResult = await second;
    expect(forged.error).toBeDefined();
    expect(unknown).toMatchObject({ result: { cancelled: false } });
    expect(cancelled).toMatchObject({ result: { cancelled: true } });
    expect(firstResult.error).toBeDefined();
    expect(contents(secondResult)).toEqual(["Global rules", "Primary rules", "Right rules"]);
    expect(call.mock.calls.filter(([method]) => method === "tools.abort")).toEqual([
      ["tools.abort", { sessionId: "A", toolCallId: firstTool?.toolCallId }],
    ]);
    expect(call.mock.calls.some(([method, params]) => method === "tools.execute" && params.args.path === join(left, "AGENTS.md"))).toBe(false);
    expect(resolver).toHaveBeenCalledOnce();
    expect(await cancel("request")).toMatchObject({ result: { cancelled: false } });
    expect(await cancel(undefined)).toMatchObject({ error: expect.anything() });
    // Unmatched cancellations do not leave a tombstone for future resolutions.
    expect(contents(await proxy(join(repo, "future.ts"), { requestId: "unknown" }))).toEqual(["Global rules", "Primary rules"]);
    await pool.dispose();
  });

  it("registers cancellation before an asynchronous assistant-policy lookup", async () => {
    const { repo, pool, proxy, cancel, resolver, call } = await fixture(true);
    const started = deferred<void>(), release = deferred<boolean>();
    pool.setAssistantSessionResolver(async () => { started.resolve(); return release.promise; });
    const response = proxy(join(repo, "new.ts"), { requestId: "policy-wait" });
    await started.promise;
    const cancellation = await cancel("policy-wait");
    expect((await response).error).toBeDefined();
    release.resolve(false);
    expect(cancellation).toMatchObject({ result: { cancelled: true } });
    expect(resolver).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    expect(await cancel("policy-wait")).toMatchObject({ result: { cancelled: false } });
    pool.setAssistantSessionResolver(async () => false);
    expect(contents(await proxy(join(repo, "retry.ts"), { requestId: "policy-wait" }))).toEqual(["Global rules", "Primary rules"]);
  });

  it("rejects duplicate in-flight ids without replacing the original cancellation owner", async () => {
    const { repo, proxy, cancel, resolver } = await fixture(true);
    const started = deferred<void>(), release = deferred<void>();
    const original = resolver.getMockImplementation()!;
    resolver.mockImplementationOnce(async (input) => {
      started.resolve(); await release.promise; return original(input);
    });
    const first = proxy(join(repo, "first.ts"), { requestId: "__proto__" });
    await started.promise;
    const duplicate = await proxy(join(repo, "second.ts"), { requestId: "__proto__" });
    const cancellation = await cancel("__proto__");
    release.resolve();
    const result = await first;
    expect(duplicate).toMatchObject({ error: { message: expect.stringContaining("INSTRUCTION_REQUEST_DUPLICATE") } });
    expect(cancellation).toMatchObject({ result: { cancelled: true } });
    expect(result.error).toBeDefined();
  });

  it.each(["rebind", "clear", "dispose"])("cleans up pending instruction ids on session %s", async (action) => {
    const { repo, pool, proxy, cancel, resolver } = await fixture(true);
    const started = deferred<void>(), release = deferred<void>();
    const original = resolver.getMockImplementation()!;
    resolver.mockImplementationOnce(async (input) => {
      started.resolve(); await release.promise; return original(input);
    });
    const response = proxy(join(repo, "new.ts"), { requestId: "lifecycle" }).catch((error: unknown) => ({ error }));
    await started.promise;
    if (action === "rebind") pool.setProjectInstructionRoot("A", repo);
    else if (action === "clear") pool.clearProjectInstructionRoot("A");
    else await pool.call("agent.disposeSession", { sessionId: "A" });
    expect((await response).error).toBeDefined();
    release.resolve();
    expect(await cancel("lifecycle")).toMatchObject({ result: { cancelled: false } });
    pool.setProjectInstructionRoot("A", repo);
    expect(contents(await proxy(join(repo, "retry.ts"), { requestId: "lifecycle" }))).toEqual(["Global rules", "Primary rules"]);
  });

  it("preserves assistant denial and releases its request id after policy errors", async () => {
    const { repo, pool, proxy, resolver, call } = await fixture(true);
    pool.setAssistantSessionResolver(async () => true);
    expect(await proxy(join(repo, "new.ts"), { requestId: "policy-denied" })).toMatchObject({ error: { data: { errorCode: "PERMISSION_DENIED" } } });
    pool.setAssistantSessionResolver(async () => { throw new Error("Policy lookup failed"); });
    expect(await proxy(join(repo, "new.ts"), { requestId: "policy-denied" })).toMatchObject({ error: { message: "Policy lookup failed" } });
    expect(resolver).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    pool.setAssistantSessionResolver(async () => false);
    expect(contents(await proxy(join(repo, "new.ts"), { requestId: "policy-denied" }))).toEqual(["Global rules", "Primary rules"]);
  });

  it.each(["old", "current"])("lets the worker validate turn-scoped abort %s before host cancellation", async (turnId) => {
    const { repo, pool, proxy, call, execute } = await fixture(false, "instruction-worker.mjs");
    await pool.call("agent.prompt", { sessionId: "A", turnId: "current" });
    const started = deferred<void>(), release = deferred<void>();
    call.mockImplementation(async (method, params) => {
      if (method === "permissions.evaluate") return { decision: null };
      if (method === "tools.abort") return { ok: true };
      if (params.args.path === join(repo, "new.ts")) { started.resolve(); await release.promise; }
      return execute(method, params);
    });
    const response = proxy(join(repo, "new.ts"), { requestId: "current-preflight" });
    await started.promise;
    // A valid worker abort cancels its reverse request before waiting for that
    // preflight to settle; the Host must keep servicing reverse RPC meanwhile.
    const aborted = await pool.call("agent.abort", { sessionId: "A", turnId });
    const aborts = call.mock.calls.filter(([method]) => method === "tools.abort");
    release.resolve();
    const result = await response;
    if (turnId === "old") {
      expect(aborted).toEqual({ ok: false, aborted: false });
      expect(aborts).toHaveLength(0);
      expect(contents(result)).toEqual(["Global rules", "Primary rules"]);
    } else {
      expect(aborted).toEqual({ ok: true });
      expect(aborts).toHaveLength(1);
      expect(result.error).toBeDefined();
    }
  });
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
