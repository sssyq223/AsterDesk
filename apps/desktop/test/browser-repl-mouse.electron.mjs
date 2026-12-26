// Run with node test/browser-repl-mouse.electron.mjs. No model, network or desktop profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const requireHere = createRequire(import.meta.url);

async function launch() {
  const { build } = createRequire(requireHere.resolve('vite/package.json'))('esbuild');
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'browser-repl-mouse-'));
  const main = join(dir, 'main.mjs');
  const runtime = resolve(import.meta.dirname, '../../../packages/agent-runtime');
  console.log('Artifacts:', dir);
  try {
    await build({
      entryPoints: [import.meta.filename], bundle: true, platform: 'node', format: 'esm',
      outfile: main, external: ['electron'],
      banner: { js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);" },
    });
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(requireHere('electron'), [main, runtime], { env, windowsHide: true, stdio: 'inherit' });
    const timeout = setTimeout(() => child.kill(), 60_000);
    const [code, signal] = await once(child, 'close').finally(() => clearTimeout(timeout));
    assert.equal(code, 0, `Electron exited with ${code ?? signal}`);
  } finally {
    rmSync(join(dir, 'profile'), { recursive: true, force: true, maxRetries: 5 });
    rmSync(main, { force: true });
  }
}

const html = `<!doctype html><meta charset="utf-8"><title>Mouse fixture</title>
<style>
  body { margin:0; background:#f2f5fa; color:#22334a; font:18px system-ui; user-select:none; height:2400px }
  h1 { margin:0; padding:32px 60px; font-size:24px }
  button { position:absolute; left:60px; top:110px; width:240px; height:80px; border:0;
           border-radius:12px; background:#bad9ff; color:#172638; font:inherit; text-align:left; padding:24px }
  #track { position:absolute; left:60px; top:230px; width:440px; padding:20px;
           border-radius:12px; background:#dee6ef; text-align:center }
</style>
<h1>BrowserREPL / Mouse input</h1><button>Click</button><div id="track">Drag across this track</div>
<script>
  window.events = [];
  window.sawCursor = false;
  new MutationObserver(records => {
    if (records.some(r => [...r.addedNodes].some(n => n.id === '__asterdesk_ai_pointer'))) sawCursor = true;
  }).observe(document, { subtree:true, childList:true });
  for (const type of ['mousemove', 'mousedown', 'mouseup', 'click', 'wheel']) {
    addEventListener(type, e => events.push({type, trusted:e.isTrusted, x:e.clientX, y:e.clientY,
      buttons:e.buttons, deltaY:e.deltaY, target:e.target.tagName}), {passive:true});
  }
  document.querySelector('button').onclick = e => e.currentTarget.textContent = 'Clicked';
</script>`;

async function page(BrowserWindow, windows) {
  const win = new BrowserWindow({
    width: 720, height: 480, useContentSize: true, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, offscreen: true },
  });
  windows.push(win);
  win.setMenu(null);
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  return win.webContents;
}

function until(wc, condition) {
  return wc.executeJavaScript(`new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(${JSON.stringify('Timed out: ' + condition)}));
    }, 3000);
    function cleanup() {
      clearTimeout(timeout);
      observer.disconnect();
      removeEventListener('scroll', check);
    }
    function check() {
      if (${condition}) { cleanup(); resolve(true); }
    }
    observer.observe(document, { subtree: true, childList: true, attributes: true });
    addEventListener('scroll', check);
    check();
  })`);
}

const idle = `!document.querySelector('#__asterdesk_ai_pointer, #__asterdesk_ai_pointer_ripple')`;

async function captureClick(wc, isActive) {
  // Observe the live press in parallel, never extend the activity or alter its animation.
  await until(wc, `(() => {
    const cursor = document.querySelector('#__asterdesk_ai_pointer');
    const ripple = document.querySelector('#__asterdesk_ai_pointer_ripple');
    if (!cursor || !ripple || document.querySelector('button').textContent !== 'Clicked') return false;
    const tip = cursor.getBoundingClientRect();
    return Math.abs(tip.x - 200) < 2 && Math.abs(tip.y - 150) < 2 &&
      cursor.querySelector('path') && +getComputedStyle(cursor).opacity > 0 &&
      ripple.getBoundingClientRect().width > 0 && +getComputedStyle(ripple).opacity > 0;
  })()`);
  assert.ok(isActive(), 'click activity ended before capture');
  // A hidden window may return the previous compositor frame after a DOM mutation.
  // Only accept a frame with the actual dark pointer and white outline on the blue button.
  const frame = async () => {
    const image = await wc.capturePage();
    assert.ok(!image.isEmpty());
    const pixels = image.toBitmap();
    const { width, height } = image.getSize();
    const scale = width / 720;
    let dark = 0;
    let white = 0;
    for (let y = Math.floor(149 * scale); y < Math.min(height, 176 * scale); y++) {
      for (let x = Math.floor(199 * scale); x < Math.min(width, 226 * scale); x++) {
        const i = 4 * (y * width + x);
        const channels = pixels.subarray(i, i + 3);
        if (channels.every(c => c < 70)) dark++;
        if (channels.every(c => c > 240)) white++;
      }
    }
    return dark >= 10 && white >= 5 ? image : null;
  };
  let image = await frame();
  while (!image && isActive()) image = await frame();
  assert.ok(image, 'no painted cursor in the live button capture');
  const path = join(import.meta.dirname, 'browser-repl-click.png');
  writeFileSync(path, image.toPNG());
  console.log('Live click:', path);
}

