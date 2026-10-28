import assert from "node:assert/strict";
import test from "node:test";

import { resolveProjectBranch } from "../src/lib/project-branch.ts";

const WORKTREE = "D:/AsterDesk-worktrees/git-repo-ui";

test("an aligned workspace is authoritative for the session's project", () => {
  assert.equal(
    resolveProjectBranch({
      projectPath: WORKTREE,
      workspace: { path: WORKTREE, branch: "feat/git-repo-ui" },
      openProjects: [{ path: WORKTREE, branch: "stale-from-cache" }],
      recentProjects: [{ path: WORKTREE, branch: "stale-from-storage" }],
    }),
    "feat/git-repo-ui",
  );
});

test("a workspace that reports no branch is final, not a cache miss", () => {
  // A plain folder must not inherit the branch it had when it was a repository.
  assert.equal(
    resolveProjectBranch({
      projectPath: WORKTREE,
      workspace: { path: WORKTREE, branch: undefined },
      openProjects: [{ path: WORKTREE, branch: "feat/git-repo-ui" }],
      recentProjects: [{ path: WORKTREE, branch: "feat/git-repo-ui" }],
    }),
    undefined,
  );
});

test("a workspace still aligned to the previous project cannot answer for the new one", () => {
  const branch = resolveProjectBranch({
    projectPath: WORKTREE,
    workspace: { path: "D:/AsterDesk", branch: "main" },
    openProjects: [{ path: WORKTREE, branch: "feat/git-repo-ui" }],
  });
  assert.equal(branch, "feat/git-repo-ui");
});

test("the branch paints from cache before the host's git read returns", () => {
  // This is the layout-shift case: the chip must be present on the first frame
  // of a session switch, when `workspace` still points elsewhere.
  assert.equal(
    resolveProjectBranch({
      projectPath: WORKTREE,
      workspace: { path: "D:/AsterDesk", branch: "main" },
      openProjects: [],
      recentProjects: [{ path: WORKTREE, branch: "feat/git-repo-ui" }],
    }),
    "feat/git-repo-ui",
  );
});

test("an unknown project yields no chip rather than a wrong one", () => {
  assert.equal(
    resolveProjectBranch({
      projectPath: "D:/some/other/checkout",
      workspace: { path: "D:/AsterDesk", branch: "main" },
      openProjects: [{ path: WORKTREE, branch: "feat/git-repo-ui" }],
      recentProjects: [],
    }),
    undefined,
  );
});

test("paths compare through separators, casing form, and trailing slashes", () => {
  assert.equal(
    resolveProjectBranch({
      projectPath: "D:\\AsterDesk-worktrees\\git-repo-ui\\",
      workspace: { path: WORKTREE, branch: "feat/git-repo-ui" },
    }),
    "feat/git-repo-ui",
  );
});

test("temporary chats and blank paths never show a chip", () => {
  assert.equal(resolveProjectBranch({ projectPath: undefined }), undefined);
  assert.equal(resolveProjectBranch({ projectPath: "   " }), undefined);
});
