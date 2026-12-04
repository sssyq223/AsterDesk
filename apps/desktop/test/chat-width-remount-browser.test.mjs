import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import tailwindcss from "@tailwindcss/vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser =
  process.env.ASTERDESK_TEST_BROWSER ??
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = (value) => JSON.stringify(value.replaceAll("\\", "/"));

/**
 * Returning from Settings swaps the whole shell, so `ChatSurface` remounts and
 * the centered band is styled for the first time at the `.main-pane` default
 * (760px). The persisted preference lands in a layout effect, but any style
 * flush earlier in the same commit (the shell measures its chrome on mount)
 * makes `transition: width` replay 760 -> preference as a visible narrowing.
 *
 * This reproduces that exact ordering with the real component and the real
 * stylesheet: a probe that renders before the handles forces the flush, then
 * every frame after mount is sampled. The band must never be observed at an
 * intermediate width.
 */
test("a remounted conversation band appears at its persisted width without replaying the resize", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async (t) => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "chat-width-remount-"));
  try {
    const entry = join(dir, "entry.jsx");
    const store = join(dir, "store.js");
    const api = join(dir, "api.js");
    const i18n = join(dir, "i18n.js");
    writeFileSync(
      store,
      `export const useAppStore = select => select(globalThis.fixtureState);
useAppStore.getState = () => globalThis.fixtureState;`,
    );
    writeFileSync(
      api,
      `export const api = new Proxy({}, { get() {
  return () => { throw Error('No live API allowed from the width fixture'); };
} });`,
    );
    writeFileSync(i18n, "export const useTranslation = () => ({ t: globalThis.translate });");
    writeFileSync(
      entry,
      `
import React, { act, useLayoutEffect } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import ${modulePath(join(root, "src/styles/globals.css"))};
import { ConversationWidthHandles } from ${modulePath(join(root, "src/components/ConversationWidthHandles.tsx"))};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.translate = (key, args = {}) => String(args.width ?? key);
globalThis.fixtureState = { settings: { chatContentMaxWidth: 710 } };

const PANE = 992;
const samples = [];
let flushReadWidth = null;

// Reads layout in a layout effect declared before the handles, which is the
// real ordering: the shell measures itself while the band is still at the
// stylesheet default. Without this the transition would never start and the
// regression would not be reproduced.
function FlushProbe() {
  useLayoutEffect(() => {
    const band = document.querySelector('.thread-content');
    flushReadWidth = band.getBoundingClientRect().width;
  }, []);
  return null;
}

function Fixture() {
  return <main className="main-pane" style={{ width: PANE, minWidth: PANE,
    maxWidth: PANE, flex: '0 0 ' + PANE + 'px', height: 700, position: 'relative' }}>
    <div className="chat-surface" style={{ width: PANE, height: 700 }}>
      <FlushProbe />
      <ConversationWidthHandles />
      <div className="thread-content" style={{ height: 200 }} />
    </div>
  </main>;
}

const band = () => document.querySelector('.thread-content');
const bandWidth = () => +band().getBoundingClientRect().width.toFixed(2);
const app = createRoot(document.getElementById('root'));
const wait = ms => new Promise(done => setTimeout(done, ms));

// Timer-driven, not rAF: headless virtual time does not run animation frames,
// and a timeout still observes the animated value of a running transition.
(async () => {
  await act(async () => { app.render(<Fixture />); });
  samples.push(bandWidth());
  for (let i = 0; i < 14; i += 1) { await wait(20); samples.push(bandWidth()); }
  const settledTransition = getComputedStyle(band()).getPropertyValue('--chat-width-transition').trim();
  const firstFrame = samples[0];
  // A width change after settling must still animate: the hold must not leak.
  await act(async () => { globalThis.fixtureState = { settings: { chatContentMaxWidth: 640 } }; });
  const afterChange = getComputedStyle(band()).getPropertyValue('--chat-width-transition').trim();
  await act(async () => { app.unmount(); });
  document.getElementById('results').textContent = JSON.stringify({
    flushReadWidth, samples, firstFrame, settledTransition, afterChange,
    pane: PANE,
  });
})().catch(error => {
  document.getElementById('results').textContent = JSON.stringify({ error: String(error), samples });
});
`,
    );

    const bundle = await build({
      configFile: false,
      root,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      plugins: [
        tailwindcss(),
        {
          name: "isolated-width-host",
          enforce: "pre",
          resolveId(source) {
            if (source.endsWith("/stores/app-store")) return store;
            if (source.endsWith("/lib/api")) return api;
            if (source === "react-i18next") return i18n;
          },
        },
      ],
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "WidthRemount", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find((item) => item.type === "chunk").code;
    const styles = output.find((item) => item.type === "asset" && item.fileName.endsWith(".css"))?.source;
    assert.equal(typeof styles, "string", "production stylesheet bundle must be present");

    const page = join(dir, "test.html");
    // An early error hook must exist before the bundle runs: a module-scope
    // throw would otherwise leave the results node empty with no diagnosis.
    const guard =
      "<script>window.__fail = m => { const n = document.getElementById('results');" +
      " if (n && !n.textContent) n.textContent = JSON.stringify({ error: String(m) }); };" +
      "window.addEventListener('error', e => window.__fail(e.message || e.error));" +
      "window.addEventListener('unhandledrejection', e => window.__fail(e.reason));</script>";
    writeFileSync(
      page,
      `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'">
<style>${styles}</style></head><body><div id="root"></div><pre id="results"></pre>
${guard}
<script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`,
    );

    const dom = execFileSync(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--disable-background-networking",
        "--window-size=1400,900",
        `--user-data-dir=${join(dir, "profile")}`,
        "--virtual-time-budget=6000",
        "--dump-dom",
        pathToFileURL(page).href,
      ],
      { encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, `browser regression results missing: ${dom.slice(-1500)}`);
    const result = JSON.parse(
      raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"),
    );
    assert.equal(result.error, undefined, JSON.stringify(result));
    t.diagnostic(`band width samples after mount: ${result.samples.join(", ")}`);

    // The probe proves the pre-flush condition was actually reproduced: the
    // band was measured at the stylesheet default before the preference landed.
    assert.equal(result.flushReadWidth, 760, "fixture must reproduce the pre-flush default width");

    // No frame may show an intermediate width: the band is born at 710 and the
    // width transition stays out of the first painted frames.
    const intermediate = result.samples.filter((width) => Math.abs(width - 710) > 0.5);
    assert.deepEqual(intermediate, [], `the band replayed its resize on mount: ${result.samples.join(", ")}`);

    // The hold must be released so later width changes (drag, toggles) animate:
    // the surface falls back to the `.main-pane` transition value, not `0s`.
    assert.notEqual(result.afterChange, "0s", "the mount hold must not leak into later width changes");
    assert.notEqual(result.settledTransition, "0s", "the mount hold must be released after settling");
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
