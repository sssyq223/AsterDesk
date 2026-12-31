import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

test("desktop skip occurrence synchronizes chat and popover without granting legacy authority", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser", timeout: 90000,
}, async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = join(root, "test/helpers/assistant-skip-occurrence.jsx");
  const bundle = await build({
    configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: { write: false, minify: false, lib: { entry, name: "ReminderSkipFixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
  const script = output.find(item => item.type === "chunk").code;
  const css = output.find(item => item.fileName.endsWith(".css")).source;
  assert.ok(process.env.PI_SCRATCH_DIR);
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "reminder-skip-"));
  try {
    const page = join(directory, "index.html");
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>${css}
      #root{width:282px;display:flex;justify-content:end;font:14px system-ui}</style>
      <div id="root"></div><pre id="result"></pre><script>${script.replaceAll("</script", "<\\/script")}</script>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(directory, "profile")}`, "--virtual-time-budget=6000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 60000, maxBuffer: 12 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(dom.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "passed");
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
