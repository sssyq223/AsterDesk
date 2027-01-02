import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

test("assistant settings expose proactive chat instead of legacy rule follow-ups", () => {
  const source = readFileSync(join(root, "src/components/AssistantPersonaDialog.tsx"), "utf8");
  assert.match(source, /<AssistantWakePanel\b/);
  assert.doesNotMatch(source, /AssistantNaturalFollowUps/);
  for (const path of [
    "src/components/AssistantNaturalFollowUps.tsx",
    "src/components/assistant-natural-follow-ups.css",
    "test/fixtures/assistant-natural-follow-ups.fixture.jsx",
  ]) assert.equal(existsSync(join(root, path)), false, `Retired UI must not return: ${path}`);
});

test("idle consent, timing validation, paid checks, host eligibility, session isolation, recovery and narrow keyboard path", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 180000,
}, async t => {
  assert.ok(process.env.PI_SCRATCH_DIR, "test-env must provide isolated scratch");
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "wake-panel-ui-"));
  try {
    const bundle = await build({
      configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      resolve: { alias: [
        { find: "@asterdesk/shared", replacement: join(root, "../../packages/shared/src/index.ts") },
        { find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") },
        { find: "react-dom/client", replacement: require.resolve("react-dom/client") },
        { find: /^react-dom$/, replacement: require.resolve("react-dom") },
        { find: /^react$/, replacement: require.resolve("react") },
      ] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: {
        entry: join(root, "test/fixtures/assistant-wake-panel.fixture.jsx"), name: "WakePanelFixture", formats: ["iife"],
      } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const css = output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => item.source).join("\n");
    const html = join(directory, "index.html");
    writeFileSync(html, `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><pre id="results"></pre><script>window.onerror=message=>document.getElementById('results').textContent=JSON.stringify({error:String(message)});</script><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    const runFixture = (width, name) => execFileSync(browser, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--window-size=${width},700`, `--user-data-dir=${join(directory, name)}`,
      "--virtual-time-budget=8000", "--dump-dom", pathToFileURL(html).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 12 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const wide = runFixture(1360, "wide");
    assert.match(wide, /<pre id="results">wide-toolbar-ok<\/pre>/, "wide toolbar must leave chat width unchanged");
    const dom = runFixture(380, "narrow");
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser results missing: " + dom.slice(0, dom.indexOf("<script>")));
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.ok(result.checks.length >= 130, JSON.stringify(result));
    for (const message of [
      "expanded diagnostics preserve localized false and zero metadata",
      "collapse removes reason and metadata without any request",
      "legacy diagnostics display no invented reason or response metadata",
      "reopening persisted diagnostics reads only a snapshot and resets expansion",
      "non-invalid-response codes cannot display injected decision metadata",
      "diagnostic expansion, refresh, localization and reopen never add model calls",
      "late previous-session response cannot overwrite current timings or diagnostics",
      "session ownership fences never add model calls",
    ]) assert.ok(result.checks.some(check => check.message === message), `Missing regression: ${message}`);
    for (const check of result.checks) await t.test(check.message, () => assert.equal(check.pass, true));
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
