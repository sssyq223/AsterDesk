import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const require = createRequire(new URL("../package.json", import.meta.url));
const { scripts, build } = require("./package.json");

test("packaging overrides external Cargo targets with the worktree resource directory", () => {
  const args = scripts["build:host-release"].split(/\s+/);
  const index = args.indexOf("--target-dir");
  assert.notEqual(index, -1, "a shared Cargo target must not redirect packaged binaries");
  for (const platform of ["win", "linux", "mac"]) {
    const name = platform === "win" ? "asterdesk-host-core.exe" : "asterdesk-host-core";
    const resource = build[platform].extraResources.find((entry) => entry.to === "bin/" + name);
    assert.equal(resolve(resource.from), resolve(args[index + 1], "release", name));
  }
});

for (const platform of ["win32", "darwin", "linux"]) {
  test("afterPack requires an intact native host on " + platform, async (t) => {
    assert.ok(build.afterPack, "electron-builder must stop before creating incomplete installers");
    const afterPack = require("./" + build.afterPack);
    const root = await mkdtemp(join(tmpdir(), "host package-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const projectDir = join(root, "apps", "desktop");
    const appOutDir = join(root, "out");
    const resources = join(appOutDir, platform === "darwin" ? "AsterDesk.app/Contents/Resources" : "resources");
    const context = {
      appOutDir,
      electronPlatformName: platform,
      packager: {
        projectDir,
        getResourcesDir: (out) => {
          assert.equal(out, appOutDir);
          return resources;
        },
      },
    };
    const name = platform === "win32" ? "asterdesk-host-core.exe" : "asterdesk-host-core";
    const source = join(root, "target", "release", name);
    const packaged = join(resources, "bin", name);
    await mkdir(dirname(source), { recursive: true });
    await mkdir(dirname(packaged), { recursive: true });
    await writeFile(source, "host");
    await assert.rejects(afterPack(context), /asterdesk-host-core/);
    await writeFile(packaged, "old!");
    await assert.rejects(afterPack(context), /mismatch/i);
    await writeFile(packaged, "host");
    await afterPack(context);
    await rm(source);
    await assert.rejects(afterPack(context), /asterdesk-host-core/);
    await writeFile(source, "");
    await writeFile(packaged, "");
    await assert.rejects(afterPack(context), /empty/i);
  });
}
