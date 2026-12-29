import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

// Exercise the real composer, submit hook, app store, translations and IPC client.
const fixture = String.raw`
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { en } from '@asterdesk/i18n/locales/en';
import { IPC } from '@asterdesk/shared';
import { Composer } from '/src/components/Composer';
import { useAppStore } from '/src/stores/app-store';
import '/src/styles/base.css';
import '/src/styles/composer.css';
import '/src/features/experts/experts.css';
import '/src/styles/ui-kit.css';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const q = selector => document.querySelector(selector);
const card = () => q('.expert-confirmation');
const buttons = () => [...document.querySelectorAll('.expert-confirmation-actions button')];
const note = () => card()?.querySelector('textarea');
const editor = () => q('.composer-input');
const check = (condition, message) => { if (!condition) throw Error(message); };
const session = (id, mode = 'agent', source = 'desktop') => ({ id, title: id, source, mode,
  projectPath: 'D:/fixture', providerId: 'fixture', modelId: 'test', messageCount: 1 });
const select = async (item, running = true) => act(async () => {
  useAppStore.setState({ sessions: [item], activeSessionId: item.id, isRunning: running,
    runningSessions: { [item.id]: running }, agentStatuses: { [item.id]: { currentTurnId: 'turn' } } });
});
const make = (sessionId, confirmationId, status = 'pending') => ({
  sessionId, turnId: 'turn', checkId: 'review', confirmationId, status,
  confirmation: { title: confirmationId + ' <img src=x>', summary: '[link](https://example.invalid)\n' + 'x'.repeat(1000),
    previewFilePath: 'out/' + 'p'.repeat(200) + '.md', actions: [
      { id: 'yes', label: 'Approve', variant: 'primary', allowNote: true },
      { id: 'no', label: 'Discard', variant: 'danger' },
      { id: 'back', label: 'b'.repeat(128), variant: 'secondary' },
    ] },
});
const channels = IPC.invoke;
const writes = [], reads = [], aborts = [], steering = [], queue = [], listeners = new Set();
const emit = async (sessionId, value) => act(async () => {
  for (const listener of listeners) listener({ sessionId, card: value });
});
const ok = data => ({ ok: true, data });
const failure = { ok: false, error: { code: 'UNAVAILABLE', message: 'host details' } };
let get = () => ok({ card: null });
let resolve = () => ok({ ok: true });
window.piDesktop = {
  platform: 'win32', channels: IPC,
  on(channel, listener) {
    if (channel === IPC.event.expertConfirmationChanged) listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async invoke(channel, input) {
    if (channel === channels.sessionExpertResolve) return input.sessionId === 'plain' ? ok({ status: 'unbound' })
      : ok({ status: 'exact', binding: { pluginId: 'sample', expertId: 'reviewer', boundVersion: '1' }, latestVersion: '1' });
    if (channel === channels.expertConfirmationGet) { reads.push(input.sessionId); return get(input.sessionId); }
    if (channel === channels.expertConfirmationResolve || channel === channels.expertConfirmationDismiss) {
      writes.push({ channel, input }); return resolve();
    }
    if (channel === channels.agentAbort) { aborts.push(input); return ok({}); }
    if (channel === channels.agentSteer || channel === channels.agentQueuePrioritize) steering.push(input);
    if (channel === channels.agentQueuePush) {
      queue.push(input); return ok({ ...input, id: 'queued', createdAt: 123 });
    }
    if (channel === channels.agentQueueList) return ok({ entries: queue.filter(item => item.sessionId === input.sessionId)
      .map(item => ({ ...item, id: 'queued', createdAt: 123 })) });
    return ok({});
  },
};
const click = async element => act(async () => { element.click(); });
const setNote = async text => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(note(), text);
  note().dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
});
const type = async text => act(async () => {
  editor().focus(); editor().textContent = text;
  editor().dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
});
const enter = async keys => act(async () => {
  editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...keys }));
});
async function verify() {
  await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } } });
  const copy = en.chat.expertConfirmation;
  const app = createRoot(q('#root'));
  const mount = async key => act(async () => { app.render(<Composer key={key} assistantPresentation={false} />); });
  useAppStore.setState({ activeProjectPath: 'D:/fixture', page: 'chat', workspace: { path: 'D:/fixture' },
    providers: [{ id: 'fixture', enabled: true, name: 'Fixture', authKind: 'none', models: [{ id: 'test', name: 'test' }] }],
    settings: { language: 'en', defaultMode: 'agent' } });
  await select(session('plain'));
  await mount('first');
  for (const item of [session('plan', 'plan'), session('goal', 'goal'), session('remote:h:s', 'agent', 'remote')]) {
    await select(item);
  }
  check(!reads.length && !listeners.size, 'unbound and unsupported surfaces have no confirmation channel');
  let release;
  get = () => new Promise(done => { release = done; });
  await select(session('A'));
  check(listeners.size === 1 && reads[0] === 'A', 'initial read and subscription');
  const first = make('A', 'first');
  await emit('A', first);
  await act(async () => release(ok({ card: null })));
  await emit('B', null);
  await emit('A', make('B', 'wrong'));
  check(card()?.innerText.includes(first.confirmation.title), 'event wins over late read and other sessions');
  check(!card().querySelector('a,img') && card().querySelector('code').textContent === first.confirmation.previewFilePath,
    'plain text, inert preview and no markup');
  check(card().scrollWidth <= card().clientWidth && card().scrollHeight > card().clientHeight, 'long content wraps and scrolls');
  buttons()[2].focus();
  check(document.activeElement === buttons()[2], 'keyboard focus reaches wrapped actions');
  const exact = '🙂'.repeat(1024);
  await setNote(exact + 'a');
  check(buttons().every(button => button.disabled) && card().innerText.includes(copy.tooLong), 'UTF-8 limit');
  await setNote(exact);
  check(!buttons()[0].disabled && buttons()[1].disabled, 'exact boundary and note capability');
  let finish;
  resolve = () => new Promise(done => { finish = done; });
  await act(async () => { buttons()[0].click(); buttons()[0].click(); });
  check(writes.length === 1 && buttons().every(button => button.disabled), 'double click is coalesced');
  check(writes[0].channel === channels.expertConfirmationResolve && writes[0].input.note === exact &&
    writes[0].input.sessionId === 'A' && writes[0].input.confirmationId === 'first' && writes[0].input.actionId === 'yes', 'scoped resolution');
  get = id => ok({ card: id === 'A' ? first : null });
  await select(session('B'));
  check(!card(), 'no retained card on another session');
  await select(session('A'));
  check(buttons()[0].disabled && !note().value, 'returning cannot duplicate a submission or reuse notes');
  const second = make('A', 'second');
  await emit('A', second);
  await act(async () => finish(ok({ ok: true })));
  check(card().innerText.includes('second') && !buttons()[0].disabled, 'old receipt never clears replacement');
  resolve = () => failure;
  get = () => ok({ card: second });
  await click(buttons()[1]);
  check(!('note' in writes.at(-1).input) && card().innerText.includes(copy.writeFailed) && !card().innerText.includes('host details'), 'safe retry');
  get = () => ok({ card: null });
  await click(buttons()[1]);
  check(!card(), 'expired confirmation reconciled');
  get = () => failure;
  await mount('reload');
  check(card()?.innerText.includes(copy.readFailed), 'load failure');
  get = () => ok({ card: make('A', 'old', 'interrupted') });
  await click(card().querySelector('[role=alert] button'));
  check(!note() && card().innerText.includes(copy.interrupted) && buttons().slice(0, 3).every(b => b.disabled), 'interrupted actions are inert');
  resolve = () => ok({ ok: true });
  await click(buttons().at(-1));
  check(!card() && writes.at(-1).channel === channels.expertConfirmationDismiss && writes.at(-1).input.confirmationId === 'old', 'dismiss only');
  get = () => ok({ card: second });
  await mount('recover');
  check(card()?.innerText.includes('second') && q('.stop-btn'), 'reload restores pending and Stop');
  await type('ordinary follow-up');
  await enter({});
  check(queue.length === 1 && q('.composer-queued-prompt-send-now')?.disabled, 'normal queue remains, promote locked');
  await type('draft');
  await enter({ ctrlKey: true });
  await enter({ altKey: true });
  check(!steering.length && queue.length === 1 && editor().textContent === 'draft', 'steering and yield do not consume the draft');
  await click(card().querySelector('.stop-btn'));
  await emit('A', { ...second, status: 'interrupted' });
  check(aborts.length === 1 && aborts[0].sessionId === 'A' && !note(), 'Stop remains available with draft');
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  check(card().innerText.includes(copy.interrupted) && buttons()[0].disabled, 'stale snapshot cannot rearm an interrupted card');
  await emit('A', null);
  check(!card() && !q('.composer-queued-prompt-send-now')?.disabled, 'clear releases priority controls');
  get = () => new Promise(done => { release = done; });
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  get = () => ok({ card: make('B', 'other') });
  await select(session('B'), false);
  await act(async () => release(ok({ card: first })));
  check(card().innerText.includes('other') && q('.stop-btn'), 'late read is isolated and Stop does not wait for running status');
  await act(async () => app.unmount());
  check(!listeners.size, 'listener cleanup');
}
verify().then(() => { q('#result').textContent = 'passed'; }, e => { q('#result').textContent = String(e.stack || e); });
`;

test("local Agent confirmation: session lifecycle, safe actions, interrupted recovery, queue and Stop", {
  timeout: 120000, skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to Chromium",
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "expert-confirmation-"));
  try {
    const entry = join(dir, "fixture.jsx");
    writeFileSync(entry, fixture);
    const bundle = await build({
      configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      resolve: { dedupe: ["react", "react-dom", "react-i18next", "i18next", "@asterdesk/shared", "@asterdesk/i18n"] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "ExpertConfirmationFixture", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const css = output.filter(item => item.fileName.endsWith(".css")).map(item => item.source).join("");
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>${css}</style>
      <pre id="result">unfinished</pre><div id="root" style="position:relative;width:320px;height:540px"></div>
      <script>window.onerror = message => document.querySelector('#result').textContent = message;</script>
      <script>${script.replaceAll("</script", "<\\/script")}</script>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      "--window-size=640,600", `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=6000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(dom.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "passed");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
