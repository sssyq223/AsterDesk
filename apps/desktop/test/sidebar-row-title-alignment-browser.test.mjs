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
 * A resting session row used to end its title a whole action slot before the
 * edge: the hidden 24px menu still owned a flex column, and status-dot rows
 * reserved a second band on top of it. The ellipsis therefore sat well inside
 * the "..." that hovering reveals. The title band now ends on the menu glyph's
 * leading line, while the 12px status dot (halo included) must stay clear of
 * it and the wider confirmation capsule still claims its own footprint.
 */
test("sidebar title band lines up with the hover menu without touching status marks", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async (t) => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "sidebar-title-alignment-"));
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

const ChatIcon = () => <svg className="thread-item-icon" width="14" height="14" viewBox="0 0 24 24" />;
const MoreIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" />
  </svg>
);

// Production session-row shape: the action wrapper is the row's last child and
// both trailing marks are positioned against the row, not laid out in flow.
function Row({ row }) {
  return (
    <div className={"thread-item" + (row.active ? " active" : "")} data-key={row.key}>
      <button className="thread-item-main">
        <ChatIcon />
        <span className="thread-item-copy"><ScrollingThreadTitle title={row.title} /></span>
      </button>
      {row.status ? <span className={"thread-item-status " + row.status} /> : null}
      {row.capsule ? <span className="thread-item-confirmation">{row.capsule}</span> : null}
      <div className="sidebar-row-actions">
        <button className="thread-item-more" aria-expanded={row.expanded ? "true" : undefined}><MoreIcon /></button>
      </div>
    </div>
  );
}

const ROWS = [
  { key: "plain", title: "不同 harness 上模型表现差异对比记录分析" },
  { key: "dot", title: "修正左侧消息省略号对齐与标题显示长度", status: "running", active: true },
  { key: "capsule", title: "接手 Companion Orb 自动记忆整理任务", capsule: "待确认" },
  { key: "hover", title: "查看 workbuddy 和 dsh 团队模式实现细节", expanded: true },
];

(async () => {
  const app = createRoot(document.getElementById('root'));
  await act(async () => {
    app.render(
      <div className="sidebar" style={{ width: 260, padding: '8px 0', background: '#eef1f4' }}>
        <div className="sidebar-session-groups">
          {ROWS.map(row => <Row key={row.key} row={row} />)}
        </div>
      </div>,
    );
  });
  await act(async () => { await new Promise(r => setTimeout(r, 150)); });
  const rows = {};
  for (const row of document.querySelectorAll('[data-key]')) {
    const box = row.getBoundingClientRect();
    const title = row.querySelector('.thread-item-title');
    const style = getComputedStyle(title);
    const more = row.querySelector('.thread-item-more');
    const icon = more.querySelector('svg').getBoundingClientRect();
    const dot = row.querySelector('.thread-item-status')?.getBoundingClientRect();
    const capsule = row.querySelector('.thread-item-confirmation')?.getBoundingClientRect();
    const fromEdge = (rect) => rect ? +(box.right - rect.left).toFixed(1) : null;
    rows[row.getAttribute('data-key')] = {
      labelEnd: +(box.right - (title.getBoundingClientRect().right - parseFloat(style.paddingRight || '0'))).toFixed(1),
      iconStart: fromEdge(icon),
      menuLabel: more.getAttribute('aria-label') ?? more.getAttribute('aria-expanded'),
      dotStart: fromEdge(dot),
      capsuleStart: fromEdge(capsule),
      overflow: title.getAttribute('data-overflow'),
    };
  }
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
      build: { write: false, minify: false, lib: { entry, name: "SidebarRowAlignment", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find((item) => item.type === "chunk").code;
    const styles = output.find((item) => item.type === "asset" && item.fileName.endsWith(".css"))?.source;
    assert.equal(typeof styles, "string", "production stylesheet bundle must be present");

    const page = join(dir, "test.html");
    const guard =
      "<script>window.__fail = m => { const n = document.getElementById('results');" +
      " if (n && !n.textContent) n.textContent = JSON.stringify({ error: String(m) }); };" +
      "window.addEventListener('error', e => window.__fail(e.message || e.error));</script>";
    writeFileSync(
      page,
      `<!doctype html><html><head><meta charset="utf-8">\n<style>*{box-sizing:border-box}body{margin:0;font:14px 'Segoe UI',sans-serif}button{font:inherit;border:0;background:none;padding:0}\n${styles}</style></head><body><div id="root"></div><pre id="results"></pre>\n${guard}\n<script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`,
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
    assert.ok(raw, `sidebar row alignment results missing: ${dom.slice(-1200)}`);
    const rows = JSON.parse(
      raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"),
    );
    assert.equal(rows.error, undefined, JSON.stringify(rows));
    t.diagnostic(`measured rows: ${JSON.stringify(rows)}`);

    // 1. The resting title band ends on the same line where the hover menu's
    //    14px glyph begins, instead of a full 24px action slot earlier.
    for (const key of ["plain", "dot", "hover"]) {
      assert.ok(
        Math.abs(rows[key].labelEnd - rows[key].iconStart) <= 0.5,
        `${key}: title band ends at ${rows[key].labelEnd}px from the row edge, menu glyph starts at ${rows[key].iconStart}px`,
      );
    }
    // 2. Moving the band outward must not run into the running dot or its
    //    halo: distances are measured from the row's right edge, so the title
    //    ending farther left than the dot's box start keeps the 4px clearance.
    const dotGap = rows.dot.labelEnd - rows.dot.dotStart;
    assert.ok(dotGap >= 4, `status dot must stay clear of the title: ${JSON.stringify(rows.dot)}`);
    // 3. A confirmation capsule still owns its wider band; the title stops
    //    before its box (and the token's extra gap) rather than crossing it.
    const capsuleGap = rows.capsule.labelEnd - rows.capsule.capsuleStart;
    assert.ok(capsuleGap >= 2, `capsule must stay clear of the title: ${JSON.stringify(rows.capsule)}`);
    // 4. The expanded hover row reveals its menu and still keeps it aligned.
    assert.equal(rows.hover.menuLabel, "true");
    assert.ok(rows.hover.overflow === "true", "a long title must still scroll instead of sitting under the menu");
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
