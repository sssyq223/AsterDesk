import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { readAppSource, readStoreModule } from "./helpers/source-contracts.mjs";

const [appSource, projectSlice, sessionSlice, importSource] = await Promise.all([
  readAppSource(),
  readStoreModule("slices/project-slice.ts"),
  readStoreModule("slices/session-slice.ts"),
  readFile(new URL("../src/features/settings/import-page.tsx", import.meta.url), "utf8"),
]);

test("session imports restore archived projects only for newly added sessions", () => {
  assert.match(projectSlice, /restoreProjects: \(paths\) =>/);
  assert.match(projectSlice, /archived: false/);
  assert.match(sessionSlice, /refreshSessions: async \(options\) =>/);
  assert.match(sessionSlice, /projectPathsForNewSessions\(previousSessions, sessions\.sessions\)/);
  assert.match(sessionSlice, /get\(\)\.restoreProjects/);
  // The import page must open the project named by the import result itself.
  // Relying on the session-list diff lost the group whenever another refresh
  // had already observed the new session.
  assert.match(importSource, /restoreProjects\(/);
  assert.match(importSource, /\.map\(\(session\) => session\.projectPath\)/);
  assert.match(appSource, /event\.reason === "plugin\.session\.import"/);
  assert.match(appSource, /revealImportedProjects: true/);
});

test("session imports reveal their project groups and open the imported transcript", () => {
  assert.match(projectSlice, /openProjectPaths = promoteProjectPath\(openProjectPaths, path\)/);
  assert.match(projectSlice, /projectWorkspaceFromPath\(path\)/);
  assert.match(projectSlice, /collapsed: false/);
  assert.doesNotMatch(importSource, /revealImportedProjects/);
  assert.match(importSource, /const landing = res\.sessions\[0\]/);
  assert.match(importSource, /await selectSession\(landing\.id\)/);
});

test("the import IPC returns stable session ids for both new and skipped rows", async () => {
  const ipcSource = await readFile(
    new URL("../electron/main/ipc/session-ipc.ts", import.meta.url),
    "utf8",
  );
  assert.match(ipcSource, /sessions\.push\(\{[\s\S]*?id: converted\.session\.id/);
  assert.match(ipcSource, /return \{ imported, skipped, failed, sessions \}/);
  assert.match(ipcSource, /reachableImportedProjectPath/);
});
