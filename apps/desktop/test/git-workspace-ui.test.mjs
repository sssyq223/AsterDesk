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

test("project chat exposes a branch status entry outside Settings", () => {
  assert.match(sidebar, /activeSession\?\.projectPath\?\.trim\(\)/);
  assert.match(sidebar, /className="sidebar-git-status"/);
  assert.match(sidebar, /onOpenGitWorkspace/);
  assert.match(shell, /onOpenGitWorkspace=\{openGitWorkspace\}/);
  assert.match(shell, /toolWorkPanelTab\("git"\)/);
});

test("temporary chats hide branch chips while project chats show them", () => {
  assert.match(composer, /activeSessionSummary\?\.projectPath\?\.trim\(\) \? workspaceBranch : undefined/);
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
