import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function repositoryRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), "../..");
}

export function desktopPaths(root = repositoryRoot()) {
  const appDir = join(root, "apps", "desktop");
  const electronBinary =
    process.platform === "win32"
      ? join(appDir, "node_modules", "electron", "dist", "electron.exe")
      : join(appDir, "node_modules", ".bin", "electron");
  return { appDir, electronBinary };
}

export function resolveElectronBinary(root = repositoryRoot()) {
  const { appDir } = desktopPaths(root);
  // Resolve through the package entry point. The published layout keeps the
  // binary in `dist/`, but a fresh worktree can install it elsewhere, and a
  // hand-rolled `path.txt` read pointed at a binary that was never there.
  const electronBinary = createRequire(join(appDir, "package.json"))("electron");
  if (!existsSync(electronBinary)) {
    throw new Error("Electron binary missing: " + electronBinary);
  }
  return { appDir, electronBinary };
}

export function assertDesktopBuild(root = repositoryRoot()) {
  const { appDir } = desktopPaths(root);
  const mainPath = join(appDir, "out", "main", "index.js");
  const rendererPath = join(appDir, "out", "renderer", "index.html");
  if (!existsSync(mainPath)) {
    throw new Error("desktop app main is not built: " + mainPath);
  }
  if (!existsSync(rendererPath)) {
    throw new Error("desktop app renderer is not built: " + rendererPath);
  }
  return { appDir, mainPath, rendererPath };
}

export function createTempDataDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}
