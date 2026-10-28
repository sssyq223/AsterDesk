import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const sidebar = await read("../src/components/Sidebar.tsx");
const composer = await read("../src/components/Composer.tsx");
const toolbar = await read("../src/features/chat/composer/ComposerToolbar.tsx");
const shell = await read("../src/features/app/AppShell.tsx");
const panel = await read("../src/components/workpanel/WorkPanel.tsx");
const gitPanel = await read("../src/components/workpanel/GitWorkspacePanel.tsx");

test("the branch chip opens the Git panel instead of the sidebar footer card", () => {
  assert.match(composer, /projectBranch=\{!assistant \? projectBranch : undefined\}/);
  // The chip itself is the entry point, so it must be a real button.
  assert.match(toolbar, /className="composer-branch-chip"/);
  assert.match(toolbar, /onClick=\{openGitWorkspace\}/);
  assert.match(composer, /openGitWorkspace=\{\(\) => openGitWorkspace\(toolWorkPanelTab\("git"\)\)\}/);
  // The footer card it replaced is gone, along with the fetch that fed it.
  assert.doesNotMatch(sidebar, /className="sidebar-git-status"/);
  assert.doesNotMatch(sidebar, /sidebar-git-status-slot/);
  assert.doesNotMatch(sidebar, /api\.projectGitDetails/);
});

test("temporary chats hide branch chips while project chats show them", () => {
  // Temporary chats have no project path, so the resolver returns no branch and
  // the toolbar renders no chip; a project chat always resolves one.
  assert.match(composer, /projectBranch=\{!assistant \? projectBranch : undefined\}/);
  assert.match(composer, /resolveProjectBranch\(\{[\s\S]*?projectPath: activeSessionSummary\?\.projectPath/);
  assert.match(toolbar, /className="composer-branch-chip"/);
});

test("Git work panel includes repository, worktrees, history, and workspace changes", () => {
  assert.match(panel, /activeTab\?\.kind === "git"/);
  assert.match(panel, /<GitWorkspacePanel \/>/);
  assert.match(gitPanel, /project\.gitWorktrees/);
  assert.match(gitPanel, /project\.gitCommits/);
  assert.match(gitPanel, /project\.gitWorkspace/);
  assert.match(gitPanel, /currentWorktree/);
  assert.match(gitPanel, /project\.gitCurrentWorktree/);
  assert.match(gitPanel, /projects-git-worktree-row/);
  assert.match(gitPanel, /projects-git-worktree-main/);
});

test("Git work panel follows repository, worktrees, workspace, then history order", () => {
  assert.ok(gitPanel.indexOf('id="git-workspace-repository"') < gitPanel.indexOf('id="git-workspace-worktrees"'));
  assert.ok(gitPanel.indexOf('id="git-workspace-worktrees"') < gitPanel.indexOf('id="git-workspace-changes"'));
  assert.ok(gitPanel.indexOf('id="git-workspace-changes"') < gitPanel.indexOf('id="git-workspace-commits"'));
  assert.doesNotMatch(gitPanel, /git-workspace-panel-header/);
  assert.doesNotMatch(gitPanel, /git-workspace-panel-branch/);
});
