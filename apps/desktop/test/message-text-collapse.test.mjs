import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';
import { build } from 'vite';
import WebSocket from 'ws';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = path => JSON.stringify(path.replaceAll('\\', '/'));


// Production MessageRow and CSS in isolated Chromium; clipboard is the external seam.
test('long message bubbles default to eight visual lines and preserve full copy and edit', {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'message-collapse-'));
  let child, socket, browserClosed;
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, `
import {createRoot} from ${modulePath(require.resolve('react-dom/client'))};
import {flushSync} from ${modulePath(require.resolve('react-dom'))};
import {createInstance} from ${modulePath(require.resolve('i18next'))};
import {I18nextProvider} from ${modulePath(require.resolve('react-i18next'))};
import {MessageRow} from ${modulePath(join(root,'src/features/chat/transcript/MessageRow.tsx'))};
import {DisclosureAnchorContext} from ${modulePath(join(root,'src/lib/disclosure-anchor-context.ts'))};
` + String.raw`
const checks=[];
const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)};
const frame=()=>new Promise(requestAnimationFrame);
const root=createRoot(document.getElementById('root'));
let keyboardReady;
window.keyboardReady=new Promise(resolve=>{keyboardReady=resolve});
let message, copied='', anchors=[];
Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copied=text}}});
const i18n=createInstance();
const render=()=>flushSync(()=>root.render(<I18nextProvider i18n={i18n}>
 <DisclosureAnchorContext.Provider value={element=>anchors.push(element.className)}>
  <MessageRow key={message.id} message={message} isRunning={false}/>
 </DisclosureAnchorContext.Provider></I18nextProvider>));
const preview=()=>document.querySelector('.message-text-preview');
const toggle=()=>document.querySelector('.message-text-toggle');
const height=()=>preview().getBoundingClientRect().height;
const make=(id,content,extra={})=>({id,role:'user',content,createdAt:'2026-11-13T00:00:00Z',...extra});
window.resultPromise=(async()=>{
 await i18n.init({lng:'en',resources:{en:{translation:{chat:{expandMessage:'Expand',collapseMessage:'Collapse',copy:'Copy',editMessage:'Edit',cancel:'Cancel'}}}}});
 const full=Array.from({length:24},(_,i)=>'Line '+(i+1)+' of the long message').join('\n');
 for(const session of [false,true]){
  message=make(session?'session':'human',full,session?{sessionMessage:{kind:'message',sourceSessionId:'source',sourceTitle:'Other agent'}}:{});
  let mountReads=0;const originalRect=Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect=function(){if(this.matches('.message-text-preview,.message-text-preview > div'))mountReads++;return originalRect.call(this)};
  try{render()}finally{Element.prototype.getBoundingClientRect=originalRect}
  check(mountReads===0,'message mount does not force synchronous layout');
  const initialRowHeight=document.querySelector('.message-row').getBoundingClientRect().height;
  await frame();await frame();
  check(Math.abs(document.querySelector('.message-row').getBoundingClientRect().height-initialRowHeight)<.1,'cold mount disclosure does not change row height: '+session);
  check(height()<=192.5,'at most eight visual lines: '+session);
  check(toggle()?.getAttribute('aria-expanded')==='false','collapsed by default: '+session);
  check(preview().textContent===full,'presentation preserves full text: '+session);
  const previewRect=preview().getBoundingClientRect(),controlRect=toggle().getBoundingClientRect();
  check(controlRect.top>=previewRect.top && controlRect.bottom<=previewRect.bottom+.1,'collapsed control stays inside preview: '+session);
  check(getComputedStyle(preview()).maskImage!=='none','collapsed preview fades text behind control: '+session);
  document.querySelector('[aria-label="Copy"]').click();await frame();
  check(copied===full,'copy includes hidden lines: '+session);
  toggle().click();await frame();
  check(height()>192 && toggle().textContent.includes('Collapse'),'expand displays full text: '+session);
  check(getComputedStyle(toggle()).position==='static' && getComputedStyle(preview()).maskImage==='none','expanded text has no overlay or fading: '+session);
  check(anchors.at(-1).includes('message-text-preview'),'expand preserves the visible beginning');
  toggle().click();await frame();
  check(height()<=192.5 && toggle().getAttribute('aria-expanded')==='false','collapse returns to eight lines');
  check(anchors.at(-1)==='message-text-toggle','collapse hands clicked control to scroll owner');
  document.querySelector('[aria-label="Edit"]').click();await frame();
  check(document.querySelector('textarea')?.value===full,'editing receives all lines: '+session);
 }
 for(const lines of [1,8,9]){
  message=make('lines-'+lines,Array.from({length:lines},()=> 'A short line').join('\n'));render();await frame();await frame();
  check(Boolean(toggle())===(lines>8),'exact line threshold '+lines);
 }
 message=make('wrapped','word '.repeat(100));render();await frame();await frame();
 const host=document.getElementById('root');host.style.width='260px';await frame();await frame();
 check(toggle() && height()<=192.5,'soft-wrapped narrow text is collapsed');
 host.style.width='1800px';await frame();await frame();
 check(!toggle(),'width growth removes unnecessary toggle');
 host.style.width='260px';await frame();await frame();
 check(toggle()?.getAttribute('aria-expanded')==='false','width shrink restores collapsed preview');
 host.style.fontSize='24px';host.style.setProperty('--leading-chat','36px');await frame();await frame();
 check(height()<=288.5 && height()>192,'eight-line limit follows font scaling');
 toggle().click();await frame();await frame();
 host.style.display='none';await frame();await frame();
 host.style.display='block';await frame();await frame();
 check(toggle()?.getAttribute('aria-expanded')==='true','hidden pane preserves expansion on reveal');
 message={...message,content:'Short replacement'};render();await frame();await frame();
 check(!toggle(),'content update removes unnecessary disclosure without remount');
 message={...message,content:full};render();await frame();await frame();
 check(toggle()?.getAttribute('aria-expanded')==='true','updated long text retains expansion');
 // Hidden panes have zero geometry until selected. Read row height immediately
 // after reveal, before ResizeObserver has inserted the disclosure button.
 document.getElementById('root').style.display='none';
 message=make('hidden-long',full);render();await frame();await frame();
 check(!document.querySelector('.message-text-toggle'),'hidden pane has not measured overflow');
 document.getElementById('root').style.display='block';
 const revealHeight=document.querySelector('.message-row.user').getBoundingClientRect().height;
 await frame();await frame();
 check(Boolean(document.querySelector('.message-text-toggle')),'revealed pane measures long message');
 const settledHeight=document.querySelector('.message-row.user').getBoundingClientRect().height;
 check(Math.abs(settledHeight-revealHeight)<.1,'Hidden pane disclosure must not change row height: '+revealHeight+' -> '+settledHeight);
 message=make('reply',full,{role:'assistant'});render();await frame();await frame();
 check(!preview()&&!toggle(),'ordinary assistant reply is not clipped');
 message=make('keyboard',full);render();await frame();await frame();
 toggle().focus();
 keyboardReady();
 await new Promise(resolve=>{window.finishKeyboard=resolve});
 await frame();
 check(toggle().getAttribute('aria-expanded')==='false','Space collapses the native disclosure button');
 check(document.activeElement===toggle(),'keyboard toggling preserves control focus');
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
    // Observe close immediately: it includes stdio release and cannot race cleanup.
    browserClosed = new Promise(resolve => child.once('close', resolve));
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
    const ready=await send('Runtime.evaluate',{expression:'Promise.race([window.keyboardReady.then(()=>true),window.resultPromise.then(()=>false)])',awaitPromise:true,returnByValue:true},sessionId);
    if(ready.result?.value===true){
      await send('Page.bringToFront',{},sessionId);
      await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'},sessionId);
      await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13},sessionId);
      const expanded=await send('Runtime.evaluate',{expression:'new Promise(resolve=>requestAnimationFrame(()=>resolve(document.querySelector(".message-text-toggle").getAttribute("aria-expanded"))))',awaitPromise:true,returnByValue:true},sessionId);
      assert.equal(expanded.result.value,'true','Enter expands the native disclosure button');
      for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:' ',code:'Space',windowsVirtualKeyCode:32},sessionId);
      await send('Runtime.evaluate',{expression:'window.finishKeyboard()'},sessionId);
    }
    const evaluated=await send('Runtime.evaluate',{expression:'window.resultPromise',awaitPromise:true,returnByValue:true},sessionId);
    assert.equal(evaluated.exceptionDetails,undefined,JSON.stringify(evaluated));
    const result=evaluated.result.value;
    assert.ok(result,'browser fixture result missing');
    assert.equal(result.error,undefined,JSON.stringify(result,null,2));
    console.log('Chromium assertions: '+result.checks.length);
  } finally {
    await closeFixtureBrowser(child, socket, browserClosed);
    rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});
    assert.equal(existsSync(dir), false, 'fixture browser profile and page must be removed');
  }
});
