import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { summarizeSessionFileChanges, type UiMessage } from "@asterdesk/shared";
import type { HostRpc, HostSessionRecord } from "./host-ports.js";
import { readSessionContext } from "./session-context.js";

let sequence = 0;
function tool(toolName: string, details: unknown, overrides = {}): UiMessage {
  return { id: `tool-${++sequence}`, role: "tool", toolName, toolStatus: "success", toolResult: { details }, ...overrides } as UiMessage;
}
function progress(status: string, label = "Verify"): UiMessage {
  return tool("UpdateProgress", {
    kind: "task_progress", version: 1, taskId: "task", title: "Test", updatedAt: "2026-10-12T00:00:00Z",
    status, reason: "private", steps: [
      { id: "a", label: "Build", status: "completed" },
      { id: "b", label, status: status === "blocked" ? "blocked" : "pending" },
    ],
  });
}
function read(session: Partial<HostSessionRecord>) {
  const call = vi.fn(async () => ({ session: { id: "s1", ...session } }));
  return { call, result: readSessionContext({ call } as HostRpc, "s1") };
}

it("shares desktop mutation counts, excluding failed, reverted, external and unsafe paths", async () => {
  const stats = { version: 1, complete: true, additions: 4, deletions: 1 };
  const change = { root: "workspace", path: "src/main.ts", changeStats: stats };
  const edit = tool("Edit", change);
  const messages = [
    tool("Write", change), edit, { ...edit },
    tool("Write", { ...change, path: "failed" }, { toolStatus: "error" }),
    tool("Write", { ...change, path: "old", review: {
      version: 1, path: "old", state: "rolledBack", status: "modified", operation: "write",
      messageId: "m", snapshotId: "s", additions: 4, deletions: 1,
    } }),
    tool("Edit", { fileChanges: [
      { ...change, path: "private", root: "external" },
      ...["C:\\private", "../private", "\\\\network\\private", "/tmp/private"].map((path) => ({ ...change, path })),
      { ...change, path: "icon.png", changeStats: { ...stats, binary: true } },
    ] }),
    progress("blocked"),
  ];
  const desktop = summarizeSessionFileChanges(messages).files.find((f) => f.path === change.path)!;
  const { result, call } = read({ messages, messageStart: 4 });
  const context = await result;
  expect(call).toHaveBeenCalledExactlyOnceWith("session.get", {
    id: "s1", strictHistory: true, messageLimit: 200, historyByteBudget: 524_288,
    contentLimit: 512, toolContentLimit: 8_000,
  });
  expect(desktop.additions).toBe(8);
  expect(context.files).toEqual({ total: 2, partial: true, items: [
    { path: "icon.png", status: "modified" },
    { path: change.path, status: "modified", additions: desktop.additions, deletions: desktop.deletions },
  ] });
  expect(context.todos).toEqual({ done: 1, total: 2, items: [
    { text: "Build", status: "completed" }, { text: "Verify", status: "blocked" },
  ] });
  expect(JSON.stringify(context)).not.toContain("private");
});

it("counts only non-cancelled steps and removes native paths embedded in labels", async () => {
  for (const label of ["Check C:\\private folder\\a.txt", "inspect /home/private", "copy \\\\server\\private"]) {
    const { todos } = await read({ messages: [progress("cancelled", label)] }).result;
    expect(todos).toMatchObject({ done: 1, total: 1 });
    expect(todos?.items[1]?.status).toBe("cancelled");
    expect(JSON.stringify(todos)).not.toContain("private");
  }
});

it("distinguishes an empty session, unavailable history and a bounded list", async () => {
  expect(await read({}).result).toMatchObject({ files: null, todos: null });
  expect(await read({ messages: [] }).result).toMatchObject({ files: { total: 0 }, todos: { total: 0 } });
  const messages = Array.from({ length: 70 }, (_, i) => tool("Write", { root: "workspace", path: i + ".ts" }));
  const { files, todos } = await read({ messages, hasMoreBefore: true }).result;
  expect(files).toMatchObject({ total: 70, partial: true });
  expect(files?.items).toHaveLength(50);
  expect(todos).toBeNull();
});

it("does not report missing history or a stale checklist as complete", async () => {
  expect(await read({ messages: [], messageCount: 12 }).result).toMatchObject({ files: { partial: true }, todos: null });
  const latest = progress("blocked", "Review: tests");
  expect((await read({ messages: [latest] }).result).todos?.items[1]?.text).toBe("Review: tests");
  const clipped = tool("UpdateProgress", {}, { displayTruncated: true });
  expect((await read({ messages: [latest, clipped] }).result).todos).toBeNull();
  expect((await read({ messages: [clipped, latest] }).result).todos?.total).toBe(2);
  expect(await read({ messages: [latest], hasMoreAfter: true }).result)
    .toMatchObject({ files: { partial: true }, todos: null });
});

it("binds Git to the session project, including detached and non-repository states", { timeout: 30_000 }, async () => {
  const projectPath = mkdtempSync(join(tmpdir(), "context-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: projectPath, stdio: "pipe" });
  try {
    expect(await read({ projectPath }).result).toMatchObject({ branch: null, detached: false });
    git("init", "-b", "feat/session");
    expect(await read({ projectPath }).result).toMatchObject({ branch: "feat/session", detached: false });
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "--allow-empty", "-m", "fixture");
    git("checkout", "--detach");
    expect(await read({ projectPath }).result).toMatchObject({ branch: null, detached: true });
  } finally { rmSync(projectPath, { recursive: true, force: true }); }
});

it("rejects mismatched or deleted sessions and sanitizes Host errors", async () => {
  await expect(read({ id: "s2" }).result).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const errorCode of ["NOT_FOUND", "INTERNAL"]) {
    const host = { async call(): Promise<never> { throw Object.assign(new Error("/private"), { errorCode }); } };
    await expect(readSessionContext(host, "s1")).rejects.toMatchObject({
      code: errorCode === "NOT_FOUND" ? "NOT_FOUND" : "CAPABILITY_UNAVAILABLE",
      message: expect.not.stringContaining("private"),
    });
  }
});
