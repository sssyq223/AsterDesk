import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(joinPath(here, "helpers/ts-import-hooks.mjs")));
const { reachableImportedProjectPath } = await import(
  "../electron/main/importers/types.ts"
);

test("imported sessions keep reachable projects and detach stale cwd values", async () => {
  const root = await mkdtemp(join(tmpdir(), "asterdesk-import-project-"));
  try {
    const file = join(root, "not-a-project.txt");
    await writeFile(file, "file");

    assert.equal(await reachableImportedProjectPath(`  ${root}  `), root);
    assert.equal(await reachableImportedProjectPath(file), null);
    assert.equal(await reachableImportedProjectPath(join(root, "missing")), null);
    assert.equal(await reachableImportedProjectPath("   "), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
