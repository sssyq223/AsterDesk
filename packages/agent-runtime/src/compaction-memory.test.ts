import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("keeps repeated image request/compaction snapshots within a bounded child heap", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const directory = await mkdtemp(join(root, ".memory-probe-"));
  try {
    const outfile = join(directory, "snapshot.mjs");
    await build({ stdin: { contents: 'export * from "./compaction-cache.js"; export * from "./clone-snapshot.js";',
      resolveDir: fileURLToPath(new URL("./", import.meta.url)), loader: "ts" },
      outfile, bundle: true, packages: "external", platform: "node", format: "esm", logLevel: "silent" });
    const result = spawnSync(process.execPath, ["--expose-gc", "--max-old-space-size=256",
      fileURLToPath(new URL("./fixtures/compaction-memory.mjs", import.meta.url)), pathToFileURL(outfile).href],
    { encoding: "utf8", timeout: 60000, windowsHide: true });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const metrics = JSON.parse(result.stdout.trim());
    // Wide headroom for Node/platform differences; a native deep clone retains
    // several whole ~21 MiB image copies and fails this regression budget.
    expect(metrics.imageBytes).toBeGreaterThan(20 * 1024 * 1024);
    expect(metrics.retainedDelta).toBeLessThan(16 * 1024 * 1024);
    expect(metrics.peakHeap).toBeLessThan(128 * 1024 * 1024);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 90000);
