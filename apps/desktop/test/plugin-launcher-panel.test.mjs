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

test("real panel reads launcher input at startup, on reuse and never after a reset", {
  timeout: 60000,
  skip: process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "launcher-panel-"));
  try {
    const options = { bundle: true, platform: "node", format: "cjs", external: ["electron"] };
    await build({ ...options, entryPoints: [join(root, "electron/preload/plugin-panel.ts")],
      outfile: join(dir, "preload/plugin-panel.js") });
    const html = join(dir, "panel.html");
    writeFileSync(html, `<!doctype html><script>
      window.first = pluginBridge.consumeLauncherPayload();
      window.signal = new Promise(resolve => pluginBridge.on('launcher:payload', (...args) => resolve(args)));
    </script>`);
    const entry = join(dir, "main/index.cjs");
    await build({ ...options, outfile: entry, stdin: { resolveDir: root, contents: `
      import { app, BrowserWindow } from 'electron';
      import assert from 'node:assert/strict';
      import { once } from 'node:events';
      import { PluginPanelHost } from './electron/main/plugin-panel-host.ts';
      app.setPath('userData', ${JSON.stringify(join(dir, "profile"))});
      app.on('window-all-closed', () => {});
      app.whenReady().then(async () => {
        const host = new PluginPanelHost(async () => null);
        const request = { pluginId:'fixture.launch', title:'Test', locale:'en', theme:'light',
          width:480, height:400, shape:'panel', htmlPath:${JSON.stringify(html)} };
        const payload = { triggerId:'find', payload:'find example' };
        const fire = (value = payload) => host.open({...request, launcherPayload:value});
        await fire();
        const win = BrowserWindow.getAllWindows()[0];
        const wc = win.webContents;
        const read = () => wc.executeJavaScript('pluginBridge.consumeLauncherPayload()');
        assert.deepEqual(await wc.executeJavaScript('window.first'), payload);
        assert.equal(await read(), null);
        assert.equal(new URL(wc.getURL()).search, '');
        await fire();
        assert.deepEqual(await wc.executeJavaScript('window.signal'), []);
        assert.deepEqual(await read(), payload);
        assert.equal(await read(), null);
        await fire();
        await host.open(request);
        assert.equal(await read(), null);
        await fire();
        const loaded = once(wc, 'did-finish-load');
        wc.reload();
        await loaded;
        assert.equal(await wc.executeJavaScript('window.first'), null);
        assert.equal(await read(), null);
        await fire();
        win.destroy();
        await host.open(request);
        assert.equal(await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript('window.first'), null);
        console.log('launcher-panel-ok');
        app.exit(0);
      }).catch(error => { console.error(error); app.exit(1); });
    ` } });
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = execFileSync(require("electron"), [entry, "--disable-gpu"], {
      env, timeout: 40000, encoding: "utf8", windowsHide: true,
    });
    assert.match(result, /launcher-panel-ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
