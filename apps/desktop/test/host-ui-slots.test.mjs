import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import { launchIsolatedBrowser } from "./helpers/isolated-browser.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const source = path => JSON.stringify(join(root, path).replaceAll("\\", "/"));
const dependency = name => JSON.stringify(require.resolve(name).replaceAll("\\", "/"));

// Real transcript, Composer, styles, store and command client; only preload is synthetic.
test("host UI slots follow settled actions, project and locale, and dispatch only owned commands", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "host-ui-slots-"));
  let isolated;
  try {
    const entry = join(dir, "entry.jsx");
    writeFileSync(entry, `
import { createRoot } from ${dependency("react-dom/client")};
import { flushSync } from ${dependency("react-dom")};
import { createInstance } from ${dependency("i18next")};
import { I18nextProvider } from ${dependency("react-i18next")};
import ${source("src/styles/globals.css")};
import { en } from ${source("../../packages/i18n/src/locales/en/index.ts")};
import { zhCN } from ${source("../../packages/i18n/src/locales/zh-CN/index.ts")};
import { useAppStore } from ${source("src/stores/app-store.ts")};
import { MessageRow } from ${source("src/features/chat/transcript/MessageRow.tsx")};
import { AssistantTurn } from ${source("src/features/chat/transcript/AssistantTurn.tsx")};
import { ComposerToolbar } from ${source("src/features/chat/composer/ComposerToolbar.tsx")};
` + String.raw`
const check = (value, message) => { if (!value) throw Error(message); };
const all = selector => [...document.querySelectorAll(selector)];
const get = selector => document.querySelector(selector) ?? (() => { throw Error('Missing ' + selector); })();
const update = state => flushSync(() => useAppStore.setState(state));
const root = createRoot(get('#root'));
const i18n = createInstance();
const title = { en: 'Run', 'zh-CN': '运行' };
const long = 'Very long title '.repeat(8);
const plugin = {
  id: 'fixture.controls', enabled: true, status: 'ready', scope: { mode: 'projects', projects: ['D:/one'] },
  uiSlots: [
    { id: 'run', slot: 'userAction', position: 'left', title, command: 'fixture.run' },
    { id: 'badge', slot: 'userAction', position: 'right', title: long, tone: 'success' },
    { id: 'info', slot: 'assistantAction', position: 'left', title: '<b>literal</b>' },
    { id: 'mark', slot: 'assistantAction', position: 'right', title: long, tone: 'warning' },
    { id: 'after', slot: 'composerControl', position: 'left', title: 'After' },
    { id: 'before', slot: 'composerControl', position: 'left', title: 'Before', order: -1 },
    { id: 'last', slot: 'composerControl', position: 'left', title: long },
    { id: 'menu', slot: 'composerControl', position: 'right', title: { en: 'Tools', 'zh-CN': '工具' },
      items: [{ title: long, command: 'fixture.long' }, { title, command: 'fixture.menu' }] },
  ],
};
const calls = [];
let finish, sent = 0;
window.piDesktop = { platform: 'win32', invoke: (_, ...args) => {
  calls.push(args);
  return new Promise(resolve => { finish = resolve; });
} };
const message = (id, role, status) => ({ id, role, status, content: id, createdAt: '2026-01-01T00:00:00Z' });
function render({ active = false, status = 'complete', blocked = false } = {}) {
  const parts = ['first', 'last'].map(id => ({ kind: 'message', message: message(id, 'assistant', status) }));
  flushSync(() => root.render(<I18nextProvider i18n={i18n}>
    <MessageRow message={message('user1', 'user', status)} isRunning={active} />
    <MessageRow message={message('user2', 'user', status)} isRunning={active} />
    <AssistantTurn entry={{ kind: 'assistant-turn', id: 'reply', anchorId: 'first', parts }} isActive={active} />
    <div className="composer-stack"><div className="composer-shell">
      <ComposerToolbar t={i18n.t.bind(i18n)} mode="agent" composerPermissionMode="auto" controlsBlocked={blocked}
        modelLabel="Long model label" thinkingLabel="High" thinkingLevel="high" modelReady
        modelMenu={{ open: false, view: 'root', thinkingMenuLevels: [], modelGroups: [], flatModels: [] }}
        enhancementDraft="draft" enhancementUndoText={null} value="draft" hasDraftContent={!active}
        submit={() => sent++} runActive={active} />
    </div></div>
  </I18nextProvider>));
}
const frame = () => new Promise(requestAnimationFrame);
async function exercise() {
  await i18n.init({ lng: 'en', resources: { en: { translation: en }, 'zh-CN': { translation: zhCN } } });
  update({ plugins: [plugin, plugin], workspace: { path: 'D:/one' } });
  render({ active: true });
  check(!all('.message-row .host-ui-slots').length && get('.stop-btn'), 'active turn');
  for (const status of ['streaming', 'error', 'aborted']) {
    render({ status });
    check(!all('.message-row .host-ui-slots').length, status);
  }
  render({ blocked: true });
  check(get('.composer-toolbar select').disabled, 'blocked controls');
  render();
  check(all('.message-actions .host-ui-slots').length === 4, 'two sides per user');
  check(all('.message-meta-actions .host-ui-slots').length === 2, 'one pair per assistant turn');
  for (const bar of all('.message-actions, .message-meta-actions')) {
    check(bar.firstElementChild.dataset.position === 'left' && bar.lastElementChild.dataset.position === 'right', 'sides');
    check(bar.querySelector('.copy-btn') && bar.scrollWidth <= bar.clientWidth + 1, 'core actions fit');
  }
  check(get('.message-actions .badge-success').textContent === long && get('.message-meta-actions .badge-warning'), 'tones');
  const text = get('.message-meta-actions .host-ui-slots');
  check(text.textContent === '<b>literal</b>' && !text.querySelector('b'), 'plain text only');
  const left = get('.composer-toolbar [data-position=left]');
  const right = get('.composer-toolbar [data-position=right]');
  check(left.textContent === 'BeforeAfter' + long, 'stable order');
  check(left.getBoundingClientRect().right <= right.getBoundingClientRect().left, 'no overlap');
  const toolbar = get('.composer-toolbar');
  check(toolbar.scrollWidth <= toolbar.clientWidth + 1 && left.scrollWidth > left.clientWidth, 'isolated overflow');
  get('.send-btn').click();
  check(sent === 1 && calls.length === 0, 'host Send stays independent');
  const buttons = all('.message-actions .host-ui-slots button');
  check(buttons[0].textContent === 'Run', 'English label');
  buttons.forEach(button => button.click());
  await frame();
  check(buttons.every(button => button.disabled) && calls.length === 1, 'pending across rows');
  check(JSON.stringify(calls[0]) === JSON.stringify(['fixture.run', { pluginId: plugin.id, slotId: 'run' }]), 'button owner only');
  finish({ ok: true });
  await frame();
  check(buttons.every(button => !button.disabled), 'pending cleared');
  await i18n.changeLanguage('zh-CN');
  await frame();
  const menu = get('.composer-toolbar select');
  check(buttons[0].textContent === '运行' && menu.ariaLabel === '工具' && menu.options[2].text === '运行', 'live localization');
  menu.selectedIndex = 2;
  menu.dispatchEvent(new Event('change', { bubbles: true }));
  await frame();
  check(menu.disabled && menu.value === '' && calls.length === 2, 'menu resets while pending');
  check(JSON.stringify(calls[1]) === JSON.stringify(['fixture.menu', { pluginId: plugin.id, slotId: 'menu' }]), 'menu owner only');
  finish({ ok: false, error: { message: 'private error' } });
  await frame();
  const toast = useAppStore.getState().toasts.at(-1);
  check(!menu.disabled && toast?.variant === 'error' && toast.message === '工具: ' + zhCN.plugins.serviceState.failed, 'localized safe failure');
  update({ workspace: { path: 'D:/two' } });
  check(!all('.host-ui-slots').length, 'switch away');
  update({ workspace: { path: 'D:/one' } });
  check(all('.host-ui-slots').length === 8, 'switch back');
  for (const patch of [{ enabled: false }, { status: 'load_error' }, { uiSlots: [] }]) {
    update({ plugins: [{ ...plugin, ...patch }] });
    check(!all('.host-ui-slots').length && get('.send-btn'), 'disable or unload');
  }
  root.unmount();
}
exercise().then(() => get('#result').textContent = 'pass', error => get('#result').textContent = encodeURIComponent(error.stack));
`);
    const bundle = await build({
      root, configFile: false, logLevel: "silent", plugins: [tailwindcss()], esbuild: { jsx: "automatic" },
      resolve: { alias: ["react/jsx-runtime", "react-i18next"].map(find => ({ find, replacement: require.resolve(find) })) },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "HostControls", formats: ["iife"] } },
    });
    const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
    const script = output.find(item => item.type === "chunk").code;
    const css = output.find(item => item.fileName.endsWith(".css")).source;
    const page = join(dir, "fixture.html");
    writeFileSync(join(dir, "fixture.js"), script);
    writeFileSync(page, `<!doctype html><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'">
      <style>${css}</style><pre id="result"></pre><div id="root" style="width:320px"></div>
      <script>window.onerror = message => document.querySelector('#result').textContent = encodeURIComponent(message);</script>
      <script src="fixture.js"></script>`);
    // Keep requestAnimationFrame-driven interactions on the real browser clock.
    isolated = await launchIsolatedBrowser(dir);
    const browserPage = await isolated.newPage();
    await browserPage.goto(pathToFileURL(page).href);
    await browserPage.waitForFunction(() => !!document.getElementById('result')?.textContent);
    const result = await browserPage.evaluate(() => document.getElementById('result').textContent);
    assert.equal(decodeURIComponent(result || "Browser fixture did not finish"), "pass");
  } finally {
    await isolated?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
