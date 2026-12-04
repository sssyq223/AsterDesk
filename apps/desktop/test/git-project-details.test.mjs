import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseGitLog,
  parseGitNumstat,
  parseGitRecentBranches,
  parseGitStatus,
  parseGitWorktrees,
  readGitProjectPulse,
} from "../electron/main/git-project.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [protocolSource, apiSource, workspaceIpcSource, detailSource] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/lib/api.ts"),
  read("../electron/main/ipc/workspace-ipc.ts"),
  read("../src/features/projects/ProjectDetailPanel.tsx"),
]);
const gitProjectSource = await read("../electron/main/git-project.ts");

test("parses Git status into bounded workspace file records", () => {
  assert.deepEqual(
    parseGitStatus(" M src/app.ts\0?? notes.md\0R  new.ts\0old.ts\0"),
    [
      { path: "src/app.ts", status: "modified", additions: 0, deletions: 0 },
      { path: "notes.md", status: "untracked", additions: 0, deletions: 0 },
      {
        path: "new.ts",
        oldPath: "old.ts",
        status: "renamed",
        additions: 0,
        deletions: 0,
      },
    ],
  );
});

test("parses commit history and numstat without exposing raw Git formatting", () => {
  assert.deepEqual(
    parseGitLog("abc\u001fabc\u001fAda\u001f2026-10-18 12:00:00 +0800\u001fFix parser\u001e"),
    [{ sha: "abc", shortSha: "abc", author: "Ada", authoredAt: "2026-10-18 12:00:00 +0800", subject: "Fix parser" }],
  );
  assert.deepEqual(
    parseGitLog("merge\u001fmerge\u001fAda\u001f2026-10-18 12:00:00 +0800\u001fmain feature\u001fMerge feature\u001e"),
    [{ sha: "merge", shortSha: "merge", author: "Ada", authoredAt: "2026-10-18 12:00:00 +0800", parents: ["main", "feature"], subject: "Merge feature" }],
  );
  assert.deepEqual(parseGitNumstat("3\t1\tsrc/app.ts\n-\t-\timage.png\n"), new Map([
    ["src/app.ts", { additions: 3, deletions: 1 }],
    ["image.png", { additions: 0, deletions: 0 }],
  ]));
});

test("parses linked Git worktrees and strips refs/heads from branch labels", () => {
  assert.deepEqual(
    parseGitWorktrees(
      "worktree D:/repo\nHEAD abc\nbranch refs/heads/main\n\nworktree D:/repo-feature\nHEAD def\ndetached\n",
    ),
    [
      { path: "D:/repo", head: "abc", branch: "main" },
      { path: "D:/repo-feature", head: "def", detached: true },
    ],
  );
});

test("read-only Git IPC remains available without a project-details UI", () => {
  assert.match(protocolSource, /projectGitDetails:\s*"asterdesk\/project\/gitDetails"/);
  assert.match(apiSource, /projectGitDetails: \(path: string\)/);
  assert.match(workspaceIpcSource, /handle\(IPC\.invoke\.projectGitDetails/);
  assert.match(workspaceIpcSource, /managedProjectPath\(input\.path\)/);
  for (const marker of ["gitRepository", "gitWorktrees", "gitCommits", "gitWorkspace"]) {
    assert.doesNotMatch(detailSource, new RegExp(`t\\("project\\.${marker}"`));
  }
  assert.match(gitProjectSource, /--date=iso-strict/);
  assert.match(gitProjectSource, /%P%x1f%s/);
});

test("parses recent Git branches and reads a live read-only repository pulse", async () => {
  assert.deepEqual(
    parseGitRecentBranches("main\u001fabc1234\u001f2026-12-04T20:00:00+08:00\u001ffeat: ship memory\u001e"),
    [{ name: "main", shortSha: "abc1234", committedAt: "2026-12-04T20:00:00+08:00", subject: "feat: ship memory" }],
  );
  const dir = await mkdtemp(join(tmpdir(), "asterdesk-git-pulse-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(join(dir, "README.md"), "hello\n");
    git("add", "README.md");
    git("commit", "-m", "chore: initial commit");
    git("checkout", "-b", "feat/sample-pulse");
    await writeFile(join(dir, "notes.txt"), "draft\n");
    const pulse = await readGitProjectPulse(dir);
    assert.equal(pulse.branch, "feat/sample-pulse");
    assert.ok(pulse.head);
    assert.equal(pulse.clean, false);
    assert.equal(pulse.changedFileCount, 1);
    assert.equal(pulse.recentCommits[0].subject, "chore: initial commit");
    assert.ok(pulse.recentBranches.some((b) => b.name === "feat/sample-pulse"));
    assert.ok(pulse.worktrees.length >= 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
