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
  skip: !existsSync(browser), timeout: 180_000,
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
import {ActivityGroup} from ${modulePath(join(root, "src/features/chat/transcript/ActivityGroup.tsx"))};
import {AssistantTurn} from ${modulePath(join(root, "src/features/chat/transcript/AssistantTurn.tsx"))};
import {TurnProcessLabel} from ${modulePath(join(root, "src/features/chat/transcript/TurnProcess.tsx"))};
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
 toolResult:{content:[{type:'text',text:'fixture output'}],details:{status:'completed',calls:[call,
   {...call,id:'script/read/2',name:'Read',arguments:{path:'src/App.tsx',offset:36,limit:11}}]}}};
const row = () => document.getElementById('row');
const header = () => row().querySelector('button[aria-expanded]');
const renderRow = message => flushSync(() => rowRoot.render(<I18nextProvider i18n={i18n}><ToolRow message={message}/></I18nextProvider>));
const copied = [], decisions = [];
Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text => {copied.push(text);}}});
(async () => {
 await i18n.init({lng:'zh-CN',resources:{'zh-CN':{translation:zhCN}},interpolation:{escapeValue:false}});
 useAppStore.setState({activeSessionId:'fixture',resolvePermission:async (...args) => {decisions.push(args);}});
 for (const toolName of ['Write','PatchEdit','Bash']) {
   const review = {...base,id:'review-'+toolName,toolName,toolStatus:'error',isError:true,toolDurationMs:1000,
     toolArgs:toolName==='Bash'?{command:'echo proposed'}:{path:'test.ts',content:'proposed'},
     toolResult:{details:{errorCode:'INSTRUCTIONS_REVIEW_REQUIRED'},
       content:[{type:'text',text:'Review the newly discovered project instructions.'}]}};
   renderRow(review); await tick();
   check(row().innerText.includes('需阅读规则') && row().innerText.includes('尚未执行'), toolName+' explains review before execution');
   check(!row().querySelector('.error,.is-error,.status-error') && !row().innerText.includes('失败'), toolName+' review has no error styling');
   check(row().querySelector('[role="region"]').getAttribute('aria-label').includes('尚未执行'), toolName+' exposes review status accessibly');
   header().click(); await tick();
   check(row().innerText.includes('代理需先阅读项目规则') && row().innerText.includes('Review the newly discovered'), toolName+' disclosure retains rules and explanation');
   renderRow({...review,toolResult:{details:{error:'real failure',code:'PERMISSION_DENIED'}}}); await tick();
   check(row().querySelector('.status-error') && row().textContent.includes('失败'), toolName+' real failures stay visible');
   renderRow({...review,toolStatus:'success',isError:false,toolResult:{details:{bytes:8}}}); await tick();
   check(!row().textContent.includes('需阅读规则'), toolName+' retry can complete normally');
   flushSync(() => rowRoot.render(<I18nextProvider i18n={i18n}><ActivityGroup embedded items={[{kind:'tool',message:review}]} isActive={false} turnActive={false} responseStarted={false}/></I18nextProvider>));
   check(row().innerText.includes('需阅读规则') && !row().innerText.includes('已写入文件'), toolName+' collapsed group names review');

 }
 renderRow(base); await tick();
 const renderTree = node => flushSync(() => rowRoot.render(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>));
 const send = event => flushSync(() => useAppStore.getState().handleAgentEvent({sessionId:'fixture',ts:10,event}));
 const assistant = {id:'writing',role:'assistant',status:'streaming',content:'',createdAt:call.startedAt};
 const path = 'dir/' + 'a'.repeat(180) + '.ts';
 const progress = {type:'write_progress',toolName:'Write',toolCallId:'write1',messageId:assistant.id,path,lines:99};
 const digits = (root = row()) => Array.from(root.querySelectorAll('.write-progress-count .odo-slot')).map(slot => {
   const raw = slot.querySelector('.odo-strip').style.transform;
   const percent = parseFloat(raw.slice(raw.indexOf('(') + 1));
   return String(Math.round(-(percent || 0) / 5) % 10);
 }).join('');
 const priorItem = {kind:'tool', message:{...base, id:'prior', toolName:'Read', toolCallId:'prior', toolArgs:{path:'src/App.tsx'}, toolResult:{content:[{type:'text',text:'ok'}],details:{status:'completed',calls:[call]}}}};
 const renderGroup = (options = {}) => renderTree(<ActivityGroup embedded items={options.items ?? [priorItem]} isActive={options.isActive ?? true} turnActive={options.turnActive ?? true} responseStarted={false}/>);
 const group = () => row().querySelector('.tool-activity-group');
 const groupHeader = () => group().querySelector('.tool-activity-header');
 const liveLabel = () => groupHeader().querySelector('.tool-activity-label');
 const liveCount = () => groupHeader().querySelector('.write-progress-total');
 send({type:'message_start',message:assistant});
 const before = useAppStore.getState();
 renderGroup({isActive:false, turnActive:false});
 const normalLabel = groupHeader().querySelector('.tool-activity-label');
 const normalColor = getComputedStyle(normalLabel).color;
 const normalFont = getComputedStyle(normalLabel).fontSize;
 send({type:'write_progress',toolName:'Write',toolCallId:'write1',messageId:assistant.id,lines:12});
 renderGroup();
 check(liveLabel()?.textContent === '正在写入文件' && digits() === '12', 'progress appears in the summary header even before the path streams');
 send(progress);
 renderGroup();
 check(liveLabel()?.textContent.startsWith('正在写入') && liveLabel().textContent.includes('aaa') && liveLabel().textContent.endsWith(' 文件'), 'live write label names the file in the existing tool summary row');
 check(row().querySelectorAll('.tool-activity-group').length === 1 && row().querySelectorAll('.write-progress-total').length === 1 && !row().querySelector('.tool-row.is-tool-running'), 'progress replaces the group summary instead of adding a separate row');
 const headerRect = groupHeader().getBoundingClientRect();
 const labelRect = liveLabel().getBoundingClientRect();
 const caretRect = groupHeader().querySelector('.tool-activity-caret').getBoundingClientRect();
 const countRect = liveCount().getBoundingClientRect();
 check(Math.abs(labelRect.top - countRect.top) < 6 && labelRect.right <= caretRect.left + 8 && caretRect.right < countRect.left && Math.abs(headerRect.right - countRect.right) < 4, 'label and disclosure caret stay on one row while the counter right-aligns to the edge');
 check(liveCount().textContent.startsWith('已生成') && liveCount().textContent.trim().endsWith('行') && digits() === '99', 'live count renders the current generated lines');
 check(getComputedStyle(liveLabel()).fontSize === normalFont && getComputedStyle(liveCount()).fontSize === normalFont && getComputedStyle(liveCount()).fontFamily === getComputedStyle(liveLabel()).fontFamily, 'counter shares the normal tool summary font');
 check(getComputedStyle(liveCount()).fontWeight === '400' && getComputedStyle(liveCount()).color === normalColor, 'counter keeps normal weight and the normal tool summary ink');
 check(group().classList.contains('is-tool-running'), 'the live write summary remains the running row');
 renderGroup({items:[{kind:'thinking', message:{...assistant, thinking:"Let's write it."}}]});
 check(liveLabel()?.textContent.startsWith('正在写入') && digits() === '99' && !row().querySelector('.tool-activity-thinking-inline'), 'thinking-only active group hosts live write progress inline on the same row');
 renderGroup();
 send({...progress,lines:100});
 await tick();
 check(useAppStore.getState() === before && liveLabel() !== null, 'tick preserves the store and live summary label');
 check(digits() === '100', 'count carries across digit places');
 check([liveLabel(), liveCount().querySelector('.write-progress-count')].every(node => getComputedStyle(node).animationName === 'none' && getComputedStyle(node).color === normalColor), 'write label and count keep steady ink without sweep or pulse');
 send({...progress, lines:238});
 await tick();
 const strips = [...liveCount().querySelectorAll('.odo-strip')];
 for (const strip of strips) for (const animation of strip.getAnimations()) animation.finish();
 const visibleDigits = strips.map(strip => {
   const slot = strip.parentElement.getBoundingClientRect();
   const digit = [...strip.children].find(child => Math.abs(child.getBoundingClientRect().top - slot.top) < 0.1);
   const fontSize = parseFloat(getComputedStyle(strip.parentElement).fontSize);
   return slot.height === Math.round(fontSize * 1.3) ? digit?.textContent : undefined;
 });
 check(visibleDigits.join('') === '238', 'settled units align with the other digits');
 send({...progress, lines:100});
 await tick();
 useAppStore.setState({activeSessionId:'other'}); renderGroup(); check(!row().querySelector('.write-progress-total'), 'different session has no preview');
 useAppStore.setState({activeSessionId:'fixture'}); renderGroup(); check(digits() === '100', 'returning restores the current count');
 send({type:'message_end',message:{...assistant,status:'complete'}});
 send({...progress,lines:101});
 check(digits() === '100', 'message completion freezes the last count');
 const running = {...base,id:'write-run',toolName:'Write',toolCallId:'write1',toolStatus:'running',status:'streaming',toolArgs:{path}};
 send({type:'tool_start',toolName:'Write',toolCallId:'write1',args:{path}});
 renderGroup({items:[{kind:'tool', message:running}]});
 check(row().querySelectorAll('.tool-activity-header').length === 1 && row().querySelectorAll('.write-progress-total').length === 1 && digits() === '100', 'execution keeps one count in the summary header without a duplicate row');
 const result = {details:{changeStats:{additions:3,deletions:2}}};
 send({type:'tool_end',toolName:'Write',toolCallId:'write1',result,isError:false});
 renderGroup({items:[{kind:'tool', message:{...running,status:'complete',toolStatus:'success',toolResult:result}}]});
 check(!row().querySelector('.write-progress-total') && !row().querySelector('.tool-row .write-progress-total'), 'execution completion removes the live count from both summary and detail rows');
 const assistant2 = {id:'writing2',role:'assistant',status:'streaming',content:'',createdAt:call.startedAt};
 const progress2 = {type:'write_progress',toolName:'Write',toolCallId:'write2',messageId:assistant2.id,path:'src/out.py',lines:12};
 send({type:'message_start',message:assistant2});
 send(progress2);
 const renderWriteTurn = content => renderTree(<AssistantTurn isActive entry={{id:'turn',startedAt:call.startedAt,parts:[
   {kind:'activity',items:[priorItem]},
   {kind:'message',message:{...assistant2,content}},
 ]}}/>);
 renderWriteTurn('');
 check(row().querySelectorAll('.tool-activity-group').length === 1 && groupHeader()?.querySelector('.write-progress-total') && !row().querySelector('.pending-write-activity'), 'empty streaming placeholder preserves the folded tool header');
 send({...progress2,lines:18});
 await tick();
 const units = row().querySelector('.odo-slot:last-child .odo-strip');
 check(getComputedStyle(units).transitionTimingFunction.startsWith('steps(6'), 'multi-line updates advance by whole digits');
 send(progress2);
 renderTree(<TurnProcessLabel timing={{startedAt:Date.now()}} status="running" count={0} liveWriteSessionId="fixture"/>);
 const fallbackLabel = () => row().querySelector('.turn-process-label');
 const fallbackCount = () => row().querySelector('.write-progress-total');
 check(fallbackLabel()?.textContent.includes('out.py') && fallbackCount()?.textContent.startsWith('已生成') && digits() === '12', 'turn summary row hosts progress when no activity group exists');
 check(row().querySelectorAll('.write-progress-total').length === 1 && !row().querySelector('.tool-row'), 'no standalone pending write row is added to the transcript');
 renderWriteTurn("New prose");
 const groupsAfterProse = row().querySelectorAll('.tool-activity-group');
 check(groupsAfterProse.length === 2 && !groupsAfterProse[0].querySelector('.write-progress-total') && groupsAfterProse[1].classList.contains('pending-write-activity') && groupsAfterProse[1].textContent.includes('out.py') && digits(groupsAfterProse[1]) === '12', 'pending write after prose renders at the tail instead of hijacking an earlier tool group');
 renderTree(null);
 renderRow(base); await tick();
 check(header().getAttribute('aria-expanded') === 'false', 'script starts collapsed');
 check(header().title === code, 'script hover uses the source rather than the compact row summary');
 check(header().textContent.includes('Grep × 1 · Read × 1') && !header().textContent.includes(code), 'collapsed row summarizes calls instead of JavaScript');
 check(!header().textContent.includes('命令'), 'script has its own action label');
 flushSync(() => header().click()); await tick();
 check(header().getAttribute('aria-expanded') === 'true', 'click opens script details');
 check(row().textContent.includes(code) && row().textContent.includes('fixture output'), 'source and output are visible');
 const details = row().querySelector('.exec-call-list');
 const [first,second] = details.querySelectorAll('details');
 check(first && second && !first.open && !second.open && !details.innerText.includes(call.startedAt), 'metadata starts folded');
 check(details.innerText.includes('needle') && details.innerText.includes('App.tsx') && details.innerText.includes('37–47'), 'targets distinguish calls and read ranges');
 check(details.innerText.includes('成功') && details.innerText.includes('12 毫秒'), 'nested outcome and duration are visible');
 check(row().textContent.indexOf(code) < row().textContent.indexOf('12 毫秒') && row().textContent.indexOf('12 毫秒') < row().textContent.indexOf('fixture output'), 'source precedes calls and script output');
 first.querySelector('summary').click(); await tick();
 check(first.open && !second.open && first.innerText.includes(call.startedAt) && first.innerText.includes(call.completedAt) && first.innerText.includes('"pattern"'), 'one call opens with full metadata');
 first.querySelector('summary').click(); await tick();
 check(!first.open && !second.open, 'call can close independently');
 for (const button of row().querySelectorAll('.tool-row-copy')) { flushSync(() => button.click()); await tick(); }
 check(copied.includes(code) && copied.includes('fixture output'), 'copy retains full source and output');
 check(copied.some(text => text.includes('"arguments"') && text.includes('needle') && text.includes('durationMs')), 'call copy retains structured metadata');
 flushSync(() => header().click()); await tick();
 check(header().getAttribute('aria-expanded') === 'false', 'click collapses details');
 flushSync(() => header().click()); await tick();
 check(row().querySelector('.exec-call-head').textContent.includes('needle'), 'reopening retains nested summaries');
 renderRow({...base,toolStatus:'error',toolResult:{content:[{type:'text',text:'cancelled output'}],details:{status:'failed',calls:[
  {...call,status:'error',error:'permission denied'},{...call,id:'script/read/2',status:'cancelled'},
 ]}}}); await tick();
 check(row().textContent.includes('permission denied') && row().textContent.includes('已取消'), 'failed and cancelled reads stay visible');
 const command = 'echo first\necho second';
 const shell = { ...base, id:'shell',toolName:'Bash',toolCallId:'shell',toolArgs:{command},toolDurationMs:1010,
   toolResult:{details:{stdout:'hello',stderr:'warning',exitCode:1}} };
 renderRow(shell); await tick();
 if (header().getAttribute('aria-expanded') === 'true') flushSync(() => header().click());
 const commandCopy = () => row().querySelector('.tool-row-head-copy');
 check(header().textContent.includes(command) && !!commandCopy(), 'command and copy stay in the head');
 flushSync(() => commandCopy().click()); await tick();
 check(copied.includes(command) && header().getAttribute('aria-expanded') === 'false', 'copy preserves line breaks without opening the row');
 flushSync(() => header().click()); await tick();
 const body = () => row().querySelector('.tool-row-body');
 check(body().textContent.includes('hello') && body().textContent.includes('warning') && !body().textContent.includes(command), 'shell body shows both channels without a second command');
 check(getComputedStyle(commandCopy()).display !== 'none' && row().querySelector('.tool-row-state.is-error').textContent.includes('失败'), 'expanded copy and failure remain visible with duration');
 renderRow({...shell,toolResult:{details:{stdout:'',stderr:'',exitCode:0}}}); await tick();
 check(!body().textContent.includes(command) && !body().textContent.includes('hello') && body().textContent.trim(), 'silent commands do not repeat arguments or show stale output');
 const showTool = async (toolName,toolArgs,toolResult,toolStatus='success') => {
   renderRow({...base,id:toolName,toolCallId:toolName,toolName,toolArgs,toolResult,toolStatus,toolDurationMs:1500}); await tick();
   if (header().getAttribute('aria-expanded') !== 'true') flushSync(() => header().click());
   await tick();
 };
 const folded = () => Array.from(body().querySelectorAll('details.tool-secondary'));
 await showTool('Read',{path:'src/file.ts',offset:15,limit:3},{details:{content:'file sample'}});
 check(body().textContent.includes('file sample') && folded().length === 1 && !body().textContent.includes('offset'), 'read shows content and folds range');
 folded()[0].querySelector('summary').click(); await tick();
 check(body().textContent.includes('offset') && body().textContent.includes('15'), 'range is available on demand');
 await showTool('mcp_lookup',{filters:{key:'input-value'}},{content:[{type:'text',text:'human answer'}],details:{trace:'trace-value'}});
 check(!header().textContent.includes('filters') && !header().textContent.includes('input-value'), 'no JSON preview');
 const [metadata,input] = folded();
 check(metadata && input && !metadata.open && !input.open && body().textContent.includes('human answer') && !body().textContent.includes('trace-value'), 'MCP answer precedes collapsed metadata and input');
 input.querySelector('summary').click(); await tick();
 check(input.textContent.includes('input-value') && !metadata.open, 'input opens without metadata');
 flushSync(() => input.querySelector('.tool-row-copy').click()); await tick();
 check(copied.some(value=>value.includes('input-value')), 'copy folded input');
 metadata.querySelector('summary').click(); await tick();
 check(metadata.textContent.includes('trace-value') && input.open, 'open both independently');
 await showTool('plugin_lookup',{filters:'alpha'},{details:{city:'Example City'}});
 check(body().textContent.includes('Example City') && folded().length===1, 'structured result stays visible without body text');
 for (const status of ['error','denied']) {
   await showTool('plugin_'+status,{filters:'alpha'},{details:{error:'example failure'}},status);
   check(body().textContent.includes('example failure') && !body().textContent.includes('alpha') && header().querySelector('.tool-row-status').textContent.includes('2s'), status+' stays visible with duration');
 }
 await showTool('Task',{agent:'explorer',task:'long request'},{content:[{type:'text',text:'task answer'}],details:{turns:3}});
 check(body().textContent.includes('task answer') && !body().textContent.includes('long request') && folded().length===2, 'task report precedes brief and counters');
 const permission = {sessionId:'fixture',requestId:'approval',toolCallId:'script',toolName:'exec',
  argsPreview:{code},risk:'high',reason:'Host reason',receivedAt:Date.now()};
 const renderPermission = value => flushSync(() => permissionRoot.render(<I18nextProvider i18n={i18n}><PermissionCard key={value.requestId} permission={value}/></I18nextProvider>));
 renderPermission(permission); await tick();
 const card = document.getElementById('permission');
 check(card.textContent.includes('此脚本') && card.textContent.includes('完全访问'), 'approval explains scope and full access');
 check(card.querySelectorAll('button').length >= 2 && !card.textContent.includes('允许本次对话'), 'script cannot request a chat grant');
 flushSync(() => [...card.querySelectorAll('button')].find(button => button.textContent === '允许一次').click()); await tick();
 check(decisions.length === 1 && decisions[0].join('|') === 'fixture|approval|allow-once', 'approval submits one script decision');
 renderPermission({...permission,requestId:'native',toolName:'Write',argsPreview:{path:'demo.txt',content:'proposed write'}}); await tick();
 check(card.textContent.includes('允许本次对话'), 'other native tools keep chat grants');
 check(card.innerText.includes('proposed write') && !card.querySelector('.tool-secondary'), 'approval keeps proposed content visible');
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
    const styles = (await loadStyles()).replace(/^@theme\s*\{/gm, ":root {");
    const page = join(directory, "test.html");
    writeFileSync(page, `<!doctype html><html data-theme="light"><meta charset="utf-8"><style>${styles}</style><div id="row" class="thread-content"></div><div id="permission"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script></html>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(directory, "profile")}`, "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(page).href], {
      encoding: "utf8", timeout: 45_000, maxBuffer: 12 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser fixture did not complete");
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.checks.length, 85);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
