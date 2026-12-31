import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { RacpError } from "@asterdesk/agent-host";
import { latestTaskProgress, TASK_PROGRESS_TOOL_NAME, summarizeSessionFileChanges, type RacpSessionContext } from "@asterdesk/shared";
import type { HostRpc, HostSessionRecord } from "./host-ports.js";

const run = promisify(execFile);
const noBranch = { branch: null, detached: false };
const unsafePath = /[:\\\x00-\x1f\x7f]|^(?:\/|~)|(?:^|\/)\.{1,2}(?:\/|$)|\/\//;

async function readBranch(root?: string): Promise<Pick<RacpSessionContext, "branch" | "detached">> {
  if (!root || !isAbsolute(root)) return noBranch;
  // Inherited Git variables can point at a different checkout than the session.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  try {
    const { stdout } = await run("git", ["symbolic-ref", "--quiet", "HEAD"], {
      cwd: root, windowsHide: true, timeout: 2500, maxBuffer: 4096, env,
    });
    const ref = stdout.trim();
    if (!ref.startsWith("refs/heads/")) return noBranch;
    const branch = ref.slice("refs/heads/".length);
    return branch && !unsafePath.test(branch) ? { branch: branch.slice(0, 160), detached: false } : noBranch;
  } catch (error) {
    // symbolic-ref -q exits 1 only for a non-symbolic ref (detached HEAD).
    return (error as { code?: number }).code === 1 ? { branch: null, detached: true } : noBranch;
  }
}

function fileList(record: HostSessionRecord, partial: boolean): RacpSessionContext["files"] {
  if (!record.messages) return null;
  const { files } = summarizeSessionFileChanges(record.messages, record.projectPath);
  const items: NonNullable<RacpSessionContext["files"]>["items"] = [];
  let total = 0;
  for (const file of files.reverse()) {
    const path = file.path.replaceAll("\\", "/");
    if (file.root !== "workspace" || path.length > 320 || unsafePath.test(path)) continue;
    total++;
    if (items.length < 50) items.push({
      path, status: "modified",
      ...(file.hasTextChanges && !file.countsIncomplete && !file.binary && !file.truncated
        ? { additions: file.additions, deletions: file.deletions } : {}),
    });
  }
  return { items, total, ...(partial ? { partial: true } : {}) };
}

function checklist(record: HostSessionRecord, partial: boolean): RacpSessionContext["todos"] {
  if (!record.messages) return null;
  // A clipped receipt can hide a newer checklist. Never fall back across that gap.
  let snapshot: ReturnType<typeof latestTaskProgress> = null;
  for (const message of record.messages.slice().reverse()) {
    if (message.role !== "tool" || message.toolName !== TASK_PROGRESS_TOOL_NAME || message.parentToolCallId) continue;
    snapshot = latestTaskProgress([message]);
    if (snapshot) break;
    if (message.displayTruncated && message.toolStatus === "success" && !message.isError) return null;
  }
  if (!snapshot) return partial ? null : { done: 0, total: 0, items: [] };
  const items = snapshot.steps.map(({ label, status }) => ({
    // Hide the entire label for path-like text, including quoted paths with spaces.
    text: /[\\/]|(?:^|[^a-z])[a-z]:|%2f|%5c/i.test(label) ? "[…]" : label,
    status: snapshot.status === "cancelled" && status !== "completed" ? "cancelled" as const : status,
  }));
  return {
    done: items.filter((item) => item.status === "completed").length,
    total: items.filter((item) => item.status !== "cancelled").length,
    items,
  };
}

/** A single bounded read; never substitute repository status for session evidence. */
export async function readSessionContext(host: HostRpc, sessionId: string): Promise<RacpSessionContext> {
  const { session } = await host.call<{ session?: HostSessionRecord }>("session.get", {
    id: sessionId, strictHistory: true, messageLimit: 200, historyByteBudget: 524_288,
    contentLimit: 512, toolContentLimit: 8_000,
  }).catch((error: { errorCode?: string; data?: { errorCode?: string } }) => {
    const code = error?.data?.errorCode ?? error?.errorCode;
    if (code === "NOT_FOUND" || code === "SESSION_NOT_FOUND") throw new RacpError("NOT_FOUND", "Unknown session");
    throw new RacpError("CAPABILITY_UNAVAILABLE", "Session context is unavailable");
  });
  if (!session || session.id !== sessionId) throw new RacpError("NOT_FOUND", "Unknown session");
  const partial = !!session.hasMoreBefore || !!session.hasMoreAfter || (session.messageStart ?? 0) > 0 ||
    (session.messageCount ?? 0) > (session.messages?.length ?? 0);
  return {
    sessionId, ...await readBranch(session.projectPath),
    files: fileList(session, partial), todos: session.hasMoreAfter ? null : checklist(session, partial),
  };
}
