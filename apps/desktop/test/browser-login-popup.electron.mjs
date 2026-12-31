// Opt-in real Electron test. No remote providers, credentials or external launches.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
const desktop = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'browser-login-'));
const base = { bundle: true, absWorkingDir: desktop, logLevel: 'silent' };
const node = { ...base, platform: 'node', format: 'cjs', external: ['electron'] };
await build({ ...node, entryPoints: ['electron/preload/index.ts'], outfile: join(root, 'preload/index.cjs') });
await build({ ...base, entryPoints: ['src/components/workpanel/WorkPanelGuestHost.tsx'], outfile: join(root, 'renderer.js'), platform: 'browser', format: 'iife', globalName: 'GuestTest' });
writeFileSync(join(root, 'host.html'), '<!doctype html><body><script src="renderer.js"></script><script>GuestTest.startWorkPanelGuestHost()</script>');
const page = `<!doctype html><body style="margin:0"><button style="width:200px;height:100px">Login</button><script>
window.attempt = () => window.open('/login', '_blank', 'width=420,height=500');
window.clicked = new Promise(resolve => document.querySelector('button').onclick = () => {
  window.child = attempt(); resolve(Boolean(child));
});
window.reply = new Promise(resolve => addEventListener('message', e => {
  if (e.origin === location.origin && e.source === window.child) resolve(e.data);
}));
</script>`;
const main = `
import { app, BrowserWindow, shell } from 'electron';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { BrowserPane } from './electron/main/browser-view';
import { workPanelSurfaces } from './electron/main/work-panel-surface';
const root = ${JSON.stringify(root)};
const profile = join(root, process.env.ASTERDESK_WORK_PANEL_BACKEND);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const external = [];
shell.openExternal = async url => { external.push(url); };
app.on('web-contents-created', (_event, wc) => {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-attach-webview', (event, prefs, params) => {
    if (!workPanelSurfaces.authorize(wc, prefs, params)) event.preventDefault();
  });
});
const servers = [];
function finish(error) {
  if (error) console.error(error.stack);
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.destroy();
  app.exit(error ? 1 : 0);
}
setTimeout(() => finish(new Error('Login integration timed out')), 30000).unref();
app.whenReady().then(async () => {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/login') return res.writeHead(302, { Location: 'http://127.0.0.1:' + provider.address().port + '/authorize' }).end();
    res.end(req.url === '/callback' ? '<!doctype html><title>Callback</title>' : ${JSON.stringify(page)});
  });
  let authorizations = 0;
  const provider = createServer((req, res) => {
    if (req.url !== '/authorize') return res.writeHead(404).end();
    authorizations++;
    res.writeHead(302, { Location: url + '/callback' }).end();
  });
  servers.push(server, provider);
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const win = new BrowserWindow({ width: 800, height: 640, webPreferences: {
    preload: join(root, 'preload/index.cjs'), webviewTag: true, sandbox: true, contextIsolation: true,
  } });
  const pane = new BrowserPane(() => {});
  pane.setWindow(win);
  await win.loadFile(join(root, 'host.html'));
  win.show(); win.focus();
  const owner = { sessionId: 'A', tabId: 'one' };
  pane.setTabId('one', owner);
  pane.setBounds({ x: 0, y: 0, width: 680, height: 450 });
  pane.setVisible(true);
  await pane.navigateAndWait(url + '/', [], 8000, 'one');
  const guest = pane.getWebContents();
  assert.ok(guest);
  const run = script => guest.executeJavaScript(script);
  assert.equal(await run("Boolean(window.open('/normal','_blank'))"), false);
  assert.deepEqual(external, [url + '/normal']);
  assert.equal(await run('Boolean(attempt())'), false, 'no input');
  const login = async () => {
    guest.focus();
    await run('new Promise(resolve => requestAnimationFrame(() => resolve(true)))');
    const result = run('clicked');
    let popup;
    guest.once('did-create-window', child => { popup = child; });
    for (const type of ['mouseDown', 'mouseUp']) guest.sendInputEvent({ type, x: 50, y: 30, button: 'left', clickCount: 1 });
    assert.equal(await result, true, 'login must return a real window handle');
    assert.ok(popup && !popup.isDestroyed());
    const child = popup.webContents;
    if (child.getURL() !== url + '/callback' || child.isLoading()) await once(child, 'did-finish-load');
    assert.equal(child.getURL(), url + '/callback');
    assert.equal(child.session, guest.session);
    assert.equal(popup.getParentWindow(), win);
    assert.equal(await child.executeJavaScript('!window.require && !window.process && !window.piDesktop && !window.pluginBridge'), true);
    assert.equal(await child.executeJavaScript("Boolean(window.open('/nested','_blank','width=300'))"), false);
    assert.equal(await run('Boolean(attempt())'), false, 'one popup only');
    return popup;
  };
  const popup = await login();
  assert.equal(authorizations, 1);
  const closed = once(popup, 'closed');
  await popup.webContents.executeJavaScript("opener.postMessage('signed-in',location.origin)");
  assert.equal(await run('reply'), 'signed-in');
  await run('child.close()');
  await closed;
  assert.equal(await run('child.closed && !attempt()'), true, 'consumed activation');
  for (const reason of ['hide', 'switch', 'owner', 'navigate', 'dispose']) {
    await pane.navigateAndWait(url + '/' + reason, [], 8000, 'one');
    const current = await login();
    const gone = once(current, 'closed');
    if (reason === 'hide') pane.setVisible(false);
    if (reason === 'switch') pane.setTabId('two', { ...owner, tabId: 'two' });
    if (reason === 'owner') pane.setTabId('one', { ...owner, sessionId: 'B' });
    if (reason === 'navigate') await guest.loadURL(url + '/new');
    if (reason === 'dispose') pane.disposeTab('one');
    await gone;
    if (reason === 'hide' || reason === 'switch' || reason === 'owner') {
      assert.equal(await run('Boolean(attempt())'), false);
      pane.setTabId('one', owner);
      pane.setVisible(true);
    }
  }
  pane.dispose();
  console.log('LOGIN_OK', process.env.ASTERDESK_WORK_PANEL_BACKEND);
  finish();
}).catch(finish);`;
await build({ ...node, stdin: { contents: main, resolveDir: desktop, loader: 'ts' }, outfile: join(root, 'main/main.cjs') });
for (const backend of ['native', 'webview']) {
  mkdirSync(join(root, backend));
  const env = { ...process.env, ASTERDESK_WORK_PANEL_BACKEND: backend };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [join(root, 'main/main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { output = (output + chunk).slice(-8192); });
  }
  const watchdog = setTimeout(() => child.kill(), 45000);
  try {
    const [code, signal] = await once(child, 'exit');
    assert.equal(code, 0, backend + ': ' + (signal || '') + output);
    assert.ok(output.includes('LOGIN_OK ' + backend), output);
    console.log('LOGIN_OK', backend);
  } finally {
    clearTimeout(watchdog);
  }
}
