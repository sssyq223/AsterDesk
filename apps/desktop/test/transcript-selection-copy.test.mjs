import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { build } from 'vite';
import WebSocket from 'ws';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = path => JSON.stringify(path.replaceAll('\\', '/'));

// Real transcript rows and context menu in isolated Chromium; only clipboard IO is substituted.
test('right-click Copy uses the current selection in real transcript rows', {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'transcript-selection-copy-'));
  let child, socket;
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, `
import {createRoot} from ${modulePath(require.resolve('react-dom/client'))};
import {flushSync} from ${modulePath(require.resolve('react-dom'))};
import {createInstance} from ${modulePath(require.resolve('i18next'))};
import {I18nextProvider} from ${modulePath(require.resolve('react-i18next'))};
import {MessageRow} from ${modulePath(join(root,'src/features/chat/transcript/MessageRow.tsx'))};
import {AssistantTurn} from ${modulePath(join(root,'src/features/chat/transcript/AssistantTurn.tsx'))};
import {TranscriptMenuProvider} from ${modulePath(join(root,'src/features/chat/transcript/TranscriptMenu.tsx'))};
` + String.raw`
const checks=[];
const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)};
const frame=()=>new Promise(requestAnimationFrame);
const root=createRoot(document.getElementById('root'));
let copied, message;
Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copied=text}}});
const i18n=createInstance();
const render=()=>flushSync(()=>root.render(<I18nextProvider i18n={i18n}><TranscriptMenuProvider>
 {message.role==='assistant' ? <AssistantTurn entry={{kind:'assistant-turn',id:message.id,parts:[{kind:'message',message}]}} isActive={false}/>
 : <MessageRow message={message} isRunning={false}/>}
 </TranscriptMenuProvider></I18nextProvider>));
const select=(el,start=0,end=el.textContent.length)=>{
 const range=document.createRange();
 const boundary=offset=>{const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let node;
  while(node=walker.nextNode()){if(offset<=node.length)return [node,offset];offset-=node.length;}throw Error('selection offset out of bounds');};
 range.setStart(...boundary(start));range.setEnd(...boundary(end));
 const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
};
const open=async el=>{el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:50,clientY:50}));await frame();await frame();check(!!document.querySelector('[data-context-menu-item="copy"]'),'copy menu opened');};
const copy=async()=>{document.querySelector('[data-context-menu-item="copy"]').click();await frame();};
window.resultPromise=(async()=>{
 await i18n.init({lng:'en',resources:{en:{translation:{chat:{copy:'Copy',copied:'Copied'}}}}});
 const path='C:\\Users\\LENOVO\\.asterdesk\\scratch\\97827c88-4744-4651-aefe-7102b7d9a7e3\\shots\\';
 message={id:'assistant-copy',role:'assistant',content:'Screenshots in '+String.fromCharCode(96)+path+String.fromCharCode(96)+' in five directories.',createdAt:'2026-11-14T01:34:36Z',status:'complete'};
 render();await frame();await frame();
 const code=document.querySelector('.prose-chat code');check(!!code,'real Markdown inline code rendered');
 select(code);await open(code);getSelection().removeAllRanges();await copy();
 check(copied===path,'only the selected Windows path survives menu focus');
 getSelection().removeAllRanges();await open(code);await copy();
 check(copied===message.content,'cleared selection copies whole answer, never stale SideAsk excerpt');
 const other=document.createElement('p');other.textContent='unrelated sentence';document.body.append(other);select(other);
 await open(code);await copy();check(copied===message.content,'selection outside this message is ignored');other.remove();
 message={...message,id:'user-copy',role:'user',content:'  selected line\n'+('long passage '.repeat(130))+'  '};
 render();await frame();await frame();
 const body=document.querySelector('.message-user-text > div');check(!!body,'real user text rendered');
 select(body);const selected=getSelection().toString();check(selected.length>1000,'selection exceeds SideAsk excerpt limit');
 await open(body);getSelection().removeAllRanges();await copy();
 check(copied===selected && copied.startsWith('  ') && copied.endsWith('  '),'multiline copy preserves whitespace and full length');
 select(body,2,10);await open(body);select(body,12,18);await copy();
 check(copied==='selected','selection is captured at menu opening, not action click');
 root.unmount();return {checks};
})().catch(error=>({error:String(error),stack:error.stack,checks}));
`);
    const bundle = await build({
      configFile: false, root, logLevel: 'silent', esbuild: { jsx: 'automatic' },
      resolve: { alias: [{ find: 'react/jsx-runtime', replacement: require.resolve('react/jsx-runtime') }, { find: 'react-i18next', replacement: require.resolve('react-i18next') }] },
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
      build: { write: false, minify: false, lib: { entry, name: 'TranscriptCommit', formats: ['iife'] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === 'chunk').code;
    const css = readFileSync(join(root, '../../packages/chat-ui/src/messages.css'), 'utf8');
    const page = join(dir, 'test.html');
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>${css}
body{margin:0;font:16px/24px sans-serif;--leading-chat:24px;--font-scale:1;--chat-prose-max-width:100%;--text-sm:13px}#root{width:600px}.message-bubble{max-width:100%}</style><div id="root"></div><script>${script.replaceAll('</script', '<\\/script')}</script>`);
    child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
      '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'profile')}`, 'about:blank'], {stdio:['ignore','ignore','pipe']});
    const endpoint = await new Promise((resolve, reject) => {
      let stderr='';
      child.stderr.on('data', data => { stderr+=data; const match=stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if(match) resolve(match[1]); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error('Browser exited '+code+': '+stderr)));
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
    let id=0; const pending=new Map();
    socket.on('message', raw=>{const msg=JSON.parse(raw);if(msg.id){const p=pending.get(msg.id);pending.delete(msg.id);msg.error?p.reject(msg.error):p.resolve(msg.result);}});
    const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{pending.set(++id,{resolve,reject});socket.send(JSON.stringify({id,method,params,sessionId}));});
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    await send('Page.enable',{},sessionId);
    const loaded=new Promise(resolve=>{const listener=raw=>{const msg=JSON.parse(raw);if(msg.method==='Page.loadEventFired'&&msg.sessionId===sessionId){socket.off('message',listener);resolve();}};socket.on('message',listener);});
    await send('Page.navigate',{url:pathToFileURL(page).href},sessionId); await loaded;
    const evaluated=await send('Runtime.evaluate',{expression:'window.resultPromise',awaitPromise:true,returnByValue:true},sessionId);
    assert.equal(evaluated.exceptionDetails,undefined,JSON.stringify(evaluated));
    const result=evaluated.result.value;
    assert.ok(result,'browser fixture result missing');
    assert.equal(result.error,undefined,JSON.stringify(result,null,2));
    console.log('Chromium assertions: '+result.checks.length);
  } finally {
    socket?.close();
    if(child && child.exitCode===null) { child.kill(); await new Promise(resolve=>child.once('exit',resolve)); }
    assert.equal(dirname(resolve(dir)),resolve(process.env.PI_SCRATCH_DIR ?? tmpdir()));
    assert.ok(basename(dir).startsWith('transcript-selection-copy-'));
    rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});
  }
});
