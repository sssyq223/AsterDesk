import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "vite";
import tailwindcss from "@tailwindcss/vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ??
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = (relative) => JSON.stringify(fileURLToPath(new URL(relative, import.meta.url)).replaceAll("\\", "/"));

test("command terminal stays centred in summary and individual row label boxes", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "asterdesk-command-icon-"));
  try {
    const entry = join(dir, "entry.jsx");
    writeFileSync(entry, `
      import { createRoot } from ${modulePath("../node_modules/react-dom/client.js")};
      import { flushSync } from ${modulePath("../node_modules/react-dom/index.js")};
      import { ToolActionIcon } from ${modulePath("../../../packages/chat-ui/src/tool-action-icon.tsx")};
      import ${modulePath("../src/styles/globals.css")};
      const rows = [];
      for (const scale of [1, 1.25, 1.5]) {
        const host = document.createElement('div');
        host.className = 'thread-content';
        host.style.setProperty('--font-scale', scale);
        document.body.append(host);
        flushSync(() => createRoot(host).render(<>
          <div className="tool-activity-group"><button className="tool-activity-header" data-case="summary">
            <span className="tool-activity-icon"><ToolActionIcon tool={{ toolName: 'Bash' }} /></span>
            <span className="tool-activity-label chat-tool-label">已运行命令、已查看图片、已执行脚本</span>
          </button></div>
          <div className="tool-row"><div className="tool-row-head is-run"><button className="tool-row-header" data-case="row">
            <span className="tool-row-icon"><ToolActionIcon tool={{ toolName: 'Bash' }} /></span>
            <span className="tool-row-name">已运行命令</span>
            <span className="tool-row-summary">Get-ChildItem -LiteralPath C:\\fixture</span>
          </button></div></div>
        </>));
        for (const header of host.querySelectorAll('[data-case]')) {
          const glyph = header.querySelector('svg').getBoundingClientRect();
          const label = header.querySelector('.tool-activity-label, .tool-row-name').getBoundingClientRect();
          rows.push({ scale, kind: header.dataset.case,
            delta: (glyph.top + glyph.bottom - label.top - label.bottom) / 2,
            width: glyph.width, height: glyph.height });
        }
      }
      document.getElementById('results').textContent = JSON.stringify(rows);
    `);
    const bundle = await build({ configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      resolve: { alias: { react: fileURLToPath(new URL("../node_modules/react", import.meta.url)) } },
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [tailwindcss()],
      build: { write: false, minify: false, lib: { entry, name: "CommandIcon", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const css = output.find(item => item.type === "asset" && item.fileName.endsWith(".css"))?.source;
    assert.equal(typeof css, "string");
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>${css}</style><pre id="results"></pre><script>window.onerror = message => document.getElementById('results').textContent = JSON.stringify({error:message});</script><script>${script.replaceAll("</script", "<\\/script")}</script>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run",
      "--disable-background-networking", `--user-data-dir=${join(dir, "profile")}`,
      "--virtual-time-budget=4000", "--dump-dom", pathToFileURL(page).href], {
      encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024,
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser must produce icon measurements");
    const rows = JSON.parse(raw);
    assert.equal(rows.error, undefined, rows.error);
    t.diagnostic(JSON.stringify(rows));
    assert.equal(rows.length, 6);
    for (const row of rows) {
      assert.ok(Math.abs(row.delta) <= 0.1,
        `${row.kind} at scale ${row.scale}: terminal is ${row.delta}px from the label centre`);
      assert.equal(row.width, 15 * row.scale);
      assert.equal(row.height, 15 * row.scale);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
