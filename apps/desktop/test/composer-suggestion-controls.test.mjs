import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require(require.resolve("esbuild", { paths: [dirname(require.resolve("vite"))] }));
const root = fileURLToPath(new URL("../", import.meta.url));

// Electron supplies trusted pointer events. The preload boundary records outgoing IPC.
test("retained composer controls navigate, request regeneration and fill only the original draft", {
  timeout: 90000,
  skip: process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "suggestion-controls-"));
  try {
    await build({ bundle: true, platform: "browser", format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' }, loader: { ".svg": "dataurl", ".png": "dataurl" },
      outfile: join(dir, "renderer.js"), stdin: { resolveDir: root, loader: "jsx", contents: `
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { createInstance } from 'i18next';
        import { I18nextProvider } from 'react-i18next';
        import { en } from '../../packages/i18n/src/locales/en/index.ts';
        import { HostUiSlots } from './src/features/chat/HostUiSlots.tsx';
        import { composerSuggestion as slot } from './src/features/chat/composer/plugins/suggestion-bridge.ts';
        import { useAppStore } from './src/stores/app-store.ts';
        import { api } from './src/lib/api.ts';
        const i18n = createInstance();
        i18n.init({ lng: 'en', resources: { en: { translation: en } } });
        const owner = { sessionId:'A', pluginId:'demo', turnId:'turn', retainForSession:true };
        window.calls = [];
        let deliver;
        window.piDesktop = { on: (_, fn) => { deliver = fn; }, invoke: async (_, input) => {
          calls.push(input); return { ok:true, value:{ok:true} };
        } };
        api.onPluginComposerSuggestion(event => {
          if (event.kind === 'probe') slot.probe(event);
          else if (event.kind === 'offer') slot.offer(event);
        });
        const plugin = { id:'demo', enabled:true, status:'ready', permissions:['composer.suggest'] };
        useAppStore.setState({ plugins:[plugin], activeSessionId:'A' });
        const handle = id => ({ sessionId:id, read: () => ({ sessionId:id, draftKey:id, revision:0, text:'', references:[] }),
          write: text => { document.querySelector('textarea').value = id + ':' + text; } });
        let release = slot.register(handle('A'));
        deliver({ ...owner, kind:'probe', requestId:'probe' });
        release(); release = slot.register(handle('B'));
        deliver({ ...owner, kind:'offer', requestId:'group', probeId:'probe', controls:{ navigate:true, regenerate:true },
          candidates:['first','second'], text:'first', expiresAt:Date.now() + 60000 });
        if (slot.get()) throw Error('wrong session');
        release(); slot.register(handle('A'));
        const root = createRoot(document.querySelector('main'));
        window.render = disabled => flushSync(() => root.render(<I18nextProvider i18n={i18n}>
          <HostUiSlots slot="composerControl" position="left" disabled={disabled} />
        </I18nextProvider>));
        window.selected = () => slot.get()?.text;
        render(false);
      ` } });
    writeFileSync(join(dir, "page.html"), `<!doctype html><link rel="stylesheet" href="renderer.css">
      <textarea></textarea><main></main><script>window.onerror = message => window.failure = message;</script>
      <script src="renderer.js"></script>`);
    const entry = join(dir, "entry.cjs");
    writeFileSync(entry, `
      const { app, BrowserWindow } = require('electron');
      const assert = require('node:assert/strict');
      const path = require('node:path');
      app.setPath('userData', path.join(__dirname, 'profile'));
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ width:560, height:300, webPreferences:{ sandbox:true, contextIsolation:true } });
        await win.loadFile(path.join(__dirname, 'page.html'));
        const wc = win.webContents;
        const run = code => wc.executeJavaScript(code);
        assert.equal(await run('window.failure || null'), null);
        win.focus();
        const click = async label => {
          const point = await run('(()=>{const button = [...document.querySelectorAll("button")].find(b=>b.title===' + JSON.stringify(label) + '); const rect=button.getBoundingClientRect(); window.clicked=new Promise(done=>button.addEventListener("click",()=>requestAnimationFrame(()=>done(true)),{once:true})); return {x:Math.round(rect.x+rect.width/2),y:Math.round(rect.y+rect.height/2)}})()');
          for(const type of ['mouseDown','mouseUp']) wc.sendInputEvent({type,button:'left',clickCount:1,...point});
          await run('window.clicked');
        };
        assert.equal(await run('selected()'), 'first');
        assert.equal(await run('render(true); [...document.querySelectorAll("button")].filter(b=>b.disabled).length'),4);
        await run('render(false); document.querySelectorAll("button").forEach(b=>b.click())');
        assert.equal(await run('selected()'), 'first');
        assert.deepEqual(await run('calls'), []);
        await click('Next choice');
        assert.equal(await run('selected()'), 'second');
        await click('Regenerate');
        assert.deepEqual(await run('calls'), [{requestId:'group', sessionId:'A', action:'regenerate', shown:false}]);
        assert.equal(await run('document.querySelector("textarea").value'), '');
        await click('Accept suggestion');
        assert.equal(await run('document.querySelector("textarea").value'), 'A:second');
        assert.equal(await run('calls.length'),1);
        assert.equal(await run('document.querySelectorAll("button").length'),0);
        console.log('suggestion-controls-ok'); app.exit(0);
      }).catch(error=>{console.error(error);app.exit(1)});
    `);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const output = execFileSync(require("electron"), [entry, "--disable-gpu"], { env, timeout: 45000, encoding: "utf8" });
    assert.match(output, /suggestion-controls-ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
