import { spawn } from "node:child_process";
import { basename } from "node:path";
import type {
  GitProjectCommit,
  GitProjectDetails,
  GitProjectWorktree,
  GitProjectWorkspace,
  GitProjectWorkspaceFile,
} from "@asterdesk/shared";

const MAX_FILES = 100;
const MAX_COMMITS = 12;
const MAX_BRANCHES = 12;
const COMMAND_TIMEOUT_MS = 4000;

export type GitRecentBranch = {
  name: string;
  shortSha: string;
  committedAt: string;
  subject: string;
};

export type GitProjectPulse = {
  root: string;
  branch?: string;
  head?: string;
  clean: boolean;
  changedFileCount: number;
  recentCommits: Array<{ shortSha: string; authoredAt: string; subject: string }>;
  recentBranches: GitRecentBranch[];
  worktrees: GitProjectWorktree[];
};

type RunResult = { code: number; stdout: string; stderr: string };

function runGit(cwd: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd, env: process.env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: 124, stdout, stderr: "git command timed out" });
    }, COMMAND_TIMEOUT_MS);
    child.stdout.on("data", (data) => {
      stdout += String(data);
      if (stdout.length > 512 * 1024) child.kill();
    });
    child.stderr.on("data", (data) => {
      stderr += String(data);
      if (stderr.length > 64 * 1024) child.kill();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ code: code ?? 1, stdout, stderr });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      finish({ code: 1, stdout, stderr: String(error) });
    });
  });
}

function safeRemote(value: string): string | undefined {
  const remote = value.trim();
  if (!remote) return undefined;
  if (!remote.includes("://")) return remote;
  try {
    const url = new URL(remote);
    url.username = "";
    url.password = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return remote;
  }
}

function statusFor(code: string): GitProjectWorkspaceFile["status"] {
  if (code === "??") return "untracked";
  if (code.includes("R") || code.includes("C")) return "renamed";
  if (code.includes("A")) return "added";
  if (code.includes("D")) return "deleted";
  return "modified";
}

export function parseGitStatus(raw: string): GitProjectWorkspaceFile[] {
  const records = raw.split("\0").filter(Boolean);
  const files: GitProjectWorkspaceFile[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (code === "!!") continue;
    const file: GitProjectWorkspaceFile = {
      path,
      status: statusFor(code),
      additions: 0,
      deletions: 0,
    };
    if (file.status === "renamed" && records[index + 1]) {
      file.oldPath = records[index + 1];
      index += 1;
    }
    files.push(file);
  }
  return files;
}

export function parseGitNumstat(raw: string): Map<string, { additions: number; deletions: number }> {
  const result = new Map<string, { additions: number; deletions: number }>();
  for (const line of raw.split("\n")) {
    const match = line.match(/^(\d+|-)\s+(\d+|-)\s+(.+)$/);
    if (!match) continue;
    result.set(match[3], {
      additions: match[1] === "-" ? 0 : Number(match[1]),
      deletions: match[2] === "-" ? 0 : Number(match[2]),
    });
  }
  return result;
}

export function parseGitLog(raw: string): GitProjectCommit[] {
  return raw
    .split("\x1e")
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const fields = record.split("\x1f");
      const [sha, shortSha, author, authoredAt] = fields;
      const hasParentsField = fields.length >= 6;
      const parentsField = hasParentsField ? fields[4] : "";
      const subject = (hasParentsField ? fields.slice(5) : fields.slice(4)).join("\x1f");
      return {
        sha,
        shortSha,
        author,
        authoredAt,
        subject,
        ...(hasParentsField
          ? { parents: parentsField.trim() ? parentsField.trim().split(/\s+/) : [] }
          : {}),
      };
    })
    .filter((commit) => Boolean(commit.sha && commit.shortSha && commit.subject));
}

