import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const source = path => JSON.stringify(join(root, path).replaceAll("\\", "/"));
const dependency = name => JSON.stringify(require.resolve(name).replaceAll("\\", "/"));

test("composer themes follow live occupancy and plugin actions require an explicit, unchanged local draft", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "host-composer-transforms-"));
  try {
    const entry = join(dir, "entry.jsx");
    writeFileSync(entry, `
import { createRoot } from ${dependency("react-dom/client")};
import { flushSync } from ${dependency("react-dom")};
import { createInstance } from ${dependency("i18next")};
import { I18nextProvider } from ${dependency("react-i18next")};
import { IPC } from ${source("../../packages/shared/dist/index.js")};
import ${source("src/styles/globals.css")};
import { en } from ${source("../../packages/i18n/src/locales/en/index.ts")};
import { zhCN } from ${source("../../packages/i18n/src/locales/zh-CN/index.ts")};
import { useAppStore } from ${source("src/stores/app-store.ts")};
import { Composer } from ${source("src/components/Composer.tsx")};
import { readEditorValue } from ${source("src/features/chat/composer/editor.ts")};
` + String.raw`
const check = (ok, reason) => { if (!ok) throw Error(reason); };
const get = selector => document.querySelector(selector);
const state = useAppStore.getState;
const update = patch => flushSync(() => useAppStore.setState(patch));
const root = createRoot(get('#root'));
const i18n = createInstance();
const calls = [], sends = [];
const turn = () => new Promise(resolve => setTimeout(resolve, 0));
const until = async (predicate, reason) => {
  get('#result').textContent = 'Waiting for ' + reason;
  for (let step = 0; step < 150; step++) {
    if (predicate()) return;
    await turn();
  }
  throw Error(reason);
};
window.piDesktop = {
  platform: 'win32',
  on: () => () => {},
  invoke(channel, input) {
    if (channel === IPC.invoke.pluginComposerTransform) return new Promise(resolve => calls.push({ input, resolve }));
    if (channel === IPC.invoke.pluginComposerActiveSession) return Promise.resolve({ ok: true });
    return Promise.resolve({ ok: false, error: { message: 'No live IPC' } });
  },
};
const action = { pluginId: 'fixture.transform', runtimeId: 'runtime', id: 'polish', title: '<b>Polish</b>', undoTitle: 'Restore original' };
const plugin = { id: action.pluginId, name: 'Writer', enabled: true, status: 'ready', permissions: ['composer.transform'],
  scope: { mode: 'projects', projects: ['D:/one'] }, composerTransforms: [action, { ...action, id: 'long', title: 'X'.repeat(180), undoTitle: undefined }] };
const session = { id: 'a', projectPath: 'D:/one/sub', providerId: 'provider', modelId: 'model', mode: 'agent' };
const active = { activeSessionId: 'a', retainedSessionIds: ['a'], sessions: [session], plugins: [plugin],
  workspace: { path: session.projectPath }, selectingSessionId: undefined };
const editor = () => get('.composer-input');
const text = () => readEditorValue(editor());
const button = () => get('.composer-transform-trigger button');
const undo = () => get('.composer-transform-undo');
const click = target => flushSync(() => target.click());
function input(value) {
  editor().textContent = value;
  editor().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
}
const type = value => flushSync(() => input(value));
const compose = type => flushSync(() => editor().dispatchEvent(new CompositionEvent(type, { bubbles: true })));
const ok = data => ({ ok: true, data });
function start(index = 0) {
  check(!button()?.disabled && !calls.length, 'action available without passive IPC');
  click(button());
  const menu = get('.composer-transform-menu');
  const item = menu.querySelectorAll('button')[index];
  check(!calls.length && item.textContent.includes(plugin.name) && item.textContent.includes(plugin.id), 'identified before disclosure');
  check(item.textContent.includes(plugin.composerTransforms[index].title) && !item.querySelector('b'), 'literal localized label');
  check(menu.scrollWidth <= menu.clientWidth + 1, 'long titles wrap');
  flushSync(() => { item.click(); item.click(); });
  check(calls.length === 1 && button().disabled && button().getAttribute('aria-busy') === 'true', 'one pending request');
  return calls.shift();
}
async function apply(value, index) {
  const request = start(index);
  request.resolve(ok(value));
  await until(() => undo() && !button().disabled, 'editable result with undo');
  return request.input;
}
const attach = () => update({ composerPrefill: { sessionId: 'a', text: '  Draft\ue000! ',
  fileReferences: [{ token: '\ue000', path: 'D:/one/sub/private.txt', name: 'private.txt', kind: 'file' }] } });
function exerciseThemeOccupancy() {
  const key = '--pi-context-used-ratio';
  const read = () => getComputedStyle(get('.composer-shell')).getPropertyValue(key).trim();
  const show = contextTokens => update({ agentStatuses: { a: {
    sessionId: 'a', modelId: 'model', isRunning: true, contextUsageState: 'actual', contextWindow: 100000, contextTokens,
  } } });
  const settings = state().settings;
  check(!read(), 'unknown usage is absent');
  show(0);
  check(read() === '0', 'known zero survives');
  show(46000);
  check(read() === '0.46' && !getComputedStyle(document.documentElement).getPropertyValue(key), 'scoped usage');
  update({ settings: { ...settings, contextUsageDisplay: 'remaining' } });
  check(get('.context-inspector-ring-value')?.textContent === '54%' && read() === '0.46', 'remaining display does not invert theme');
  show(9000);
  check(read() === '0.09', 'a smaller confirmed occupancy shrinks the effect');
  update({ sessions: [{ ...session, id: 'b' }], activeSessionId: 'b', retainedSessionIds: ['b'] });
  check(!read(), 'a new session never inherits the last percentage');
  update({ ...active, plugins: [], settings, agentStatuses: {} });
}
async function exercise() {
  await i18n.init({ lng: 'en', resources: { en: { translation: en }, 'zh-CN': { translation: zhCN } } });
  update({ ...active, ready: true, page: 'chat', plugins: [],
    providers: [{ id: 'provider', name: 'Fixture', models: [], enabled: true, authKind: 'none' }],
    sessionHistory: { a: { messageStart: 0, hasMoreBefore: false } },
    sendPrompt: async content => { sends.push(content); return true; } });
  flushSync(() => root.render(<I18nextProvider i18n={i18n}><Composer assistantPresentation={false} /></I18nextProvider>));
  exerciseThemeOccupancy();
  check(!button(), 'no actions by default');
  for (const patch of [{ enabled: false }, { status: 'error' }, { composerTransforms: [{ ...action, pluginId: 'wrong' }] },
    { scope: { mode: 'projects', projects: ['D:/other'] } }]) {
    update({ plugins: [{ ...plugin, ...patch }] });
    check(!button(), 'inactive catalog');
  }
  for (const patch of [{ source: 'pi-native' }, { source: 'remote' }, { projectPath: undefined }, { projectPath: 'D:/two' }]) {
    update({ sessions: [{ ...session, ...patch }], plugins: [plugin] });
    check(!button(), 'invalid session');
  }
  update(active);
  type(' ');
  check(button().disabled, 'empty draft');
  type('😀'.repeat(50000));
  check(!button().disabled, '100000 code units');
  type('😀'.repeat(50000) + '!');
  check(button().disabled, 'over length');
  attach();
  await until(() => text().includes('\ue000'), 'attachment prefill');
  const payload = await apply('Polished!');
  check(Object.keys(payload).sort().join() === 'id,modelKey,pluginId,runtimeId,sessionId,text' &&
    payload.id === action.id && payload.pluginId === plugin.id && payload.runtimeId === action.runtimeId &&
    payload.modelKey === 'provider/model' && payload.sessionId === 'a' && payload.text === '  Draft! ', 'text-only IPC');
  check(text().replace('\ue000', '') === 'Polished!' && get('.composer-chip') && !sends.length, 'chips retained without sending');
  check(undo().getAttribute('aria-label').includes(action.undoTitle), 'plugin undo label');
  check(get('.composer-toolbar').scrollWidth <= get('.composer-toolbar').clientWidth + 1, 'narrow toolbar');
  click(undo());
  check(!undo() && text() === '  Draft\ue000! ' && get('.composer-chip'), 'undo exact original with chip');
  type('Original');
  await i18n.changeLanguage('zh-CN');
  await until(() => button().getAttribute('aria-label') === zhCN.chat.transformMenu, 'localized trigger');
  await apply('Edited', 1);
  check(undo().getAttribute('aria-label').includes(zhCN.chat.transformUndo), 'localized fallback');
  click(undo());
  for (const failure of [{ ok: false, error: { message: 'private diagnostic' } }, ok('   '), ok('x'.repeat(100001))]) {
    update({ toasts: [] });
    start().resolve(failure);
    await until(() => !button().disabled && state().toasts.length, 'safe error');
    check(state().toasts[0].message === i18n.t('chat.transformFailed', { plugin: plugin.id }) && text() === 'Original' && !undo(), 'safe retry');
  }
  const races = {
    edit: () => { const before = text(); flushSync(() => { input('intervening edit'); input(before); }); },
    ime: () => { compose('compositionstart'); check(button().disabled, 'IME blocked'); compose('compositionend'); },
    session: () => update({ selectingSessionId: 'b' }),
    model: () => update({ sessions: [{ ...session, modelId: 'other' }] }),
    scope: () => update({ plugins: [{ ...plugin, scope: { mode: 'global' } }] }),
    disable: () => flushSync(() => { useAppStore.setState({ plugins: [] }); useAppStore.setState(active); }),
    reload: () => update({ plugins: [{ ...plugin, composerTransforms: [{ ...action, runtimeId: 'new' }] }] }),
    attachment: async () => { attach(); await until(() => text().includes('\ue000'), 'intervening attachment'); },
  };
  for (const [name, change] of Object.entries(races)) {
    type('Before');
    const pending = start();
    await change();
    update(active);
    const current = text();
    const newer = start();
    pending.resolve(ok('Obsolete'));
    await turn();
    check(text() === current && button().disabled && !undo(), 'stale pending: ' + name);
    newer.resolve(ok('New'));
    await until(undo, 'newer request: ' + name);
    await change();
    update(active);
    check(!undo(), 'stale undo: ' + name);
  }
  check(!sends.length, 'never auto-send');
  type('Explicit send');
  const pending = start();
  click(get('.send-btn'));
  await until(() => sends.length && !text(), 'explicit send remains available');
  type('Explicit send');
  pending.resolve(ok('Obsolete'));
  await turn();
  check(!undo() && text() === sends[0], 'send invalidates pending');
  await apply('Send edited');
  click(get('.send-btn'));
  await until(() => sends[1] === 'Send edited' && !undo(), 'send consumes undo');
  type('Unmount');
  const last = start();
  update({ toasts: [] });
  root.unmount();
  last.resolve({ ok: false, error: { message: 'stale' } });
  await turn();
  check(!state().toasts.length && sends.length === 2, 'unmount cancels callbacks');
}
exercise().then(() => get('#result').textContent = 'pass', error => get('#result').textContent = encodeURIComponent(error.stack));
`);
    const bundle = await build({
      root, configFile: false, logLevel: "silent", plugins: [tailwindcss()], esbuild: { jsx: "automatic" },
      resolve: { alias: ["react/jsx-runtime", "react-i18next"].map(find => ({ find, replacement: require.resolve(find) })) },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "HostTransforms", formats: ["iife"] } },
    });
    const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
    const script = output.find(item => item.type === "chunk").code;
    const css = output.find(item => item.fileName.endsWith(".css")).source;
    const page = join(dir, "fixture.html");
    writeFileSync(page, `<!doctype html><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
      <style>${css}</style><pre id="result">Starting fixture</pre><div id="root" style="width:320px"></div>
      <script>window.onerror = message => document.querySelector('#result').textContent = encodeURIComponent(message);</script>
      <script>${script.replaceAll("<!--", "\\x3c!--").replaceAll("</script", "<\\/script")}</script>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=15000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const result = dom.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(decodeURIComponent(result || "Browser fixture did not finish"), "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
