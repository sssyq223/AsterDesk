import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SidecarHostLink } from "./agent-sidecar.js";
import { resolveInstructionTarget } from "./instruction-target.js";

const harness = vi.hoisted(() => ({ afterStat: undefined as undefined | ((path: unknown) => Promise<void>) }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, stat: async (...args: Parameters<typeof fs.stat>) => {
    try { return await fs.stat(...args); }
    finally { await harness.afterStat?.(args[0]); }
  } };
});
const cleanups: string[] = [];
afterEach(async () => {
  harness.afterStat = undefined;
  for (const path of cleanups.splice(0)) await rm(path, { recursive: true, force: true });
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "instruction-target-race-"));
  cleanups.push(base);
  const first = join(base, "first"), second = join(base, "second"), link = join(base, "linked");
  for (const root of [first, second]) {
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, "AGENTS.md"), "Original rules");
  }
  await symlink(first, link, process.platform === "win32" ? "junction" : "dir");
  const swap = async () => {
    await rm(link, { recursive: true, force: true });
    await symlink(second, link, process.platform === "win32" ? "junction" : "dir");
  };
  const call = vi.fn(async (method: string, params: { args?: { path?: string } }) => {
    if (method === "permissions.evaluate") return { decision: "allow-once" };
    const path = params.args?.path;
    if (!path) throw new Error("Missing read path");
    const text = await readFile(path, "utf8");
    const rows = text.split("\n");
    return { ok: true, content: { content: `[${path}#AAAA]\n${rows.map((row, i) => `${i + 1}:${row}`).join("\n")}`,
      lineCount: rows.length, totalLines: rows.length, truncated: false } };
  });
  const host = { call, onNotification: () => () => {}, onExit: () => () => {} } as SidecarHostLink;
  return { base, first: await realpath(first), second: await realpath(second), link, swap, call, host };
}

describe("instruction target canonical identity", () => {
  it("rejects an ancestor link swap while the old host rule Read is pending", async () => {
    const { first, link, swap, call, host } = await fixture();
    const started = deferred<void>(), release = deferred<void>();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (method, params) => {
      const result = await original(method, params);
      if (method === "tools.execute" && params.args?.path === join(first, "AGENTS.md")) {
        started.resolve();
        await release.promise;
      }
      return result;
    });
    const pending = resolveInstructionTarget(host, "A", undefined, join(link, "new.ts"));
    await started.promise;
    await swap();
    release.resolve();
    await expect(pending).rejects.toThrow("INSTRUCTION_TARGET_CHANGED");
  });

  it.each([false, true])("rejects a local canonical swap before return (root link: %s)", async (rootLink) => {
    const { base, first, link, swap } = await fixture();
    const input = join(link, "new.ts");
    harness.afterStat = async (path) => {
      if (path !== join(first, "new.ts")) return;
      harness.afterStat = undefined;
      await swap();
    };
    await expect(resolveInstructionTarget(null, "A", rootLink ? link : base, input))
      .rejects.toThrow("INSTRUCTION_TARGET_CHANGED");
  });

  it("checks cancellation after local filesystem awaits", async () => {
    const { first } = await fixture();
    const controller = new AbortController();
    harness.afterStat = async () => { harness.afterStat = undefined; controller.abort(); };
    await expect(resolveInstructionTarget(null, "A", first, join(first, "new.ts"), undefined, controller.signal))
      .rejects.toThrow("cancelled");
  });

  it("rejects a projectless non-repository target swapped during ancestor discovery", async () => {
    const { base, first, second, link, swap, call, host } = await fixture();
    await rm(join(first, ".git"), { recursive: true });
    await rm(join(second, ".git"), { recursive: true });
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (method, params) => {
      if (method === "permissions.evaluate" && params.args?.path === base) await swap();
      return original(method, params);
    });
    await expect(resolveInstructionTarget(host, "A", undefined, join(link, "new.ts")))
      .rejects.toThrow("INSTRUCTION_TARGET_CHANGED");
  });

  it("continues to resolve a stable dangling ancestor link and contained new leaf", async () => {
    const { base, first, link } = await fixture();
    await rm(link, { recursive: true });
    await symlink(join(first, "missing"), link, process.platform === "win32" ? "junction" : "dir");
    await expect(resolveInstructionTarget(null, "A", base, join(link, "new.ts")))
      .resolves.toMatchObject({ path: join(first, "missing", "new.ts") });
  });
});
