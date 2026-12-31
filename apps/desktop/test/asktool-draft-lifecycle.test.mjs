import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire, register } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { build } from 'vite';
import { createStore } from 'zustand/vanilla';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAskDraftStore } = await import('../src/stores/ask-draft-store.ts');
const asks = await import('../src/lib/pending-asks.ts');
const pluginPageRouting = await import('../src/lib/plugin-page-routing.ts');
const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = fileURLToPath(new URL('../', import.meta.url));
const question = { question: 'Question', options: ['One', 'Two'] };
const request = (sessionId = 'A') => ({ sessionId, requestId: 'same-id', toolCallId: 'tool', questions: [question, question] });
function fixture() {
  const a = request(), b = request('B');
  const source = createStore(() => ({ pendingAsks: { A: [a], B: [b] } }));
  const drafts = createAskDraftStore(source);
  const mark = r => drafts.update(r, d => ({ ...d, index: 1, drafts: d.drafts.map(x => ({ ...x, customSelected: true, customText: r.sessionId })) }));
  const entry = r => drafts.entry(drafts.store.getState(), r);
  const exports = {};
  const code = ts.transpileModule(readFileSync(join(root, 'src/stores/slices/interaction-slice.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  let transport = async () => {};
  new Function('require', 'exports', code)(id => {
    const modules = {
      i18next: { t: key => key }, '../../lib/api': { api: { resolveAskTool: value => transport(value) } },
      '../../lib/plugin-page-routing': pluginPageRouting,
      '../../lib/pending-asks': asks, '../../lib/pending-permissions': {},
    };
    assert.ok(id in modules, id); return modules[id];
  }, exports);
  const slice = exports.createInteractionSlice({ get: source.getState, set: source.setState, runtime: {}, interactionRuntime: {} });
  const submit = (r, answers = [['One'], null]) => drafts.submit(r, () => slice.resolveAsk(r.sessionId, { sessionId: r.sessionId, requestId: r.requestId, answers }));
  return { a, b, source, drafts, mark, entry, submit, transport: fn => { transport = fn; } };
}

test('draft owner isolates identical IDs and synchronously cleans removal, deletion, reset and disposal', () => {
  const h = fixture();
  h.mark(h.a); h.mark(h.b);
  assert.equal(h.entry(h.a).draft.drafts[0].customText, 'A');
  assert.equal(h.entry(h.b).draft.drafts[0].customText, 'B');
  h.source.setState(s => ({ pendingAsks: asks.removeAskForToolCall(s.pendingAsks, 'A', 'tool') }));
  assert.equal(h.entry(h.a), undefined);
  h.drafts.update(h.a, () => { throw Error('stale writer ran'); });
  assert.equal(h.drafts.store.getState().size, 1);
  h.source.setState(s => ({ pendingAsks: asks.clearSessionAsks(s.pendingAsks, 'B') }));
  assert.equal(h.drafts.store.getState().size, 0);
  h.source.setState({ pendingAsks: { A: [h.a] } });
  assert.equal(h.entry(h.a).draft.drafts[0].customText, '');
  h.mark(h.a); h.source.setState({ pendingAsks: {} });
  assert.equal(h.drafts.store.getState().size, 0);
  h.drafts.dispose(); h.source.setState({ pendingAsks: { A: [h.a] } });
  assert.equal(h.drafts.store.getState().size, 0, 'disposed owner releases subscription');
});

test('retryable failure preserves drafts; success and decline remove only the exact request', async () => {
  const h = fixture(); h.mark(h.a); h.mark(h.b);
  h.transport(async () => { throw Error('offline'); });
  await assert.rejects(h.submit(h.a), /offline/);
  assert.equal(h.entry(h.a).draft.drafts[0].customText, 'A');
  assert.equal(h.entry(h.a).resolving, false);
  assert.equal(asks.headAsk(h.source.getState().pendingAsks, 'A'), h.a);
  h.transport(async () => {});
  await h.submit(h.a);
  assert.equal(h.entry(h.a), undefined);
  assert.equal(h.entry(h.b).draft.drafts[0].customText, 'B');
  await h.submit(h.b, [null, null]);
  assert.equal(h.drafts.store.getState().size, 0);
  h.drafts.dispose();
});

test('replacement and shape fences reject stale writers and late completion, including reused IDs', async () => {
  const h = fixture(); h.mark(h.a);
  let finish;
  h.transport(() => new Promise(resolve => { finish = resolve; }));
  const pending = h.submit(h.a);
  assert.equal(h.entry(h.a).resolving, true);
  let duplicate = false;
  await h.drafts.submit(h.a, async () => { duplicate = true; });
  assert.equal(duplicate, false, 'request-wide submission lock survives component lifetime');
  const replacement = request();
  h.source.setState({ pendingAsks: { A: [replacement], B: [h.b] } });
  assert.equal(h.entry(h.a), undefined);
  assert.equal(h.entry(replacement).draft.index, 0);
  h.mark(replacement);
  finish(); await pending;
  assert.equal(asks.headAsk(h.source.getState().pendingAsks, 'A'), replacement);
  assert.equal(h.entry(replacement).draft.drafts[0].customText, 'A');
  const generation = h.entry(replacement).generation;
  replacement.questions = [{ ...question, question: 'Changed shape', multiSelect: true }];
  h.source.setState(s => ({ pendingAsks: { ...s.pendingAsks } }));
  assert.notEqual(h.entry(replacement).generation, generation);
  assert.equal(h.entry(replacement).draft.drafts.length, 1);
  assert.equal(h.entry(replacement).draft.drafts[0].customText, '');
  h.drafts.dispose();
});

test('terminal removal during a failing submission cannot resurrect its answers', async () => {
  const h = fixture(); h.mark(h.a);
  let reject;
  h.transport(() => new Promise((_, fail) => { reject = fail; }));
  const pending = h.submit(h.a);
  h.source.setState({ pendingAsks: {} });
  reject(Error('late failure')); await assert.rejects(pending, /late failure/);
  assert.equal(h.drafts.store.getState().size, 0);
  h.drafts.dispose();
});

// Real React mounting and DOM events in an isolated Chromium component fixture.
// No Electron, application lifecycle, user profile, network image or provider is involved.
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = path => JSON.stringify(path.replaceAll('\\', '/'));
test('AskToolCard A→B→A unmount/remount retains all draft fields and does not contaminate history', {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'asktool-drafts-'));
  try {
    const storeFile = join(dir, 'store.ts');
    writeFileSync(storeFile, `
import { create } from ${modulePath(require.resolve('zustand'))};
import { createInteractionSlice } from ${modulePath(join(root, 'src/stores/slices/interaction-slice.ts'))};
export const useAppStore = create((set, get) => ({ pendingAsks: {}, showToast: message => window.errors.push(message), ...createInteractionSlice({ set, get, runtime: {}, interactionRuntime: {} }) }));
`);
    const entry = join(dir, 'entry.tsx');
    writeFileSync(entry, `
import React from ${modulePath(require.resolve('react'))};
import { createRoot } from ${modulePath(require.resolve('react-dom/client'))};
import { flushSync } from ${modulePath(require.resolve('react-dom'))};
import { AskToolCard } from ${modulePath(join(root, 'src/components/AskToolCard.tsx'))};
import { DecisionReceipt } from ${modulePath(join(root, '../../packages/chat-ui/src/question-card.tsx'))};
import { useAppStore } from ${modulePath(storeFile)};
` + String.raw`
const checks = [];
const check = (ok, text) => { if (!ok) throw Error(text); checks.push(text); };
const $ = selector => document.querySelector(selector);
const click = selector => { const element = $(selector); if (!element) throw Error('Missing '+selector); flushSync(() => element.click()); };
const type = value => flushSync(() => { const input = $('input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', {bubbles:true})); });
const q = { question: 'First', options: ['One', 'Two'], multiSelect: true };
const rich = { ...q, question: 'Third', optionDetails: [{option:'One', description:'First candidate'}, {option:'Two',description:'Second candidate'}] };
const a = { sessionId:'A',requestId:'same',toolCallId:'tool-a',questions:[q,{...q,question:'Second'},rich] };
const b = { ...a,sessionId:'B',toolCallId:'tool-b' };
window.errors=[]; window.sent=[]; window.addEventListener("error",event=>window.errors.push(event.message));
let resolveTransport, rejectTransport;
window.transport = resolution => { window.sent.push(resolution); return new Promise((resolve,reject) => {resolveTransport=resolve;rejectTransport=reject;}); };
useAppStore.setState({pendingAsks:{A:[a],B:[b]}});
let root = createRoot(document.getElementById('root'));
const render = request => flushSync(() => root.render(<React.StrictMode><AskToolCard request={request} presentation="comparison"/></React.StrictMode>));
const unmount = () => { flushSync(() => root.unmount()); root=createRoot(document.getElementById('root')); };
const settle = async () => { for (let i=0;i<8;i++) await Promise.resolve(); flushSync(()=>{}); };
const options = () => [...document.querySelectorAll('.asktool-option:not(.asktool-custom-option)')];
const primary = '.asktool-card-actions .chat-action-primary';
const indicator = i => '.asktool-indicator:nth-child('+i+')';
(async () => {
 render(a);
 flushSync(()=>options()[0].click()); flushSync(()=>options()[1].click()); type('custom A');
 click(primary); click('.asktool-card-actions button:first-child'); // Skip second question.
 click('.asktool-stack-front'); click('[aria-label="askTool.nextCandidate"]');
 check($('.asktool-candidate-detail h3').textContent==='Two','candidate navigation starts at second option');
 unmount(); render(b);
 check(!$('.asktool-option[aria-checked="true"]') && !$('.asktool-stack-front'),'same request ID in session B starts empty at question one');
 type('custom B');
 unmount(); render(a);
 check(!!$('.asktool-stack-front') && !$('dialog'),'A restores question index but not the image-authorizing dialog');
 check($(indicator(2)).classList.contains('skipped'),'skipped state survives actual unmount');
 click('.asktool-stack-front');
 check($('.asktool-candidate-detail h3').textContent==='Two','candidate position survives actual unmount');
 click('.asktool-dialog-close'); click(indicator(1));
 check(options().every(e=>e.getAttribute('aria-checked')==='true'),'both multi selections survive');
 check($('input').value==='custom A','custom text and custom selection survive');
 unmount(); render(b); check($('input').value==='custom B','session B custom answer stays isolated');
 unmount(); render(a); click(indicator(3)); click('.asktool-stack-front');
 flushSync(()=>options()[0].click()); click(primary);
 check(window.sent.length===1,'one submission issued');
 check(JSON.stringify(window.sent[0].answers)===JSON.stringify([['One','Two','custom A'],null,['Two']]),'submitted answers preserve multi/custom/skipped and final choice');
 unmount(); render(b); unmount(); render(a);
 check($('.asktool-decline').disabled,'in-flight request remains locked across remount');
 rejectTransport(Error('offline')); await settle();
 check(!$('.asktool-decline').disabled,'failure unlocks remounted card');
 click(indicator(1)); check($('input').value==='custom A','failure preserves answer draft');
 click(indicator(3)); click('.asktool-stack-front'); click(primary);
 resolveTransport(); await settle();
 check(!useAppStore.getState().pendingAsks.A && !$('.asktool-card'),'success removes active request and card');
 unmount();
 useAppStore.setState({pendingAsks:{A:[a],B:[b]}}); render(a);
 check($('input').value==='' && !$('.asktool-option[aria-checked="true"]'),'same request object re-added after completion has no old answers');
 type('replacement secret');
 const replacement = {...a, questions:[{...q,question:'Replacement'}]};
 flushSync(()=>useAppStore.setState({pendingAsks:{A:[replacement],B:[b]}})); render(replacement);
 check($('.asktool-question').textContent==='Replacement' && $('input').value==='','same-ID changed-shape replacement starts clean');
 type('live draft');
 const before = useAppStore.getState().pendingAsks;
 unmount(); flushSync(()=>root.render(<DecisionReceipt request={replacement} answers={[['Recorded']]} status="answered" t={key=>key} initiallyOpen/>));
 check(!$('.asktool-option') && !$('input') && $('.asktool-recorded-value').textContent==='Recorded','history remains immutable with original recorded answer');
 click('[aria-label="askTool.nextCandidate"]');
 check(useAppStore.getState().pendingAsks===before,'history navigation cannot mutate pending request ownership');
 unmount(); render(replacement); check($('input').value==='live draft','history browsing does not pollute live draft');
 unmount(); flushSync(()=>useAppStore.setState({pendingAsks:{}}));
 useAppStore.setState({pendingAsks:{A:[replacement]}}); render(replacement);
 check($('input').value==='','reset cleans drafts while every card is unmounted');
 click('.asktool-decline'); resolveTransport(); await settle();
 check(!useAppStore.getState().pendingAsks.A,'decline also cleans exact pending request');
 unmount(); document.getElementById('results').textContent=JSON.stringify({checks});
})().catch(error=>{document.getElementById('results').textContent=JSON.stringify({error:String(error),stack:error.stack,checks,html:document.getElementById("root").innerHTML,errors:window.errors});});
`);
    const bundle = await build({
      configFile: false, root, logLevel: 'silent', esbuild: { jsx: 'automatic' },
      plugins: [{ name: 'fixture-boundaries', enforce: 'pre', resolveId(id) {
        if (id.endsWith('/stores/app-store')) return storeFile.replaceAll('\\', '/');
        if (id.endsWith('/lib/api')) return '\0fixture-api';
        if (id === 'react-i18next') return '\0fixture-i18n';
        if (id === '@asterdesk/chat-ui/transcript') return join(root, '../../packages/chat-ui/src/question-card.tsx');
      }, load(id) {
        if (id === '\0fixture-api') return 'export const api={resolveAskTool:resolution=>window.transport(resolution)}';
        if (id === '\0fixture-i18n') return 'export const useTranslation=()=>({t:key=>key})';
      } }],
      resolve: { alias: [{ find: 'react/jsx-runtime', replacement: require.resolve('react/jsx-runtime') }] },
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
      build: { write: false, minify: false, lib: { entry, name: 'AskDraftRegression', formats: ['iife'] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === 'chunk').code;
    const page = join(dir, 'test.html');
    writeFileSync(page, `<!doctype html><html><body><div id="root"></div><pre id="results"></pre><script>${script.replaceAll('</script', '<\\/script')}</script></body></html>`);
    const dom = execFileSync(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking', `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=10000', '--dump-dom', pathToFileURL(page).href], { encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, 'browser regression results missing');
    const result = JSON.parse(raw.replaceAll('&quot;', '"').replaceAll('&amp;', '&').replaceAll('&gt;', '>').replaceAll('&lt;', '<'));
    assert.equal(result.error, undefined, JSON.stringify(result, null, 2));
    assert.ok(result.checks.length >= 20, 'all real mount/lifecycle assertions ran');
    console.log(`Chromium: ${result.checks.length} asktool lifecycle assertions passed`);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
