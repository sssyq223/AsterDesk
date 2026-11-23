import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The test runner owns this directory; test workers inherit it. Tests must not
// depend on being launched from an agent session that supplies a scratch path.
if (!process.env.PI_SCRATCH_DIR) {
  const directory = mkdtempSync(join(tmpdir(), "asterdesk-desktop-tests-"));
  process.env.PI_SCRATCH_DIR = directory;
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
}
