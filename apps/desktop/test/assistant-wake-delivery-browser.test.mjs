import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "vite";
import { launchIsolatedBrowser } from "./helpers/isolated-browser.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const executable = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

test("idle chat IPC reaches the actual transcript without reload, duplicates, cross-session leakage or alerts", {
  skip: !existsSync(executable) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser", timeout: 120000,
}, async t => {
  assert.ok(process.env.PI_SCRATCH_DIR);
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "wake-live-browser-"));
  let browser;
  try {
    const bundle = await build({ configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      resolve: { alias: [
        { find: "@asterdesk/shared", replacement: join(root, "../../packages/shared/src/index.ts") },
        { find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") },
        { find: "react-dom/client", replacement: require.resolve("react-dom/client") },
        { find: /^react-dom$/, replacement: require.resolve("react-dom") },
        { find: /^react$/, replacement: require.resolve("react") },
      ] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry: join(root, "test/fixtures/assistant-wake-delivery.fixture.jsx"), name: "WakeDeliveryFixture", formats: ["iife"] },
        rollupOptions: { output: { inlineDynamicImports: true } } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const css = output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => item.source).join("\n");
    const html = join(directory, "index.html");
    writeFileSync(html, `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    browser = await launchIsolatedBrowser(directory);
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.waitForFunction(() => Boolean(window.fixtureDone));
    const result = await page.evaluate(() => window.fixtureDone);
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.checks.length, 9);
    for (const check of result.checks) await t.test(check.message, () => assert.equal(check.pass, true));
  } finally {
    await browser?.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
