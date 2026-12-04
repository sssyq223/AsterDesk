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
 * Sidebar rows measure their own overflow to decide whether the hover marquee
 * runs. Two things went wrong there and both are visible to a user:
 *
 * - A row with a status capsule insets the title with `padding-right` plus a
 *   matching `clip-path`. Measuring `clientWidth` counted that reserved band as
 *   readable, so a genuinely truncated title reported no overflow, showed an
 *   ellipsis, and never scrolled on hover.
 * - The travel time grew linearly with the overflow, so a long title crawled
 *   for seconds while a short one already sat on the floor. Neighbouring rows
 *   scrolled at visibly different rates depending only on their text length.
 */
test("sidebar titles scroll whenever they truncate and at a comparable rate", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async (t) => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "sidebar-title-marquee-"));
  try {
    const entry = join(dir, "entry.jsx");
    writeFileSync(
      entry,
      `
import React, { act } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import ${modulePath(join(root, "src/styles/globals.css"))};
import { ScrollingThreadTitle } from ${modulePath(join(root, "../../packages/chat-ui/src/sidebar.tsx"))};

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// A row shape that mirrors the real sidebar: the title sits in a flex row and a
// status capsule reserves a band on the right, which the title must not treat
// as readable width.
function Row({ title, status, width }) {
  return (
    <div className="thread-item" style={{ width: width + 'px', display: 'flex', alignItems: 'center', position: 'relative' }}>
      <span className="thread-item-main" style={{ display: 'flex', minWidth: 0, flex: 1, alignItems: 'center' }}>
        <ScrollingThreadTitle title={title} />
      </span>
      {status ? (
        <span className="thread-item-status" style={{ position: 'absolute', right: 6, top: 0 }}>
          {status}
        </span>
      ) : null}
    </div>
  );
}

const ROWS = [
  // Truncated title on a row that also carries a status capsule. This is the
  // reported case: ellipsis visible, hover did nothing.
  { key: 'capsule-short', title: '评估 AsterDesk CUA 鼠标抢注问题的现状', status: '待确认', width: 200 },
  // Same text without the capsule, to prove the capsule is what changed.
  { key: 'plain-short', title: '评估 AsterDesk CUA 鼠标抢注问题的现状', status: null, width: 200 },
  // A long and a mid-length title that both truncate at this width: their
  // travel paces must stay comparable even though the distances differ. Keep
  // the lengths realistic for a sidebar row (real rows overflow 5..120px); an
  // absurd title would only exercise the duration clamp.
  { key: 'long', title: '排查AsterDesk插件加载灰白的完整根因与修复', status: null, width: 200 },
  { key: 'mid', title: '底部跟随与修改文件顶起消息以及滚动', status: null, width: 200 },
];

function App() {
  return (
    <div style={{ padding: 0, width: 240 }}>
      {ROWS.map(row => (
        <div key={row.key} data-key={row.key} style={{ margin: '4px 0' }}>
          <Row title={row.title} status={row.status} width={row.width} />
        </div>
      ))}
    </div>
  );
}

(async () => {
  const app = createRoot(document.getElementById('root'));
  await act(async () => { app.render(<App />); });
  await act(async () => { await new Promise(r => setTimeout(r, 120)); });

  const rows = {};
  for (const row of ROWS) {
    const host = document.querySelector('[data-key="' + row.key + '"] .thread-item-title');
    const label = host.querySelector('.thread-item-title-label');
    const marquee = host.querySelector('.thread-item-title-marquee');
    const cs = getComputedStyle(host);
    const duration = cs.getPropertyValue('--thread-title-scroll-duration').trim();
    const shift = cs.getPropertyValue('--thread-title-shift').trim();
    rows[row.key] = {
      dataOverflow: host.getAttribute('data-overflow'),
      shift,
      duration,
      // Independent proof that the label really is wider than the readable band.
      labelWidth: +label.scrollWidth.toFixed(1),
      readable: +(host.clientWidth - parseFloat(cs.paddingRight || '0') - parseFloat(cs.paddingLeft || '0')).toFixed(1),
      marqueeWidth: +marquee.getBoundingClientRect().width.toFixed(1),
    };
  }
  await act(async () => { app.unmount(); });
  document.getElementById('results').textContent = JSON.stringify(rows);
})().catch(error => {
  document.getElementById('results').textContent = JSON.stringify({ error: String(error) });
});
`,
    );

    const bundle = await build({
      configFile: false,
      root,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      plugins: [tailwindcss()],
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "SidebarTitle", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find((item) => item.type === "chunk").code;
    const styles = output.find(
      (item) => item.type === "asset" && item.fileName.endsWith(".css"),
    )?.source;
    assert.equal(typeof styles, "string", "production stylesheet bundle must be present");

    const page = join(dir, "test.html");
    const guard =
      "<script>window.__fail = m => { const n = document.getElementById('results');" +
      " if (n && !n.textContent) n.textContent = JSON.stringify({ error: String(m) }); };" +
      "window.addEventListener('error', e => window.__fail(e.message || e.error));</script>";
    writeFileSync(
      page,
      `<!doctype html><html><head><meta charset="utf-8">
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
        "--window-size=1200,900",
        `--user-data-dir=${join(dir, "profile")}`,
        "--virtual-time-budget=6000",
        "--dump-dom",
        pathToFileURL(page).href,
      ],
      { encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, `sidebar title results missing: ${dom.slice(-1200)}`);
    const rows = JSON.parse(
      raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"),
    );
    assert.equal(rows.error, undefined, JSON.stringify(rows));
    t.diagnostic(`measured rows: ${JSON.stringify(rows)}`);

    const parseMs = (value) => Number(String(value).replace("ms", ""));

    // 1. A truncated title on a status row must be recognised as truncated even
    //    though the capsule reserves part of the width.
    const capsule = rows["capsule-short"];
    const plain = rows["plain-short"];
    assert.ok(
      capsule.labelWidth > capsule.readable,
      `the fixture title must actually truncate: label ${capsule.labelWidth} readable ${capsule.readable}`,
    );
    assert.equal(
      capsule.dataOverflow,
      "true",
      "a truncated title on a status row must scroll on hover instead of showing a dead ellipsis",
    );
    assert.equal(plain.dataOverflow, "true", "a truncated title must scroll on hover");
    // The capsule takes width away, so its overflow must exceed the plain row's.
    assert.ok(
      Number.parseFloat(capsule.shift) > Number.parseFloat(plain.shift),
      `the capsule row must report the larger real overflow: ${capsule.shift} vs ${plain.shift}`,
    );

    // 2. Travel time must not scale with title length the way it did: the old
    //    form ran 1800ms -> 6000ms, so a long row crawled at a fraction of the
    //    speed a short row moved at. Constant speed means an almost flat px/s
    //    across every row, with the duration only tracking the distance.
    const durations = Object.entries(rows).map(([key, row]) => [key, parseMs(row.duration)]);
    for (const [key, ms] of durations) {
      assert.ok(ms >= 600 && ms <= 4000, `${key} duration ${ms}ms must stay inside 600-4000ms`);
    }
    const speed = (row) => Number.parseFloat(row.shift) / (parseMs(row.duration) / 1000);
    // Only rows that actually truncate carry a marquee, so only those have a
    // pace to compare.
    const truncated = Object.entries(rows).filter(([, row]) => row.dataOverflow === "true");
    assert.equal(truncated.length, 4, "every fixture title must truncate at this width");
    const speeds = Object.fromEntries(truncated.map(([key, row]) => [key, +speed(row).toFixed(1)]));
    t.diagnostic(`marquee speeds (px/s): ${JSON.stringify(speeds)}`);
    const slowest = Math.min(...Object.values(speeds));
    const fastest = Math.max(...Object.values(speeds));
    // A user reads rows seconds apart, so their paces have to match closely.
    // Constant speed makes this a tight bound rather than a vague ordering.
    assert.ok(
      fastest / slowest <= 1.35,
      `title rows must scroll at a constant pace: ${JSON.stringify(speeds)}`,
    );
    assert.ok(
      parseMs(rows.long.duration) > parseMs(rows["plain-short"].duration),
      "a longer travel must still take slightly longer",
    );
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
