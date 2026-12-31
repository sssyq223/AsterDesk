import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { build } from 'vite';
import WebSocket from 'ws';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

// Real Sidebar, Composer, store and renderer API. Only preload is synthetic.
const fixture = String.raw`
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { en } from '@asterdesk/i18n/locales/en';
import { IPC } from '@asterdesk/shared';
import { Sidebar } from '/src/components/Sidebar';
import { Composer } from '/src/components/Composer';
import { useAppStore, materializeDraftSession } from '/src/stores/app-store';
import { syncAssistantSessionIds } from '/src/lib/assistant-presentation';
import '/src/styles/base.css';
import '/src/styles/chrome.css';
import '/src/features/experts/experts.css';

const binding = { pluginId: 'sample-plugin', expertId: 'reviewer', boundVersion: '1.0.0' };
const expert = { binding, label: 'Review expert', description: 'LongDescription'.repeat(24) };
const projectPath = 'D:/sample';
const session = (id, source = 'desktop') => ({
  id, title: id, source, projectPath, mode: 'agent', messageCount: 0, providerId: 'fixture', modelId: 'test',
  createdAt: '2026-12-18T00:00:00Z', updatedAt: '2026-12-18T00:00:00Z',
});
const initial = session('ordinary');
const existing = session('existing');
const active = () => useAppStore.getState().activeSessionId;
const set = state => flushSync(() => useAppStore.setState(state));
const select = s => set({ activeSessionId: s.id, sessions: [s] });
const calls = [], creates = [], listeners = new Set();
const refresh = () => { for (const listener of listeners) listener({}); };
const ok = data => ({ ok: true, data });
const failed = { ok: false, error: { message: 'host RPC capacity is exhausted', code: 'HOST_OVERLOADED' } };
let list = () => ok({ experts: [] });
let plainResolution = () => ok({ status: 'unbound' });
let resolution = () => ok({ status: 'exact', binding, latestVersion: binding.boundVersion });
let holdCreate;
const channels = IPC.invoke;
window.piDesktop = {
  platform: 'win32', channels: IPC,
  on(channel, listener) {
    if (channel === IPC.event.pluginChanged) listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async invoke(channel, input) {
    if (channel === channels.sessionExpertsList) {
      calls.push(input.projectPath);
      return list(input);
    }
    if (channel === channels.sessionExpertResolve) {
      calls.push(input.sessionId);
      return ['ordinary', 'plain'].includes(input.sessionId) ? plainResolution() : resolution(input);
    }
    if (channel === channels.sessionExpertCreate || channel === channels.sessionCreate) {
      creates.push({ channel, input });
      const created = session(channel === channels.sessionCreate ? 'plain' : 'bound');
      created.mode = input.mode;
      created.updatedAt = '2026-12-19T00:00:0' + creates.length + 'Z';
      if (holdCreate && channel === channels.sessionExpertCreate) await holdCreate;
      return ok({ session: created });
    }
    if (channel === channels.assistantSnapshot) return ok({ primarySessionId: 'assistant', sessions: [{ sessionId: 'assistant' }], registrations: [], reports: [] });
    return ok({});
  },
};
function typeDraft() {
  const editor = document.querySelector('.composer-input');
  editor.focus();
  editor.textContent = 'test message';
  editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'test message' }));
}
const query = selector => document.querySelector(selector);
const trigger = () => query('.expert-trigger');
const menu = () => query('.expert-picker.is-open');
const option = () => menu()?.querySelector('button');
const identity = () => query('.session-expert');
const check = (ok, message) => { if (!ok) throw Error(message); };
const frame = () => new Promise(requestAnimationFrame);
async function until(predicate) {
  const deadline = performance.now() + 5000;
  while (!predicate()) {
    if (performance.now() > deadline) throw Error('Timeout: ' + predicate + ' ' + document.body.innerText.slice(-500));
    await frame();
  }
}
let plainRequest;
const newPlain = () => { plainRequest = useAppStore.getState().newSession({ projectPath }); };
const app = createRoot(query('#root'));
window.start = async () => {
  await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } } });
  syncAssistantSessionIds({ primarySessionId: 'assistant', sessions: [{ sessionId: 'assistant' }] });
  set({ sessions: [initial], activeSessionId: initial.id, activeProjectPath: projectPath,
    providers: [{ id: 'fixture', name: 'Test', enabled: true, authKind: 'none', models: [{ id: 'test', name: 'test' }] }],
    workspace: { path: projectPath, name: 'sample' }, page: 'chat', settings: { language: 'en', defaultMode: 'plan' } });
  flushSync(() => app.render(<><Sidebar collapsed={false} sidebarWidth={240} onNewTask={newPlain} /><Composer /></>));
  await until(() => calls.includes(projectPath) && calls.includes('ordinary'));
  await frame();
  check(!trigger() && !identity(), 'Empty catalog adds no permanent control');
  list = () => failed;
  plainResolution = () => failed;
  const beforeFailure = calls.length;
  refresh();
  await until(() => calls.length >= beforeFailure + 2);
  await frame();
  check(!trigger(), 'Catalog overload cannot introduce an expert picker');
  check(!identity(), 'Ordinary chat overload cannot introduce an expert identity or error');
  select(session('plain'));
  await until(() => calls.includes('plain'));
  await frame();
  check(!identity(), 'A failed first resolution cannot invent an expert binding');
  select(initial);
  typeDraft();
  await until(() => !query('.send-btn').disabled);
  list = () => ok({ experts: [expert] });
  plainResolution = () => ok({ status: 'unbound' });
  window.dispatchEvent(new Event('focus'));
  await until(trigger);
  await frame();
  check(!identity(), 'Recovered ordinary chat stays free of expert notices');
  list = () => failed;
  refresh();
  trigger().click();
  await until(() => menu()?.querySelector('[role="alert"]'));
  check(option().textContent === en.common.retry, 'List failure offers retry');
  list = () => ok({ experts: [expert] });
  option().click();
  await until(() => option()?.textContent.includes(expert.label));
  check(menu().scrollWidth <= menu().clientWidth && menu().getBoundingClientRect().right <= innerWidth,
    'Long metadata fits narrow viewport');
  trigger().focus();
};
window.opened = () => until(() => option() && document.activeElement === option());
window.menuClosed = () => until(() => !menu() && document.activeElement === trigger());
window.verify = async () => {
  await until(() => active() === 'bound' && identity());
  const first = creates[0];
  check(first.channel === channels.sessionExpertCreate && first.input.projectPath === projectPath &&
    first.input.mode === 'plan' && JSON.stringify(first.input.binding) === JSON.stringify(binding), 'Binding, default mode and scope');
  check(useAppStore.getState().sessions.some(s => s.id === 'ordinary' && s.mode === 'agent'), 'Original session untouched');
  typeDraft();
  await until(() => !query('.send-btn').disabled);
  check(identity().textContent.includes('reviewer') && identity().textContent.includes('1.0.0') &&
    identity().textContent.includes('sample-plugin'), 'Exact identity');
  query('.sidebar-chat-entry .sidebar-primary-action').click();
  await plainRequest;
  await until(() => active() === 'plain' && !identity());
  check(creates.length === 2 && creates[1].channel === channels.sessionCreate && !('binding' in creates[1].input),
    'Plain new chat never reuses an empty bound session');
  query('.sidebar-chat-entry .sidebar-primary-action').click();
  await plainRequest;
  check(creates.length === 2 && active() === 'plain', 'Ordinary empty chat remains reusable');
  resolution = () => ok({ status: 'upgraded', binding, latestVersion: '2.0.0' });
  select(existing);
  await until(() => identity()?.textContent.includes('2.0.0'));
  typeDraft();
  await frame();
  check(query('.send-btn').disabled, 'Upgraded expert blocks submission');
  query('.composer-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await until(() => useAppStore.getState().toasts.some(item => item.message.includes('2.0.0')));
  check(identity().textContent.includes('1.0.0'), 'Upgrade preserves pinned version');
  resolution = () => ok({ status: 'unavailable', binding, reason: 'plugin_disabled' });
  refresh();
  await until(() => identity()?.textContent.includes(en.nav.expertUnavailable) && query('.send-btn').disabled);
  resolution = () => failed;
  refresh();
  await until(() => identity()?.querySelector('button'));
  check(identity().textContent.includes('reviewer') && identity().textContent.includes('1.0.0') &&
    identity().textContent.includes(en.nav.expertLoadFailed), 'Bound expert retains identity and retry after overload');
  let release;
  resolution = () => new Promise(resolve => { release = resolve; });
  identity().querySelector('button').click();
  await until(() => release);
  select(initial);
  release(ok({ status: 'upgraded', binding, latestVersion: '3.0.0' }));
  await frame();
  typeDraft();
  await until(() => !query('.send-btn').disabled);
  check(!identity(), 'Old resolution cannot block a different session');
  let oldList;
  list = () => new Promise(resolve => { oldList = resolve; });
  set({ activeProjectPath: 'D:/other' });
  await until(() => oldList);
  list = () => ok({ experts: [expert] });
  set({ activeProjectPath: projectPath });
  await until(trigger);
  oldList(ok({ experts: [] }));
  await frame();
  check(trigger() && calls.includes('D:/other'), 'Old catalog cannot replace current project');
  const before = calls.length;
  for (const item of [session('remote:h:s', 'remote'), session('native', 'pi-native'), session('assistant')]) {
    select(item);
    await frame();
    check(!trigger() && !identity() && calls.length === before, 'No expert IPC for ' + item.id);
  }
  window.piDesktop.platform = 'web';
  select(initial);
  await frame();
  check(!trigger() && calls.length === before, 'Desktop only');
  window.piDesktop.platform = 'win32';
  select({ ...initial, messageCount: 1 });
  await until(trigger);
  let releaseCreate;
  holdCreate = new Promise(resolve => { releaseCreate = resolve; });
  trigger().click();
  await until(option);
  option().click();
  await until(() => creates.length === 3);
  const pendingDraft = materializeDraftSession();
  await useAppStore.getState().newSession({ projectPath });
  releaseCreate();
  await until(() => useAppStore.getState().sessions.some(s => s.id === 'bound'));
  check(await pendingDraft === null, 'Superseded draft cannot target a different chat');
  check(active() === 'plain', 'Late expert creation does not steal ordinary navigation');
  app.unmount();
};
`;

