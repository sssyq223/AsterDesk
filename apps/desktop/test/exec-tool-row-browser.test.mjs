import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import { loadStyles } from "./helpers/styles.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = (path) => JSON.stringify(path.replaceAll("\\", "/"));

test("exec rows disclose and copy scripts and call results; approval stays invocation scoped", {
  skip: !existsSync(browser), timeout: 90_000,
}, async () => {
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "exec-row-"));
  try {
    const entry = join(directory, "entry.jsx");
    writeFileSync(entry, `
import {createRoot} from ${modulePath(require.resolve("react-dom/client"))};
import {flushSync} from ${modulePath(require.resolve("react-dom"))};
import {createInstance} from ${modulePath(require.resolve("i18next"))};
import {I18nextProvider} from ${modulePath(require.resolve("react-i18next"))};
import {ToolRow} from ${modulePath(join(root, "src/features/chat/transcript/ToolRow.tsx"))};
import {PermissionCard} from ${modulePath(join(root, "src/components/PermissionCard.tsx"))};
import {renderInteractions} from ${modulePath(join(root, "../../packages/remote-web/browser/transcript.tsx"))};
import {useAppStore} from ${modulePath(join(root, "src/stores/app-store.ts"))};
import {zhCN} from ${modulePath(join(root, "../../packages/i18n/src/locales/zh-CN/index.ts"))};
` + String.raw`
document.querySelector('script')?.remove();
const checks = [];
const check = (ok, message) => { if (!ok) throw Error(message); checks.push(message); };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const rowRoot = createRoot(document.getElementById('row'));
const permissionRoot = createRoot(document.getElementById('permission'));
const i18n = createInstance();
const code = 'text(await tools.Grep({pattern:"needle",path:"src"}));';
const call = {id:'script/read/1',name:'Grep',status:'ok',arguments:{pattern:'needle',path:'src'},
 startedAt:'2026-12-06T01:00:00.000Z',completedAt:'2026-12-06T01:00:00.012Z',durationMs:12};
const base = {id:'script',role:'tool',content:'',status:'complete',createdAt:call.startedAt,
 toolName:'exec',toolCallId:'script',toolStatus:'success',toolArgs:{code},
 toolResult:{content:[{type:'text',text:'fixture output'}],details:{status:'completed',calls:[call]}}};
const row = () => document.getElementById('row');
const header = () => row().querySelector('button[aria-expanded]');
const renderRow = message => flushSync(() => rowRoot.render(<I18nextProvider i18n={i18n}><ToolRow message={message}/></I18nextProvider>));
const copied = [], decisions = [];
Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text => {copied.push(text);}}});
(async () => {
 await i18n.init({lng:'zh-CN',resources:{'zh-CN':{translation:zhCN}},interpolation:{escapeValue:false}});
 useAppStore.setState({activeSessionId:'fixture',resolvePermission:async (...args) => {decisions.push(args);}});
 renderRow(base); await tick();
 check(header().getAttribute('aria-expanded') === 'false', 'script starts collapsed');
 check(header().textContent.includes(code), 'collapsed row previews code');
 check(!header().textContent.includes('命令'), 'script has its own action label');
 flushSync(() => header().click()); await tick();
 check(header().getAttribute('aria-expanded') === 'true', 'click opens script details');
 check(row().textContent.includes(code) && row().textContent.includes('fixture output'), 'source and output are visible');
 const details = row().querySelector('.exec-call-list');
 check(details?.textContent.includes('Grep') && details.textContent.includes('needle'), 'nested name and arguments are visible');
 check(details.textContent.includes('成功') && details.textContent.includes('12 毫秒'), 'nested outcome and duration are visible');
 check(details.textContent.includes(call.startedAt) && details.textContent.includes(call.completedAt), 'start and end times are visible');
 for (const button of row().querySelectorAll('.tool-row-copy')) { flushSync(() => button.click()); await tick(); }
 check(copied.includes(code) && copied.includes('fixture output'), 'copy retains full source and output');
 check(copied.some(text => text.includes('"arguments"') && text.includes('needle') && text.includes('durationMs')), 'call copy retains structured metadata');
 flushSync(() => header().click()); await tick();
 check(header().getAttribute('aria-expanded') === 'false', 'click collapses details');
 flushSync(() => header().click()); await tick();
 check(row().querySelector('.exec-call-list').textContent.includes('needle'), 'reopening retains nested details');
 renderRow({...base,toolStatus:'error',toolResult:{content:[{type:'text',text:'cancelled output'}],details:{status:'failed',calls:[
  {...call,status:'error',error:'permission denied'},{...call,id:'script/read/2',status:'cancelled'},
 ]}}}); await tick();
 check(row().textContent.includes('permission denied') && row().textContent.includes('已取消'), 'failed and cancelled reads stay visible');
 const permission = {sessionId:'fixture',requestId:'approval',toolCallId:'script',toolName:'exec',
  argsPreview:{code},risk:'high',reason:'Host reason',receivedAt:Date.now()};
 const renderPermission = value => flushSync(() => permissionRoot.render(<I18nextProvider i18n={i18n}><PermissionCard key={value.requestId} permission={value}/></I18nextProvider>));
 renderPermission(permission); await tick();
 const card = document.getElementById('permission');
 check(card.textContent.includes('此脚本') && card.textContent.includes('完全访问'), 'approval explains scope and full access');
 check(card.querySelectorAll('button').length >= 2 && !card.textContent.includes('允许本次对话'), 'script cannot request a chat grant');
 flushSync(() => [...card.querySelectorAll('button')].find(button => button.textContent === '允许一次').click()); await tick();
 check(decisions.length === 1 && decisions[0].join('|') === 'fixture|approval|allow-once', 'approval submits one script decision');
 renderPermission({...permission,requestId:'native',toolName:'Write'}); await tick();
 check(card.textContent.includes('允许本次对话'), 'other native tools keep chat grants');
 const remote = document.createElement('div'); document.body.append(remote);
 const renderRemote = toolName => flushSync(() => renderInteractions(remote, {item:{key:toolName,type:'approval',request:{
  id:'remote-approval',toolName,argsPreview:{code},allowedDecisions:['deny','allow-session','allow-once'],
 }},queued:0,busy:false,connected:true,resolve:async value => {decisions.push(value);return true;},onError:error => {throw error;}}));
 renderRemote('exec'); await tick();
 check(!remote.textContent.includes('允许本次对话') && remote.textContent.includes('下一次脚本'), 'remote script approval explains the same invocation scope');
 flushSync(() => [...remote.querySelectorAll('button')].find(button => button.textContent === '允许一次').click()); await tick();
 check(decisions[1]?.decision === 'allow-once' && decisions[1]?.approvalId === 'remote-approval', 'remote approval sends one invocation decision');
 renderRemote('Write'); await tick();
 check(remote.textContent.includes('允许本次对话'), 'remote native tools retain chat grants');
 flushSync(() => renderInteractions(remote,{item:null}));
 rowRoot.unmount(); permissionRoot.unmount();
 document.getElementById('results').textContent = JSON.stringify({checks});
})().catch(error => {document.getElementById('results').textContent = JSON.stringify({error:String(error),checks});});
`);
    const bundle = await build({
      root, configFile: false, logLevel: "error", esbuild: { jsx: "automatic" },
      resolve: { alias: [
        { find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") },
        { find: "react-i18next", replacement: require.resolve("react-i18next") },
      ] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "ExecToolRow", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find((item) => item.type === "chunk").code;
    const page = join(directory, "test.html");
    writeFileSync(page, `<!doctype html><html data-theme="light"><meta charset="utf-8"><style>${await loadStyles()}</style><div id="row" class="thread-content"></div><div id="permission"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script></html>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(directory, "profile")}`, "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(page).href], {
      encoding: "utf8", timeout: 45_000, maxBuffer: 12 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser fixture did not complete");
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.checks.length, 20);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
