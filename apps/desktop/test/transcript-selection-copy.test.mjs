import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { build } from 'vite';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const modulePath = path => JSON.stringify(path.replaceAll('\\', '/'));

// Real transcript rows and context menu in isolated Electron with clipboard and URL IO captured.
test('right-click Copy uses the current selection in real transcript rows', {
  timeout: 120000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'transcript-selection-copy-'));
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
const open=async el=>{el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:50,clientY:50,button:2,buttons:2,detail:1}));await frame();await frame();check(!!document.querySelector('[data-context-menu-item="copy"]'),'copy menu opened');};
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
 const url='https://example.org/project';
 const opened=[];
 window.piDesktop={invoke:async (_channel,{url})=>{opened.push(url);return {ok:true}}};
 message={...message,id:'user-link',content:url+'，看看这个群聊项目'};
 render();await frame();await frame();
 const link=document.querySelector('.chat-text-link');
 check(link?.textContent===url,'URL excludes the following Chinese punctuation');
 const bounds=document.createRange();bounds.selectNodeContents(link.parentElement);
 const {left,right,top,height}=bounds.getBoundingClientRect();
 const rect=link.getBoundingClientRect();
 window.linkFixture={opened,async copySelection(){copied=undefined;await open(link);await copy();return copied}};
 return {checks,url,content:message.content,start:left+1,end:right-1,linkEnd:rect.right-1,y:top+height/2};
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
    const css = ['src/styles/base.css', '../../packages/chat-ui/src/messages.css', 'src/styles/chat-links.css']
      .map(file => readFileSync(join(root, file), 'utf8')).join('\n');
    // Match the packaged renderer path so the real window identity check runs.
    await build({
      configFile: false, root, logLevel: 'silent',
      build: {
        ssr: join(root, 'electron/main/live-voice/microphone-permissions.ts'),
        outDir: join(dir, 'main'), emptyOutDir: false,
        rollupOptions: { output: { format: 'cjs', entryFileNames: 'permissions.cjs' } },
      },
    });
    mkdirSync(join(dir, 'renderer'));
    const page = join(dir, 'renderer/index.html');
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>${css}
body{margin:0;font:16px/24px sans-serif;--leading-chat:24px;--font-scale:1;--chat-prose-max-width:100%;--text-sm:13px}#root{width:600px}.message-bubble{max-width:100%}</style><div id="root"></div><script>${script.replaceAll('</script', '<\\/script')}</script>`);
    const main = join(dir, 'main.cjs');
    writeFileSync(main, `
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { join } = require('node:path');
app.setPath('userData', join(__dirname, 'profile'));
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const contents = win.webContents;
    const evaluate = expression => contents.executeJavaScript(expression);
    contents.debugger.attach();
    require('./main/permissions.cjs').installLiveMicrophonePermissionHandlers({
      targetSession: contents.session, getMainWindow: () => win, hasReservation: () => false,
    });
    await win.loadFile(join(__dirname, 'renderer/index.html'));
    const permission = name => evaluate('navigator.permissions.query({name:' + JSON.stringify(name) + '}).then(p=>p.state)');
    assert.equal(await permission('clipboard-write'), 'granted');
    assert.equal(await permission('clipboard-read'), 'denied');
    const result = await evaluate('window.resultPromise');
    assert.ok(result,'browser fixture result missing');
    assert.equal(result.error,undefined,JSON.stringify(result,null,2));
    const { start, end, linkEnd, y, url, content } = result;
    const mouse = (type, x) => contents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    const drag = async (from, to) => {
      await mouse('mousePressed', from);
      await mouse('mouseMoved', (from + to) / 2);
      await mouse('mouseMoved', to);
      await mouse('mouseReleased', to);
      return evaluate('getSelection().toString()');
    };
    assert.equal(await drag(end, start), content, 'drag left across the URL');
    assert.equal(await evaluate('linkFixture.copySelection()'), content);
    await evaluate('getSelection().removeAllRanges()');
    assert.equal(await drag(start, linkEnd), url, 'drag within the URL');
    assert.deepEqual(await evaluate('linkFixture.opened'), [], 'dragging never opens the URL');
    assert.equal(await evaluate('linkFixture.copySelection()'), url);
    await evaluate('getSelection().removeAllRanges()');
    await mouse('mousePressed', start);
    await mouse('mouseReleased', start);
    assert.deepEqual(await evaluate('linkFixture.opened'), [url], 'a plain click still opens the URL');
    assert.equal(await evaluate('linkFixture.copySelection()'), content, 'cleared selection copies the whole message');
    app.quit();
}).catch(error => { console.error(error); app.exit(1); });
`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    execFileSync(require('electron'), [main], { env, timeout: 45000, windowsHide: true });
  } finally {
    assert.equal(dirname(resolve(dir)),resolve(process.env.PI_SCRATCH_DIR ?? tmpdir()));
    assert.ok(basename(dir).startsWith('transcript-selection-copy-'));
    rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});
  }
});