test('desktop expert selection, session identity, isolation and plain new chat', {
  skip: !existsSync(browser), timeout: 120000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'expert-picker-'));
  let child, socket, browserClosed;
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, fixture);
    const bundle = await build({
      configFile: false, root, logLevel: 'silent', esbuild: { jsx: 'automatic' },
      resolve: { dedupe: ['react', 'react-dom', 'react-i18next', 'i18next', '@asterdesk/shared', '@asterdesk/i18n'] },
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
      build: { write: false, minify: false, lib: { entry, name: 'ExpertPickerTest', formats: ['iife'] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === 'chunk').code;
    const css = output.filter(item => item.fileName.endsWith('.css')).map(item => item.source).join('');
    const page = join(dir, 'test.html');
    writeFileSync(page, '<!doctype html><meta charset="utf-8"><div id="root"></div><style>' + css +
      '</style><script>window.onerror=message=>window.failure=message;</script><script>' +
      script.replaceAll('</script', '<\\/script') + '</script>');
    child = spawn(browser, ['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-port=0',`--user-data-dir=${join(dir,'profile')}`,'about:blank'], {stdio:['ignore','ignore','pipe']});
    browserClosed = new Promise(resolve => child.once('close',resolve));
    const endpoint = await new Promise((resolve,reject) => {
      let stderr='';child.stderr.on('data',data=>{stderr+=data;const match=stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);if(match)resolve(match[1])});
      child.once('error',reject);child.once('exit',code=>reject(Error('Browser exited '+code+': '+stderr)));
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject)});
    let id=0;const pending=new Map();
    socket.on('message',raw=>{const msg=JSON.parse(raw);if(msg.id){const item=pending.get(msg.id);if(!item)return;pending.delete(msg.id);msg.error?item.reject(msg.error):item.resolve(msg.result)}});
    const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{pending.set(++id,{resolve,reject});socket.send(JSON.stringify({id,method,params,sessionId}))});
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    await send('Page.enable',{},sessionId);
    const loaded=new Promise(resolve=>{const listener=raw=>{const msg=JSON.parse(raw);if(msg.method==='Page.loadEventFired'&&msg.sessionId===sessionId){socket.off('message',listener);resolve()}};socket.on('message',listener)});
    await send('Page.navigate',{url:pathToFileURL(page).href},sessionId);await loaded;
    const run = async expression => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
      return result.result.value;
    };
    const key = async (name, code) => {
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, text: type === 'keyDown' && name === 'Enter' ? '\r' : '' }, sessionId);
      }
    };
    await send('Emulation.setDeviceMetricsOverride', { width: 300, height: 480, deviceScaleFactor: 1, mobile: false }, sessionId);
    assert.equal(await run('window.failure'), undefined);
    await run('start()');
    await key('Escape', 27);
    await run('menuClosed()');
    await key('Enter', 13);
    await run('opened()');
    await key('Enter', 13);
    await run('verify()');
    assert.equal(await run('window.failure'), undefined);
  } finally {
    await closeFixtureBrowser(child, socket, browserClosed);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