async function exercise(tab, other, tool, isActive) {
  let sequence = 0;
  const run = code => tool.execute(`cell-${++sequence}`, { code, timeoutMs: 10000 }, new AbortController().signal);
  async function cell(code) {
    const result = await run(code);
    assert.equal(result.details.status, 'completed', result.content[0].text);
    assert.deepEqual(result.details.calls.map(c => [c.action, c.status]), [['mouse', 'ok']]);
    await until(tab, "!!document.querySelector('#__asterdesk_ai_pointer')");
    return result.content[0].text;
  }
  const capabilities = await run('await tab.capabilities();');
  assert.equal(capabilities.details.status, 'completed', capabilities.content[0].text);
  assert.match(capabilities.content[0].text, /native-background/);
  await until(tab, "!!document.querySelector('#__asterdesk_ai_pointer')");
  const takeEvents = () => tab.executeJavaScript('events.splice(0)');
  await cell(`let x = 180; const y = 150; const click = (offset => () => tab.mouse.click(x + offset, y))(10);
              await tab.mouse.move(x, y);`);
  assert.ok((await takeEvents()).some(e => e.type === 'mousemove' && e.trusted && e.x === 180 && e.y === 150));
  const [, output] = await Promise.all([captureClick(tab, isActive), cell('x += 10; await click(); x;')]);
  assert.match(output, /^190\b/);
  const clicks = (await takeEvents()).filter(e => e.type === 'click');
  assert.equal(clicks.length, 1);
  assert.deepEqual([clicks[0].trusted, clicks[0].target, clicks[0].x, clicks[0].y], [true, 'BUTTON', 200, 150]);
  console.log('PASS retained variables and closure, trusted move and click, live cursor/ripple and between-cell presence');

  await cell('await tab.mouse.drag(100, 260, 420, 260, 8);');
  const drag = await takeEvents();
  const down = drag.findIndex(e => e.type === 'mousedown');
  const up = drag.findIndex(e => e.type === 'mouseup');
  assert.ok(down >= 0 && up > down, JSON.stringify(drag));
  const path = drag.slice(down, up + 1);
  assert.ok(path.every(e => e.trusted && e.y === 260));
  assert.deepEqual([path[0].x, path[0].buttons, path.at(-1).x, path.at(-1).buttons], [100, 1, 420, 0]);
  // Chromium may coalesce motion events, but the page must see distinct held positions.
  const held = path.slice(1, -1);
  assert.ok(held.length >= 2 && held.every((e, i) => e.type === 'mousemove' && e.buttons === 1 && e.x > path[i].x), JSON.stringify(path));
  console.log('PASS trusted multi-step drag with left button held and released');

  await cell('await tab.mouse.scroll(300, 320, 240);');
  await until(tab, 'scrollY > 0');
  assert.ok((await takeEvents()).some(e => e.trusted && e.type === 'wheel' && e.deltaY > 0 && e.x === 300 && e.y === 320));
  const rejected = await run('await tab.mouse.click(900, 150);');
  assert.equal(rejected.details.status, 'failed', rejected.content[0].text);
  assert.equal(rejected.details.calls[0]?.status, 'error');
  assert.match(rejected.content[0].text, /bounds|viewport|outside/i);
  await until(tab, "!!document.querySelector('#__asterdesk_ai_pointer')");
  assert.deepEqual((await takeEvents()).filter(e => e.type !== 'mousemove'), []);
  assert.deepEqual(await other.executeJavaScript('({events, scrollY, sawCursor})'), { events: [], scrollY: 0, sawCursor: false });
  console.log('PASS trusted wheel and real scrolling, viewport rejection, inactive page isolation');
}

