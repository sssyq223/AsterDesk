import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
import { loadStylesSync } from "./helpers/styles.mjs";

const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
test("subagent editor gives instructions a separate wide column and stacks on small windows", {
  skip: !existsSync(browser), timeout: 60000,
}, async () => {
  const server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: "automatic" },
    appType: "custom", optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { SubagentEditorSheet, emptySubagentDraft } = await server.ssrLoadModule("/src/components/settings/SubagentEditorSheet.tsx");
    const { default: catalog } = await server.ssrLoadModule("../../packages/i18n/src/locales/zh-CN/index.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: catalog } } });
    const body = "You are Explorer — a fast codebase navigation specialist.\n\n" +
      "- Search related files and report concrete findings.\n".repeat(60);
    const draft = { ...emptySubagentDraft(), name: "explorer", description:
      "Fast codebase search and pattern matching — find files, locate implementations and answer questions about the codebase.",
      body, tools: ["Read", "Glob", "Grep", "Bash"] };
    const markup = renderToStaticMarkup(h(I18nextProvider, { i18n }, h(SubagentEditorSheet, {
      draft, setDraft() {}, editing: null, builtinHandle: "explorer", saving: false, onClose() {}, onSave() {},
    })));
    const directory = mkdtempSync(join(tmpdir(), "asterdesk-subagent-editor-"));
    const styles = loadStylesSync().replace(/@theme\s*\{/g, ":root {");
    for (const [width, height] of [[1280, 900], [760, 900], [1000, 620]]) {
      const file = join(directory, `preview-${width}.html`);
      writeFileSync(file, `<!doctype html><html data-theme="light"><meta charset="utf-8"><style>${styles}</style>
        <body>${markup}<pre id="result" hidden></pre><script>
        onload=()=>{try{
          const check=(ok,msg)=>{if(!ok)throw Error(msg)};
          const dialog=document.querySelector('.subagent-editor-sheet'),config=dialog.querySelector('.subagent-editor-config'),
            prompt=dialog.querySelector('.subagent-editor-prompt'),textarea=prompt.querySelector('textarea'),
            footer=dialog.querySelector('.ext-sheet-actions'),body=dialog.querySelector('.ext-sheet-body');
          for(const theme of ['dark','light']){
            document.documentElement.dataset.theme=theme;
            const d=dialog.getBoundingClientRect(),c=config.getBoundingClientRect(),p=prompt.getBoundingClientRect(),f=footer.getBoundingClientRect();
            check(d.left>=0&&d.right<=innerWidth&&d.top>=0&&d.bottom<=innerHeight,'dialog stays inside viewport');
            check(f.bottom<=innerHeight&&f.top>=0,'footer stays visible');
            check(dialog.scrollWidth<=dialog.clientWidth,'no horizontal overflow');
            check(textarea.scrollHeight>textarea.clientHeight,'long prompt scrolls');
            if(innerWidth>=900){
              check(d.width>900,'wide dialog');
              check(p.left>=c.right&&Math.abs(p.top-c.top)<2,'side-by-side columns');
              check(textarea.clientHeight>250,'large prompt editor');
              check(config.scrollHeight>config.clientHeight,'configuration scrolls independently');
              config.scrollTop=config.scrollHeight;
              check(prompt.getBoundingClientRect().top===p.top,'config scroll leaves prompt fixed');
              config.scrollTop=0;
            }else{
              check(p.top>=c.bottom,'stacked narrow layout');
              check(body.scrollHeight>body.clientHeight,'single-column form can scroll');
              body.scrollTop=body.scrollHeight;
              check(textarea.getBoundingClientRect().top<f.top,'prompt reachable above footer');
              body.scrollTop=0;
            }
          }
          document.getElementById('result').textContent='passed';
        }catch(e){document.getElementById('result').textContent=e.message}};
        </script></body></html>`);
      const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run",
        `--user-data-dir=${join(directory, `profile-${width}`)}`, `--window-size=${width},${height}`,
        "--virtual-time-budget=1000", "--dump-dom", `--screenshot=${join(directory, `preview-${width}.png`)}`,
        pathToFileURL(file).href], { encoding: "utf8", timeout: 18000, maxBuffer: 4 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"] });
      assert.match(dom, /<pre id="result" hidden="">passed<\/pre>/,
        dom.match(/<pre id="result"[^>]*>(.*?)<\/pre>/)?.[1]);
    }
    console.log("Subagent editor previews:", directory);
  } finally { await server.close(); }
});
