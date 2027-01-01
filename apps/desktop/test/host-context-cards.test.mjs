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

// Real composer mount, store, catalogs and API; only the preload transport is synthetic.
test("session cards respect active scope, refresh action grants and discard stale sessions", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "host-context-cards-"));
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
import { ComposerProgressRow } from ${source("src/features/chat/task-progress/ComposerProgressRow.tsx")};
` + String.raw`
const check = (ok, reason) => { if (!ok) throw Error(reason); };
const get = selector => document.querySelector(selector);
const update = state => flushSync(() => useAppStore.setState(state));
const root = createRoot(get('#root'));
const i18n = createInstance();
const reads = [], actions = [], listeners = new Set();
const until = async (predicate, reason) => {
  get('#result').textContent = 'Waiting for ' + reason;
  for (let step = 0; step < 150; step++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw Error(reason);
};
const nextRead = async session => {
  await until(() => reads.length, 'missing read for ' + session);
  const request = reads.shift();
  check(request.input === session, 'wrong read owner');
  return request.resolve;
};
window.piDesktop = {
  platform: 'win32',
  on(channel, callback) {
    check(channel === IPC.event.pluginContextCardsChanged, 'unexpected subscription');
    listeners.add(callback);
    return () => listeners.delete(callback);
  },
  invoke(channel, input) {
    const queue = channel === IPC.invoke.pluginContextCardsRead ? reads
      : channel === IPC.invoke.pluginContextCardAction ? actions : null;
    check(queue, 'unexpected invocation');
    return new Promise(resolve => queue.push({ input, resolve }));
  },
};
const emit = sessionId => listeners.forEach(callback => callback({ sessionId, cards: [] }));
const plugin = { id: 'fixture.cards', enabled: true, status: 'ready', hasContextCards: true,
  scope: { mode: 'projects', projects: ['D:/one'] } };
const session = { id: 'a', projectPath: 'D:/one/sub' };
const group = { pluginId: plugin.id, id: 'todos', title: 'Tasks', previewCount: 1,
  generation: 'first', onAction: 'open', items: [
    { id: 'one', title: '<b>literal</b>', detail: 'X'.repeat(300), status: 'running', onSelect: 'select' },
    { id: 'two', title: 'Read only' },
  ] };
const inline = { ...group, id: 'metrics', title: 'Y'.repeat(300), layout: 'inlineList', maxVisibleRows: 1,
  rowStyle: 'keyValue', items: group.items.map(item => ({ ...item, value: 'Z'.repeat(300) })) };
const ok = (...data) => ({ ok: true, data });
const failure = { ok: false, error: { message: 'private detail', code: 'FAILED' } };
const cards = () => get('.host-context-cards');
const item = () => get('li button');
const open = () => get('.host-context-heading button[aria-label]');
async function exercise() {
  await i18n.init({ lng: 'en', resources: { en: { translation: en }, 'zh-CN': { translation: zhCN } } });
  update({ ready: true, page: 'chat', activeSessionId: 'a', retainedSessionIds: ['a'], sessions: [session],
    workspace: { path: 'D:/one/sub' }, plugins: [] });
  flushSync(() => root.render(<I18nextProvider i18n={i18n}><div className="composer-stack">
    <ComposerProgressRow changes={null} />
  </div></I18nextProvider>));
  for (const patch of [{ enabled: false }, { status: 'error' }, { hasContextCards: undefined },
    { scope: { mode: 'projects', projects: ['D:/other'] } }]) {
    update({ plugins: [{ ...plugin, ...patch }] });
    check(!listeners.size, 'inactive catalog');
  }
  for (const patch of [{ source: 'pi-native' }, { source: 'remote' }, { projectPath: undefined }, { projectPath: 'D:/two' }]) {
    update({ sessions: [{ ...session, ...patch }], plugins: [plugin] });
    check(!listeners.size, 'invalid session');
  }
  update({ sessions: [session] });
  const start = await nextRead('a');
  check(!cards() && !reads.length && listeners.size === 1, 'single owner, no loading chrome');
  start(ok(group, inline, { ...group, pluginId: 'other' }, { ...group, id: 'empty', items: [] }));
  await until(item, 'initial rows');
  check(document.querySelectorAll('ul').length === 2 && get('ul').children.length === 1, 'preview and scope');
  check(item().textContent.includes('<b>literal</b>') && !item().querySelector('b'), 'literal content');
  const list = get('ul[data-row-style=keyValue]');
  check(list.children.length === 2 && list.scrollHeight > list.clientHeight && list.textContent.includes('ZZ'), 'inline scroll');
  check(cards().scrollWidth <= cards().clientWidth && cards().clientHeight <= innerHeight * .22 + 1, 'bounded narrow layout');
  const toggle = get('.host-context-heading button');
  toggle.focus();
  flushSync(() => toggle.click());
  check(toggle.ariaExpanded === 'false' && document.getElementById(toggle.getAttribute('aria-controls')).hidden, 'collapse');
  flushSync(() => toggle.click());
  check(document.activeElement === toggle, 'retained focus');
  const more = get('ul + button');
  flushSync(() => more.click());
  check(get('ul').children.length === 2 && !get('ul li:last-child button'), 'read-only expanded item');
  emit('other');
  await Promise.resolve();
  check(!reads.length, 'ignore unrelated event');
  item().click(); item().click(); open().click();
  await until(() => item().disabled && open().disabled, 'action lock');
  check(actions.length === 1, 'duplicate action');
  const action = actions.shift();
  check(action.input.itemId === 'one' && action.input.sessionId === 'a' && action.input.generation === 'first'
    && action.input.pluginId === plugin.id && action.input.id === group.id && !('onSelect' in action.input), 'item grant');
  action.resolve({ ok: true });
  (await nextRead('a'))(ok({ ...group, generation: 'second' }));
  await until(() => !open().disabled, 'refresh after action');
  open().click();
  const all = actions.shift();
  check(all.input.generation === 'second' && !('itemId' in all.input), 'group grant');
  all.resolve(failure);
  (await nextRead('a'))(failure);
  await until(() => get('[role=status] button'), 'retry');
  check(useAppStore.getState().toasts.at(-1).message === en.chat.contextCard.actionFailed &&
    !cards().textContent.includes('private detail'), 'safe errors');
  get('[role=status] button').click();
  (await nextRead('a'))(ok());
  await until(() => !cards(), 'empty result');
  emit('a');
  (await nextRead('a'))(ok(group));
  await until(item, 'event refresh');
  await i18n.changeLanguage('zh-CN');
  (await nextRead('a'))(ok(group));
  await until(() => item()?.textContent.includes(zhCN.chat.subagentStatus.running), 'live locale');
  update({ plugins: [{ ...plugin, version: '2' }] });
  const late = await nextRead('a');
  update({ selectingSessionId: 'b' });
  check(!cards() && !listeners.size, 'switch hides cards');
  update({ sessions: [{ ...session, id: 'b' }], selectingSessionId: undefined, activeSessionId: 'b' });
  check(!listeners.size, 'retained pane still belongs to a');
  update({ retainedSessionIds: ['b'] });
  (await nextRead('b'))(ok({ ...group, title: 'Current' }));
  await until(() => cards()?.textContent.includes('Current'), 'new owner');
  late(ok({ ...group, title: 'Stale' }));
  await new Promise(resolve => setTimeout(resolve, 0));
  check(cards().textContent.includes('Current') && !cards().textContent.includes('Stale'), 'late session discarded');
  item().click();
  update({ plugins: [] });
  actions.shift().resolve(failure);
  await new Promise(resolve => setTimeout(resolve, 0));
  check(!cards() && !listeners.size && !reads.length && useAppStore.getState().toasts.length === 1, 'unload during action');
  root.unmount();
}
exercise().then(() => get('#result').textContent = 'pass', error => get('#result').textContent = encodeURIComponent(error.stack));
`);
    const bundle = await build({
      root, configFile: false, logLevel: "silent", plugins: [tailwindcss()], esbuild: { jsx: "automatic" },
      resolve: { alias: ["react/jsx-runtime", "react-i18next"].map(find => ({ find, replacement: require.resolve(find) })) },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "HostContext", formats: ["iife"] } },
    });
    const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
    const script = output.find(item => item.type === "chunk").code;
    const css = output.find(item => item.fileName.endsWith(".css")).source;
    const page = join(dir, "fixture.html");
    writeFileSync(join(dir, "fixture.js"), script);
    writeFileSync(page, `<!doctype html><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'">
      <style>${css}</style><pre id="result"></pre><div id="root" style="width:280px"></div>
      <script>window.onerror = message => document.querySelector('#result').textContent = encodeURIComponent(message);</script>
      <script src="fixture.js"></script>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=15000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const result = dom.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(decodeURIComponent(result || "Browser fixture did not finish"), "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
