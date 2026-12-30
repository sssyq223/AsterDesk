// Run with node test/browser-refresh.electron.mjs. No app profile or provider.
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'browser-refresh-'));
const entry = join(root, 'fixture.cjs');
await build({
  stdin: { resolveDir: fileURLToPath(new URL('..', import.meta.url)), contents: `
    import { app } from 'electron';
    import { createServer } from 'node:http';
    import { once } from 'node:events';
    import assert from 'node:assert/strict';
    import { BrowserPane } from './electron/main/browser-view';
    import { BrowserCdp } from './electron/main/browser-cdp';
    app.setPath('userData', __dirname);
    app.whenReady().then(async () => {
      let block = true;
      const server = createServer((req, res) => {
        if (req.url === '/held' && block) return;
        res.writeHead(200, {'Content-Type':'text/html', 'Cache-Control':'no-store'});
        res.end('<title>Ready</title><button>Reload me</button>' +
          (req.url === '/slow' && block ? '<img src="/held">' : ''));
      });
      const pane = new BrowserPane(() => {});
      const key = 'session:fixture:plugin:pi.browser/browser';
      pane.setTabId(key, { sessionId: 'fixture', tabId: key });
      const cdp = new BrowserCdp();
      try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const url = 'http://127.0.0.1:' + server.address().port;
        const available = () => pane.getSessionTabs('fixture')[0].available;
        await pane.navigateAndWait(url + '/initial', [], 5000, key);
        const wc = pane.getWebContents(key);
        const snapshot = await cdp.snapshot(wc);
        const uid = [...snapshot.labels.keys()][0];
        assert.ok(cdp.requireUid(uid));
        await assert.rejects(pane.navigateAndWait(url + '/slow', [], 1500, key), /timed out/);
        assert.equal(wc.getURL(), url + '/slow');
        assert.equal(available(), false);
        assert.throws(() => cdp.requireUid(uid), /stale uid/i);
        await cdp.detach();
        block = false;
        const loaded = once(wc, 'did-finish-load');
        pane.action('reload', key);
        assert.equal(available(), false);
        await loaded;
        const deadline = Date.now() + 3000;
        while (!available() && Date.now() < deadline) await new Promise(r => setImmediate(r));
        assert.equal(available(), true, 'manual reload should restore the failed tab');
        assert.equal(wc, pane.getWebContents(key));
        assert.match((await cdp.snapshot(wc)).tree, /Reload me/);
        assert.equal(await wc.executeJavaScript('!!document.getElementById("__asterdesk_ai_pointer")'), false);
        console.log('PASS browser refresh');
      } finally {
        await cdp.detach();
        pane.dispose();
        server.closeAllConnections();
        server.close();
      }
    }).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
  ` },
  outfile: entry, bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
});
const env = { ...process.env, ASTERDESK_WORK_PANEL_BACKEND: 'native' };
delete env.ELECTRON_RUN_AS_NODE;
const result = spawnSync(require('electron'), [entry], { env, encoding: 'utf8', timeout: 25000 });
if (result.error) throw result.error;
assert.equal(result.status, 0, result.stderr + result.stdout);
assert.match(result.stdout, /PASS browser refresh/);
console.log('PASS browser refresh');