async function electronMain() {
  const { app, BrowserWindow } = requireHere('electron');
  app.setPath('userData', join(import.meta.dirname, 'profile'));
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  const windows = [];
  let sandbox, cdp, plugin;
  try {
    await app.whenReady();
    const { BrowserCdp } = await import('../electron/main/browser-cdp.ts');
    const { BrowserActivity } = await import('../electron/main/browser-activity.ts');
    const { BrowserReplSandbox } = await import('../../../packages/agent-runtime/src/browser-repl/sandbox.ts');
    const { BROWSER_PLUGIN_TOOL_NAME, createBrowserReplTool } = await import('../../../packages/agent-runtime/src/browser-repl/tool.ts');
    const runtime = process.argv.at(-1);
    sandbox = new BrowserReplSandbox({ assets: {
      workerUrl: pathToFileURL(join(runtime, 'scripts/browser-repl-worker.mjs')),
      wasmPath: createRequire(join(runtime, 'package.json')).resolve('quickjs-wasi/quickjs.wasm'),
    } });
    const tab = await page(BrowserWindow, windows);
    const other = await page(BrowserWindow, windows);
    cdp = new BrowserCdp(undefined, () => false, () => true, () => false);
    const activity = new BrowserActivity();
    let active = false;
    let browser;
    // The fixture supplies only the plugin transport and a single authorized session.
    globalThis.pi = {
      agent: {
        registerTool(definition) {
          assert.equal(definition.name, 'Browser');
          browser = {
            name: BROWSER_PLUGIN_TOOL_NAME, parameters: definition.schema, description: definition.description,
            execute: (id, args, signal) => activity.run({ sessionId: 'A', turnId: 'repl', signal }, async () => {
              const value = await definition.execute(args);
              return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
            }),
          };
        },
        unregisterTool() { browser = undefined; },
      },
      browser: {
        getState: () => ({ url: tab.getURL(), title: tab.getTitle() }),
        snapshot: () => cdp.snapshot(tab),
        automation(args) {
          activity.touch(tab.id, value => { active = value; cdp.setAgentActive(tab, value); });
          return cdp.automation(tab, args, activity.guard());
        },
      },
    };
    plugin = await import('../resources/plugins/pi.browser/main.js');
    await plugin.onLoad();
    const tool = createBrowserReplTool({
      sandbox, browser: () => browser, allowed: () => true,
      context: () => ({ systemPrompt: '', messages: [], tools: [browser] }),
      model: () => ({ id: 'offline', api: 'openai-responses', provider: 'offline' }),
      before: async () => undefined, after: async () => undefined,
    });
    await exercise(tab, other, tool, () => active);
    activity.clear('A', 'repl');
    await until(tab, idle);
    assert.equal(active, false);
    assert.equal(cdp.isAttached(tab), true);
    // Abort after Chromium receives the press, not after an arbitrary timeout.
    await tab.executeJavaScript(`scrollTo(0, 0); events.length = 0; document.querySelector('button').textContent = 'Ready';`);
    await until(tab, 'scrollY === 0');
    const stop = new AbortController();
    const held = tab.executeJavaScript(`new Promise(resolve => {
      addEventListener('mousedown', () => resolve(true), { once: true });
    })`);
    const cancelled = activity.run({ sessionId: 'A', turnId: 'stop', signal: stop.signal }, async () => {
      activity.touch(tab.id, value => cdp.setAgentActive(tab, value));
      return cdp.automation(tab, {
        action: 'mouse', gesture: 'drag', x: 200, y: 150, toX: 420, toY: 260, steps: 32,
      }, activity.guard());
    });
    await held;
    stop.abort(new Error('Stop gesture'));
    await assert.rejects(cancelled, /Stop gesture/);
    await until(tab, idle);
    const interrupted = await tab.executeJavaScript('events.slice()');
    assert.ok(interrupted.some(e => e.type === 'mousedown' && e.target === 'BUTTON'));
    const release = interrupted.find(e => e.type === 'mouseup');
    assert.ok(release?.trusted && release.buttons === 0 && release.x < 0, JSON.stringify(interrupted));
    assert.equal(await tab.executeJavaScript("document.querySelector('button').textContent"), 'Ready');
    assert.ok(!interrupted.some(e => e.type === 'click' && e.target === 'BUTTON'));
    console.log('PASS interrupt after real press, release without completing the drag');
  } finally {
    await sandbox?.dispose();
    await plugin?.onUnload();
    delete globalThis.pi;
    await cdp?.detach();
    for (const win of windows) if (!win.isDestroyed()) win.destroy();
  }
}

if (process.versions.electron) {
  const { app } = requireHere('electron');
  electronMain().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else {
  await launch();
}
