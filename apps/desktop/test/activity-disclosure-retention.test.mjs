import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));

test("collapsed activity details mount on demand and suspend without losing disclosure state", {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "activity-retention-"));
  try {
    const entry = join(dir, "entry.jsx");
    writeFileSync(entry, `
import React, { useState, useEffect } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { flushSync } from ${modulePath(require.resolve("react-dom"))};
import { ActivityGroupView } from ${modulePath(resolve(root, "../../packages/chat-ui/src/transcript.tsx"))};
` + String.raw`
const checks = [];
const check = (ok, message) => { if (!ok) throw Error(message); checks.push(message); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let update, renders = 0, effects = 0;
function Detail({ value }) {
  renders++;
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { effects++; return () => { effects--; }; }, []);
  return <section data-detail><button data-inner onClick={() => setExpanded(v => !v)} aria-expanded={expanded}>Details</button><p data-value>{value}</p>{expanded && <p data-expanded>Retained choice</p>}</section>;
}
function Fixture() {
  const [value, setValue] = useState(0); update = setValue;
  const [open, setOpen] = useState(false);
  return <>{Array.from({ length: 400 }, (_, i) => <ActivityGroupView key={i}
    className={'tool-activity-group' + (i === 0 && open ? ' open' : '')}
    open={i === 0 && open} detailsId={'details-' + i} onToggle={() => setOpen(v => !v)}
    header={<span>Tool group {i}</span>}><Detail value={value} /></ActivityGroupView>)}</>;
}
const app = createRoot(document.getElementById('root'));
const click = selector => flushSync(() => document.querySelector(selector).click());
(async () => {
  flushSync(() => app.render(<Fixture />));
  await wait(30);
  check(renders === 0 && effects === 0, '400 closed groups do not mount details or subscriptions');
  for (let i = 1; i <= 20; i++) flushSync(() => update(i));
  check(renders === 0, 'streamed updates do not render unopened tools');
  click('.tool-activity-header'); await wait(220);
  check(effects === 1 && document.querySelectorAll('[data-detail]').length === 1, 'only the expanded group mounts');
  check(document.querySelector('[data-value]').textContent === '20', 'first expansion reads latest data');
  click('[data-inner]');
  click('.tool-activity-header');
  check(document.querySelector('.tool-activity-collapse').inert, 'closing details are immediately noninteractive');
  check(effects === 1, 'closing animation retains content until it finishes');
  await wait(220);
  check(effects === 0, 'hidden details release effects and subscriptions');
  check(document.querySelector('[data-detail]').getBoundingClientRect().height === 0, 'hidden details leave layout');
  const hiddenRenders = renders;
  for (let i = 21; i <= 40; i++) flushSync(() => update(i));
  await wait(40);
  check(renders === hiddenRenders, 'hidden details ignore subsequent stream props');
  click('.tool-activity-header'); await wait(220);
  check(effects === 1 && document.querySelector('[data-value]').textContent === '40', 'reopen resumes with current data');
  check(document.querySelector('[data-expanded]') !== null, 'nested disclosure choice survives suspension');
  click('.tool-activity-header'); await wait(30); click('.tool-activity-header'); await wait(220);
  check(effects === 1 && document.querySelector('[data-detail]').getBoundingClientRect().height > 0, 'rapid reopen cancels pending suspension');
  flushSync(() => app.unmount());
  check(effects === 0, 'unmount releases effects');
  document.getElementById('results').textContent = JSON.stringify({ checks });
})().catch(error => { document.getElementById('results').textContent = JSON.stringify({ error: String(error), checks }); });
`);
    const bundle = await build({
      configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "ActivityRetention", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const css = readFileSync(resolve(root, "../../packages/chat-ui/src/messages.css"), "utf8");
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=7000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser regression results missing");
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.checks.length, 13);
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
