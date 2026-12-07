import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';

export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(check, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timeout: ${label} (${timeout}ms)`);
}

export async function connectCdp(url) {
  const ws = new WebSocket(url);
  const pending = new Map(), listeners = new Set();
  let next = 0;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error('CDP connection timeout')); }, 10_000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP socket error')); };
  });
  const fail = () => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('CDP closed')); }
    pending.clear();
  };
  ws.onclose = fail;
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id); clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    } else for (const listener of listeners) listener(message);
  };
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++next;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 20_000);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    },
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    close() { fail(); ws.close(); },
  };
}

export function browserExecutableCandidates(platform, environment) {
  if (platform === 'linux') return [
    ...(environment.CHROME_BIN ? [environment.CHROME_BIN] : []),
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
  ];
  return [
    win32.join(environment['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    win32.join(environment.PROGRAMFILES || 'C:\\Program Files', 'Microsoft/Edge/Application/msedge.exe'),
  ];
}

export async function edgeExecutable(explicit) {
  const candidates = explicit ? [explicit] : browserExecutableCandidates(process.platform, process.env);
  for (const candidate of candidates) { try { await access(candidate); return candidate; } catch {} }
  throw new Error('Local Chromium browser not found; install Edge/Chrome or use --edge <browser-path>');
}

export async function startEdge(executable, profile, { nonLocalhost = false } = {}) {
  const child = spawn(executable, [
    '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    ...(nonLocalhost ? ['--host-resolver-rules=MAP asterdesk-lan.test 127.0.0.1'] : []),
    '--disable-extensions', '--disable-default-apps', '--no-proxy-server', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let launchError, launchDiagnostics = '';
  child.stderr.on('data', chunk => { launchDiagnostics = (launchDiagnostics + chunk).slice(-4000); });
  child.on('error', error => { launchError = error; });
  let control;
  const stop = async () => {
    if (control) {
      try { await control.send('Browser.close'); } catch { /* Browser may close CDP before replying. */ }
      control.close();
    }
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    try { await until(() => child.exitCode !== null || child.signalCode !== null, 'owned Edge exit', 5000); return; } catch {}
    // PID-scoped tree only, never terminate Edge by image name or touch an existing profile.
    if (process.platform === 'win32') await new Promise((resolve, reject) => {
      const kill = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      kill.on('error', reject);
      kill.on('exit', resolve);
    });
    else child.kill('SIGKILL');
    await until(() => child.exitCode !== null || child.signalCode !== null, 'owned Edge termination', 5000);
  };
  try {
    const port = await until(async () => {
      if (launchError) throw launchError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Browser exited: ${child.signalCode ?? child.exitCode}`);
      try { return Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }, 'isolated Edge CDP port');
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    control = await connectCdp(version.webSocketDebuggerUrl);
    return { control, port, stop };
  } catch (error) {
    await stop();
    throw new Error(`Isolated browser ${executable}: ${error.message}${launchDiagnostics ? `\n${launchDiagnostics}` : ''}`, { cause: error });
  }
}

// Read lexical globals through page eval; never assume they are window properties.
export const snapshotExpression = `(() => {
  const state = document.querySelector('#settingsState');
  const retry = document.querySelector('#settingsRetry');
  const control = typeof connectionControl === 'undefined' ? null : connectionControl;
  return {
    state: state?.textContent || '', connected: Boolean(state?.classList.contains('ok')),
    retry: retry ? { hidden: retry.hidden, disabled: retry.disabled } : null,
    view: document.body?.dataset.view, draft: document.querySelector('#prompt')?.value || '',
    pairOpen: Boolean(document.querySelector('#pair')?.open),
    trace: window.__connectionTrace || [],
    control: control ? { attempt: control.attempt, promise: Boolean(control.promise), recovery: Boolean(control.recovery), blocked: control.blocked, generation: control.generation, state: control.state } : null,
    interfaces: { connect: typeof connect, resume: typeof resumeMobileConnection },
  };
})()`;

export async function newPage(edge, url, { beforeLoadScript = '' } = {}) {
  const { browserContextId } = await edge.control.send('Target.createBrowserContext');
  let cdp;
  const close = async () => {
    cdp?.close();
    await edge.control.send('Target.disposeBrowserContext', { browserContextId });
  };
  try {
    const { targetId } = await edge.control.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const targets = await (await fetch(`http://127.0.0.1:${edge.port}/json/list`)).json();
    cdp = await connectCdp(targets.find(target => target.id === targetId).webSocketDebuggerUrl);
    const errors = [];
    cdp.on(event => { if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.exception?.description || event.params.exceptionDetails.text); });
    await cdp.send('Runtime.enable'); await cdp.send('Page.enable'); await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `${beforeLoadScript}
      window.__connectionTrace=[];
      new MutationObserver(() => {
        const node=document.querySelector('#settingsState');
        const state=node?.textContent || '';
        const pair=Boolean(document.querySelector('#pair')?.open);
        const previous=window.__connectionTrace.at(-1);
        if(state && (!previous || previous.state!==state || previous.pair!==pair))
          window.__connectionTrace.push({state,pair,ms:Math.round(performance.now())});
      }).observe(document,{subtree:true,childList:true,attributes:true,characterData:true});
    ` });
    await cdp.send('Page.navigate', { url });
    await until(() => cdp.evaluate(`Boolean(document.querySelector('#settingsState'))`), 'mobile DOM');
    const reload = async () => {
      let loaded = false;
      const unsubscribe = cdp.on(event => { if (event.method === 'Page.loadEventFired') loaded = true; });
      try {
        await cdp.send('Page.reload', { ignoreCache: true });
        await until(() => loaded, 'new document load after reload');
      } finally { unsubscribe(); }
    };
    return { ...cdp, close, reload, errors, snapshot: () => cdp.evaluate(snapshotExpression) };
  } catch (error) { await close(); throw error; }
}
