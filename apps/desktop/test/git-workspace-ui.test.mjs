import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const read = path => readFile(new URL(path, import.meta.url), "utf8");
test("retired Git workspace has no desktop entry point or project polling", async () => {
  const paths = ["../src/components/Composer.tsx", "../src/features/chat/composer/ComposerToolbar.tsx",
    "../src/components/Sidebar.tsx", "../src/features/app/AppShell.tsx",
    "../src/components/workpanel/WorkPanel.tsx", "../src/pages/ProjectsPage.tsx",
    "../src/features/projects/ProjectDetailPanel.tsx"];
  for (const path of paths) {
    const source = await read(path);
    assert.doesNotMatch(source, /GitWorkspacePanel|openGitWorkspace|composer-branch-chip|projectGitDetails|project\.gitTitle/, path);
  }
  const panel = await read("../src/components/workpanel/WorkPanel.tsx");
  assert.match(panel, /toolWorkPanelTab\("review"\)/);
  assert.match(panel, /pluginViews\.map/);
});