export function parseGitWorktrees(raw: string): GitProjectWorktree[] {
  const records = raw.split(/^\n(?=worktree )/m).map((record) => record.trim()).filter(Boolean);
  return records
    .map((record) => {
      const fields = new Map<string, string>();
      for (const line of record.split("\n")) {
        const separator = line.indexOf(" ");
        if (separator > 0) fields.set(line.slice(0, separator), line.slice(separator + 1));
        else if (line) fields.set(line, "");
      }
      const path = fields.get("worktree");
      const head = fields.get("HEAD");
      if (!path || !head) return null;
      const worktree: GitProjectWorktree = {
        path,
        head,
        ...(fields.get("branch")
          ? { branch: fields.get("branch")!.replace(/^refs\/heads\//, "") }
          : {}),
        ...(fields.has("detached") ? { detached: true } : {}),
        ...(fields.has("bare") ? { bare: true } : {}),
        ...(fields.has("locked") ? { locked: true } : {}),
        ...(fields.has("prunable") ? { prunable: true } : {}),
      };
      return worktree;
    })
    .filter((worktree): worktree is GitProjectWorktree => worktree !== null);
}

function comparablePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

async function readWorkspace(root: string): Promise<GitProjectWorkspace> {
  const status = await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (status.code !== 0) return { clean: true, files: [], additions: 0, deletions: 0 };
  const files = parseGitStatus(status.stdout);
  const limited = files.slice(0, MAX_FILES);
  const numstat = await runGit(root, ["diff", "HEAD", "--numstat", "--no-renames"]);
  const counts = parseGitNumstat(numstat.stdout);
  for (const file of limited) {
    const count = counts.get(file.path);
    if (count) {
      file.additions = count.additions;
      file.deletions = count.deletions;
    }
  }
  return {
    clean: files.length === 0,
    files: limited,
    additions: limited.reduce((sum, file) => sum + file.additions, 0),
    deletions: limited.reduce((sum, file) => sum + file.deletions, 0),
    truncated: files.length > MAX_FILES || undefined,
  };
}

/** Shared, metadata-only lookup for the Git UI and assistant workspace discovery. */
export async function readGitProjectWorktrees(root: string): Promise<GitProjectWorktree[]> {
  const result = await runGit(root, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"]);
  if (result.code !== 0) throw new Error("Git worktree discovery failed");
  return parseGitWorktrees(result.stdout);
}

export function parseGitRecentBranches(raw: string): GitRecentBranch[] {
  return raw
    .split("\x1e")
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const fields = record.split("\x1f");
      const [name, shortSha, committedAt, ...rest] = fields;
      return {
        name: (name ?? "").trim(),
        shortSha: (shortSha ?? "").trim(),
        committedAt: (committedAt ?? "").trim(),
        subject: rest.join("\x1f").trim(),
      };
    })
    .filter((branch) => Boolean(branch.name && branch.shortSha));
}

/**
 * Bounded, strictly read-only repository pulse for assistant status checks:
 * branch, short HEAD, working-tree cleanliness (no diffs), recent commits,
 * recently active local branches, and worktrees.
 */
export async function readGitProjectPulse(root: string): Promise<GitProjectPulse> {
  const [branch, head, status, log, branches, worktrees] = await Promise.all([
    runGit(root, ["symbolic-ref", "--short", "-q", "HEAD"]),
    runGit(root, ["rev-parse", "--short", "HEAD"]),
    runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    runGit(root, [
      "log",
      `-${MAX_COMMITS}`,
      "--date=iso-strict",
      "--format=%H%x1f%h%x1f%an%x1f%ad%x1f%P%x1f%s%x1e",
    ]),
    runGit(root, [
      "for-each-ref",
      "--sort=-committerdate",
      `--count=${MAX_BRANCHES}`,
      "--format=%(refname:short)%1f%(objectname:short)%1f%(committerdate:iso-strict)%1f%(subject)%1e",
      "refs/heads",
    ]),
    readGitProjectWorktrees(root),
  ]);
  const changedFiles = status.code === 0 ? parseGitStatus(status.stdout) : [];
  const commits = log.code === 0 ? parseGitLog(log.stdout) : [];
  return {
    root,
    ...(branch.code === 0 && branch.stdout.trim() ? { branch: branch.stdout.trim() } : {}),
    ...(head.code === 0 && head.stdout.trim() ? { head: head.stdout.trim() } : {}),
    clean: changedFiles.length === 0,
    changedFileCount: changedFiles.length,
    recentCommits: commits.map((commit) => ({
      shortSha: commit.shortSha,
      authoredAt: commit.authoredAt,
      subject: commit.subject,
    })),
    recentBranches: branches.code === 0 ? parseGitRecentBranches(branches.stdout) : [],
    worktrees,
  };
}

export async function readGitProjectDetails(root: string): Promise<GitProjectDetails> {
  const probe = await runGit(root, ["rev-parse", "--show-toplevel"]);
  const workspace = await readWorkspace(root);
  if (probe.code !== 0) {
    return { root, repository: null, worktrees: [], commits: [], workspace };
  }
  const repoRoot = probe.stdout.trim() || root;
  const [remote, branch, head, log, worktrees] = await Promise.all([
    runGit(repoRoot, ["remote", "get-url", "origin"]),
    runGit(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"]),
    runGit(repoRoot, ["rev-parse", "HEAD"]),
    runGit(repoRoot, ["log", `-${MAX_COMMITS}`, "--date=iso-strict", "--format=%H%x1f%h%x1f%an%x1f%ad%x1f%P%x1f%s%x1e"]),
    readGitProjectWorktrees(repoRoot).catch(() => []),
  ]);
  const parsedWorktrees = worktrees;
  const currentWorktree = parsedWorktrees.find(
    (worktree) => comparablePath(worktree.path) === comparablePath(repoRoot),
  );
  return {
    root: repoRoot,
    ...(currentWorktree ? { currentWorktree } : {}),
    repository: {
      name: basename(repoRoot),
      remote: remote.code === 0 ? safeRemote(remote.stdout) : undefined,
      branch: branch.code === 0 ? branch.stdout.trim() : undefined,
      head: head.code === 0 ? head.stdout.trim() : undefined,
    },
    worktrees: parsedWorktrees,
    commits: log.code === 0 ? parseGitLog(log.stdout) : [],
    workspace,
  };
}
