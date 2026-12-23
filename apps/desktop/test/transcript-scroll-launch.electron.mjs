// Isolated launch-flag -> sandboxed preload -> renderer -> real IPC -> disk acceptance.
// Uses synthetic UUID sessions and a throwaway Electron profile; no production instance or provider.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const require=createRequire(import.meta.url);
const {build}=createRequire(require.resolve('vite/package.json'))('esbuild');
const desktop=fileURLToPath(new URL('..',import.meta.url));
const root=mkdtempSync(join(process.env.PI_SCRATCH_DIR??tmpdir(),'scroll-launch-'));
const source=p=>JSON.stringify(join(desktop,p).replaceAll('\\','/'));
try {
  await build({entryPoints:[join(desktop,'electron/preload/index.ts')],outfile:join(root,'preload.cjs'),bundle:true,platform:'node',format:'cjs',external:['electron'],logLevel:'silent'});
  writeFileSync(join(root,'renderer.jsx'),`
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {flushSync} from ${JSON.stringify(require.resolve('react-dom'))};
import {useRef} from ${JSON.stringify(require.resolve('react'))};
import {useTranscriptScrollDiagnostics} from ${source('src/features/chat/transcript/hooks/useTranscriptScrollDiagnostics.ts')};
const ids=['49853886-7335-414a-adeb-c09ac9bf5efa','941f0180-b867-4b9c-8222-6a53119d0a93'];
let active=0,height=100;
function Pane({id,visible}) {
 const scroller=useRef(null),content=useRef(null),manual=useRef(false),pinned=useRef(true),reserve=useRef(false),runway=useRef(0),dockPending=useRef(null);
 useTranscriptScrollDiagnostics({sessionId:id,visible,running:true,scroller,content,manual,pinned,reserve,runway,dockPending});
 return <div style={{contentVisibility:visible?'visible':'hidden'}}><div ref={scroller} style={{height:300,overflow:'auto'}}><div ref={content}><div className="message-row user" data-message-id="private-user-row" style={{height}}>Synthetic private text must never be logged</div><div className="assistant-turn" data-message-id="private-answer-row" style={{height:1100}}>Private answer</div></div></div></div>;
}
const root=createRoot(document.getElementById('root'));
const render=()=>flushSync(()=>root.render(<>{ids.map((id,i)=><Pane key={id} id={id} visible={i===active}/>)}</>));
render();
window.probe={read:()=>window.asterdeskTranscriptScroll.read(),switch:()=>{active=1-active;render();},expand:()=>{height+=259;render();},stop:()=>window.asterdeskTranscriptScroll.stop()};
`);
  await build({entryPoints:[join(root,'renderer.jsx')],outfile:join(root,'renderer.js'),bundle:true,platform:'browser',format:'iife',jsx:'automatic',nodePaths:[join(desktop,'node_modules')],define:{'process.env.NODE_ENV':'"production"'},logLevel:'silent'});
  writeFileSync(join(root,'fixture.html'),'<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>');
  writeFileSync(join(root,'entry.ts'),`
import assert from 'node:assert/strict';
import {app,BrowserWindow,ipcMain} from 'electron';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {registerDiagnosticsIpc} from ${source('electron/main/ipc/diagnostics-ipc.ts')};
import {IPC} from '@asterdesk/shared';
const root=${JSON.stringify(root)},enabled=app.commandLine.hasSwitch('scroll-diagnostics');
const directory=join(root,enabled?'enabled':'disabled');
app.setPath('userData',directory);app.setPath('sessionData',directory);
const result={enabled,checks:[]};
function finish(code,error){if(error)result.error=String(error.stack||error);writeFileSync(join(directory,'result.json'),JSON.stringify(result));app.exit(code)}
process.on('uncaughtException',e=>finish(1,e));
setTimeout(()=>finish(1,Error('launch test timed out')),20000).unref();
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:900,height:800,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,preload:join(root,'preload.cjs'),additionalArguments:enabled?['--asterdesk-scroll-diagnostics']:[]}});
 let accepted;const written=new Promise(resolve=>{accepted=resolve});
 const registrar={
  handle:(channel,handler)=>ipcMain.handle(channel,async(_event,...args)=>({ok:true,data:await handler(...args)})),
  handleWithEvent:(channel,handler)=>ipcMain.handle(channel,async(event,...args)=>{try{const data=await handler(event,...args);if(data===true)accepted();return {ok:true,data}}catch(e){return {ok:false,error:{code:'PERMISSION_DENIED',message:String(e.message)}}}}),
  assertMainWindowSender:event=>{assert.equal(event.sender.id,win.webContents.id);assert.equal(event.senderFrame,win.webContents.mainFrame)}
 };
 registerDiagnosticsIpc({registrar,dataDir:directory,stripWinLongPrefix:p=>p,isDeveloperMode:()=>false,getMainWindow:()=>win});
 const other=new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,preload:join(root,'preload.cjs')}});
 await other.loadURL('about:blank');
 const denied=await other.webContents.executeJavaScript('window.piDesktop.invoke(window.piDesktop.channels.invoke.scrollDiagnostics,{bad:true})');
 assert.equal(denied.ok,false);assert.equal(denied.error.code,'PERMISSION_DENIED');other.destroy();
 result.checks.push('another window cannot invoke the diagnostic writer');
 await win.loadFile(join(root,'fixture.html'));
 const initial=await win.webContents.executeJavaScript('window.probe.read()');
 assert.equal(initial.enabled,enabled);assert.equal(initial.samples.length>0,enabled);result.checks.push('launch flag controls first-layout capture without DevTools');
 await win.webContents.executeJavaScript('window.probe.switch();window.probe.switch();');
 await win.webContents.executeJavaScript('window.probe.expand();new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
 const file=join(directory,'logs/scroll-diagnostics.jsonl');
 if(enabled){
  await written;
  const lines=readFileSync(file,'utf8').trim().split('\\n').map(JSON.parse);
  const samples=lines.flatMap(line=>line.samples);
  assert.ok(samples.some(s=>s.source==='capture-start'));
  assert.ok(samples.some(s=>s.visible===false));
  assert.equal(new Set(samples.map(s=>s.sessionId)).size,2);
  const output=readFileSync(file,'utf8');
  assert.equal(output.includes('Synthetic private text'),false);
  assert.equal(output.includes('private-user-row'),false);
  assert.equal(output.includes('private-answer-row'),false);
  const rowDiffs=samples.flatMap(s=>s.rowDiff?.rows??[]);
  assert.ok(rowDiffs.some(r=>r.change==='changed'&&Math.abs(r.height-r.beforeHeight-259)<0.01),'259px growing row persisted');
  assert.ok(rowDiffs.some(r=>r.change==='changed'&&Math.abs(r.top-r.beforeTop-259)<0.01&&r.height===r.beforeHeight),'displaced row distinguished from growing row');
  result.checks.push('259px row growth and following-row displacement survive real IPC and disk');
  result.checks.push('automatic timer persists both switched sessions through real sandboxed IPC');
  result.checks.push('hidden panes and privacy allowlist survive the complete launch path');
 }else{
  const response=await win.webContents.executeJavaScript('window.piDesktop.invoke(window.piDesktop.channels.invoke.scrollDiagnostics,{bad:true})');
  assert.deepEqual(response,{ok:true,data:false});assert.equal(existsSync(file),false);
  result.checks.push('normal launch rejects writes and creates no diagnostic log');
 }
 win.destroy();finish(0);
}).catch(e=>finish(1,e));
`);
  await build({entryPoints:[join(root,'entry.ts')],outfile:join(root,'main.cjs'),bundle:true,platform:'node',format:'cjs',external:['electron'],nodePaths:[join(desktop,'node_modules')],logLevel:'silent'});
  for(const enabled of [false,true]){
    const directory=join(root,enabled?'enabled':'disabled');mkdirSync(directory);
    const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
    const child=spawn(require('electron'),[join(root,'main.cjs'),...(enabled?['--scroll-diagnostics']:[])],{env,stdio:['ignore','pipe','pipe']});
    let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve)});
    const result=existsSync(join(directory,'result.json'))?JSON.parse(readFileSync(join(directory,'result.json'),'utf8')):null;
    assert.equal(code,0,JSON.stringify({result,output}));assert.ok(result);assert.equal(result.error,undefined);
    console.log(JSON.stringify(result));
  }
}finally{rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:200});}
