import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';
import { mobileClientHtml } from '../../../packages/remote-web/dist/mobile-client.js';

const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
test('mobile list and settings use the space above navigation and keep their last item reachable', { skip: !existsSync(browser), timeout: 30000 }, async () => {
  const html = mobileClientHtml({ appVersion: 'test', subprotocol: 'racp.v1' });
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const chrome = script.slice(script.indexOf('const TAB_MSG_ICON='), script.indexOf('function syncThemeSwitch('));
  assert.ok(chrome.includes('function injectMobileChrome()'));
  const placeholder = script.slice(script.indexOf('function syncComposerPlaceholder('), script.indexOf('function syncHeaderState('));
  assert.ok(placeholder.includes('function syncComposerPlaceholder()'));
  const directory = mkdtempSync(join(tmpdir(), 'asterdesk-bottom-navigation-'));
  const fixture = html.replace(/<script>[\s\S]*<\/script>/, `<style>#tabbar,.session-drawer{transition:none!important}</style><script>
    window.fixtureErrors=[];
    window.addEventListener('error',event=>window.fixtureErrors.push(event.message));
    const $=selector=>document.querySelector(selector),mountSheetControls=()=>{},currentSessionMeta=null;
    ${placeholder}
    ${chrome}
    injectMobileChrome();
    const app=$('#app'),drawer=$('#sessionDrawer'),list=$('#drawerMain'),settings=$('#mobileSettings'),sessions=$('#sessions');
    app.hidden=false;drawer.hidden=false;
    sessions.innerHTML=Array.from({length:40},(_,i)=>'<div style="height:64px;flex:none">Session '+i+'</div>').join('');
    settings.innerHTML=Array.from({length:40},(_,i)=>'<div style="height:64px;flex:none">Setting '+i+'</div>').join('');
    window.fixtureReady=true;
  </script>`);
  const file = join(directory, 'preview.html');
  writeFileSync(file, fixture);
  const edge = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir='+join(directory,'profile'), 'about:blank'], { stdio: 'ignore' });
  const browserClosed = new Promise(resolve => edge.once('close',resolve));
  let socket;
  try {
    let port;
    for (let i=0;i<100;i++) {
      try { port=readFileSync(join(directory,'profile/DevToolsActivePort'),'utf8').split('\n')[0];break; }
      catch { await new Promise(resolve=>setTimeout(resolve,50)); }
    }
    assert.ok(port,'browser debugging endpoint is ready');
    const version=await (await fetch('http://127.0.0.1:'+port+'/json/version')).json();
    socket=new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
    let id=0;
    const pending=new Map();
    socket.onmessage=event=>{const value=JSON.parse(event.data);const item=pending.get(value.id);if(item){pending.delete(value.id);value.error?item.reject(Error(JSON.stringify(value.error))):item.resolve(value.result);}};
    const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const n=++id;pending.set(n,{resolve,reject});socket.send(JSON.stringify({id:n,method,params,sessionId}));});
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    const call=(method,params)=>send(method,params,sessionId);
    const evaluate=async expression=>{const value=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});assert.equal(value.exceptionDetails,undefined,JSON.stringify(value.exceptionDetails));return value.result.value;};
    await call('Page.navigate',{url:pathToFileURL(file).href});
    let ready=false;
    for(let i=0;i<100;i++){ready=await evaluate('!!window.fixtureReady');if(ready)break;await new Promise(resolve=>setTimeout(resolve,50));}
    assert.ok(ready,'navigation fixture is ready: '+JSON.stringify(await evaluate('window.fixtureErrors')));
    for(const width of [390,600]) {
      await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:true});
      for(const theme of ['light','dark'])for(const safe of [0,34])for(const fontSize of [10.5,18])for(const view of ['list','settings']) {
        await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)};
          document.documentElement.style.setProperty('--mobile-tab-offset',${JSON.stringify((10+safe)+'px')});
          document.querySelectorAll('#tabbar .tab').forEach(tab=>tab.style.fontSize=${JSON.stringify(fontSize+'px')});
          document.body.dataset.view=app.dataset.view=${JSON.stringify(view)};
          list.hidden=${view!=='list'};settings.hidden=${view!=='settings'};`);
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const state=await evaluate(`(()=>{
          const port=${view==='list'?'sessions':'settings'},bar=$('#tabbar');
          const bounds=port.getBoundingClientRect(),nav=bar.getBoundingClientRect();
          let paintsBelow=false;
          for(const fraction of [0,.5,1]){
            port.scrollTop=(port.scrollHeight-port.clientHeight)*fraction;
            for(const y of [nav.top+2,nav.bottom-2,innerHeight-2])if(port.contains(document.elementFromPoint(20,y)))paintsBelow=true;
          }
          const last=port.lastElementChild.getBoundingClientRect();
          return {gap:nav.top-bounds.bottom,scrolls:port.scrollHeight>port.clientHeight,paintsBelow,lastVisible:last.top>=bounds.top&&last.bottom<=bounds.bottom,bodyWidth:document.body.scrollWidth};
        })()`);
        const context=JSON.stringify({width,theme,safe,fontSize,view,...state});
        assert.ok(Math.abs(state.gap)<=1, 'scrollport meets navigation without a blank strip: '+context);
        assert.ok(state.scrolls,'content scrolls: '+context);
        assert.equal(state.paintsBelow,false,'no text paints below navigation: '+context);
        assert.ok(state.lastVisible,'last item fully reachable: '+context);
        assert.ok(state.bodyWidth<=width,'no horizontal overflow: '+context);
      }
    }
    if(process.env.ASTERDESK_NAV_PREVIEW){
      writeFileSync(process.env.ASTERDESK_NAV_PREVIEW,fixture);
      await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
      await evaluate("document.documentElement.dataset.theme='light';document.documentElement.style.setProperty('--mobile-tab-offset','10px');document.body.dataset.view=app.dataset.view='list';list.hidden=false;settings.hidden=true;document.querySelectorAll('#tabbar .tab').forEach(tab=>tab.style.fontSize='10.5px');sessions.scrollTop=210;");
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      const {data}=await call('Page.captureScreenshot',{format:'png'});
      writeFileSync(process.env.ASTERDESK_NAV_PREVIEW.replace(/\.html$/,'.png'),Buffer.from(data,'base64'));
    }
  } finally {
    await closeFixtureBrowser(edge,socket,browserClosed);
    rmSync(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
});
