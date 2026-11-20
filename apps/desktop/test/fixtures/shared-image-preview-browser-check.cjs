// Isolated Chromium check: real preview adapters, dialog, store and context menu.
// Only the native clipboard bridge and download navigation are intercepted.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const http = require('node:http');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../../../..').replaceAll('\\', '/');
const { build } = require(require.resolve('esbuild', { paths: [root + '/packages/remote-web'] }));

(async () => {
  assert.ok(process.env.PI_SCRATCH_DIR, 'Set PI_SCRATCH_DIR to an isolated output directory');
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR, 'shared-preview-'));
  const entry = `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import i18n from 'i18next';
    import {initReactI18next} from 'react-i18next';
    import {Markdown} from '${root}/apps/desktop/src/components/Markdown';
    import {ImageLightbox} from '${root}/apps/desktop/src/components/ImageLightbox';
    import {ComposerImagePreview} from '${root}/apps/desktop/src/features/chat/composer/ComposerImagePreview';
    i18n.use(initReactI18next).init({lng:'en', resources:{en:{translation:{}}}, initImmediate:false});
    window.copies=[]; window.downloads=[]; window.imageReads=[];
    window.piDesktop={invoke:async(channel,...args)=>{if(channel==='asterdesk/fs/readImageDataUrl'){window.imageReads.push(args[0].ref);return {ok:true,data:{kind:'image',dataUrl:canvas.toDataURL()}};}if(channel==='asterdesk/clipboard/writeImage')window.copies.push(args);return {ok:true,data:{ok:true}};}};
    const nativeClick=HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click=function(){if(this.download){window.downloads.push(this.download);return;}return nativeClick.call(this);};
    const canvas=document.createElement('canvas');canvas.width=100;canvas.height=50;
    canvas.getContext('2d').fillRect(0,0,100,50);
    const images=[{id:'0',name:'first.png',dataUrl:canvas.toDataURL()},{id:'1',name:'second.png',dataUrl:canvas.toDataURL()}];
    function App(){
      const [mode,setMode]=useState(null),[index,setIndex]=useState('0');
      const [restore,setRestore]=useState(()=>()=>{});
      const open=(mode,event)=>{const opener=event.currentTarget;opener.focus();setRestore(()=>()=>opener.focus());setIndex('0');setMode(mode);};
      const close=()=>setMode(null);
      return <><div id='markdown'><Markdown source={'![Generated](C:/Users/test/.asterdesk/scratch/session/generated.png)'}/></div><button id='draft' onClick={e=>open('draft',e)}>Draft</button><button id='sent' onClick={e=>open('sent',e)}>Sent</button>
        {mode==='draft'?<ComposerImagePreview controller={{preview:{id:index,images,source:{status:'ready',src:images[Number(index)].dataUrl},restoreFocus:restore},close,select:setIndex,retry:()=>{}}}/>:null}
        {mode==='sent'?<ImageLightbox images={images} onClose={close}/>:null}</>;
    }
    createRoot(document.getElementById('root')).render(<App/>);
  `;
  await build({stdin:{contents:entry,resolveDir:root+'/apps/desktop',loader:'tsx'},bundle:true,platform:'browser',format:'iife',outfile:dir+'/app.js',jsx:'automatic',logLevel:'silent',loader:{'.woff':'dataurl','.woff2':'dataurl','.ttf':'dataurl'}});
  const { loadStyles } = await import(pathToFileURL(root+'/apps/desktop/test/helpers/styles.mjs'));
  fs.writeFileSync(dir+'/base.css', await loadStyles());
  const server = http.createServer((req,res)=>{
    const name=req.url==='/'?'index.html':req.url.slice(1);
    if(!['index.html','base.css','app.css','app.js'].includes(name)){res.writeHead(404);res.end();return;}
    res.setHeader('Content-Type',name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html');
    res.end(fs.readFileSync(path.join(dir,name)));
  });
  fs.writeFileSync(dir+'/index.html','<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="base.css"><link rel="stylesheet" href="app.css"><div id="root"></div><div id="hover-reference" style="background:var(--ds-bg-hover)"></div><script src="app.js"></script>');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser = spawn(process.env.ASTERDESK_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    ['--headless=new','--remote-debugging-port=0','--user-data-dir='+dir+'/profile','--no-first-run','--disable-background-networking','about:blank'],{stdio:'ignore',windowsHide:true});
  let ws, call;
  try {
    const portFile=dir+'/profile/DevToolsActivePort';
    for(let i=0;!fs.existsSync(portFile)&&i<100;i++)await new Promise(r=>setTimeout(r,100));
    const port=fs.readFileSync(portFile,'utf8').split(/\r?\n/)[0];
    const targets=await (await fetch('http://127.0.0.1:'+port+'/json')).json();
    ws=new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
    let id=0;const pending=new Map();const errors=[];
    ws.onmessage=event=>{const r=JSON.parse(event.data);if(r.method==='Runtime.exceptionThrown'){errors.push(r.params.exceptionDetails.text);console.error(r.params.exceptionDetails.exception?.description||r.params.exceptionDetails.text);}if(!r.id)return;const p=pending.get(r.id);pending.delete(r.id);r.error?p.reject(Error(JSON.stringify(r.error))):p.resolve(r.result);};
    call=(method,params={})=>new Promise((resolve,reject)=>{pending.set(++id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
    const evaluate=async expression=>{
      const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);
      return r.result.value;
    };
    const wait=async expression=>{try{return await evaluate(`new Promise((resolve,reject)=>{const end=performance.now()+5000;function check(){if(${expression})return resolve(true);if(performance.now()>end)return reject(Error('condition timed out'));requestAnimationFrame(check)}check()})`);}catch(error){throw Error(expression+': '+error.message);}};
    await call('Runtime.enable');await call('DOM.enable');await call('CSS.enable');
    await call('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/'});
    await wait('document.querySelector("#draft")');
    await wait('document.querySelector("#markdown img.chat-image-local")?.naturalWidth===100');
    assert.deepEqual(await evaluate('window.imageReads'),['C:/Users/test/.asterdesk/scratch/session/generated.png']);
    await evaluate('document.querySelector("#markdown img").click()');
    await wait('document.querySelector("dialog[open] img")?.naturalWidth===100');
    await evaluate('document.querySelector(".image-preview-header button").click()');
    await wait('!document.querySelector("dialog[open]")');
    assert.equal(await evaluate('document.activeElement.matches("#markdown img")'),true);
    const snapshots={};
    for(const theme of ['light','dark'])for(const mode of ['draft','sent']) {
      await evaluate(`document.documentElement.dataset.theme='${theme}';document.querySelector('#${mode}').click()`);
      await wait('document.querySelector("dialog[open] img")?.naturalWidth===100 && document.querySelector(".image-preview-viewport").getAttribute("aria-busy")==="false"');
      snapshots[theme+mode]=await evaluate(`(()=>{const d=document.querySelector('dialog'),s=getComputedStyle(d),r=d.getBoundingClientRect();return {width:r.width,height:r.height,background:s.backgroundColor,padding:s.padding}})()`);
      await evaluate(`document.querySelector('.image-preview-viewport').dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,ctrlKey:true,deltaY:-100}))`);
      await wait('parseFloat(document.querySelector("dialog img").style.width)>100');
      await evaluate(`document.querySelector('.image-preview-viewport').dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:30}))`);
      await wait(`document.querySelector('dialog img').style.transform.includes('-30px')`);
      await evaluate(`document.querySelector('.image-preview-nav-next').click()`);
      await wait(`document.querySelector('.image-preview-name').textContent==='second.png'`);
      await wait(`document.querySelector('dialog img').style.width==='100px' && !document.querySelector('dialog img').style.transform.includes('-30px')`);
      assert.equal(await evaluate(`document.querySelector('.image-preview-nav-next').disabled`),true);
      await call('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowLeft',code:'ArrowLeft',windowsVirtualKeyCode:37});
      await wait(`document.querySelector('.image-preview-name').textContent==='first.png'`);
      await evaluate(`document.querySelector('dialog img').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:200}))`);
      await wait('document.querySelector(".context-menu.is-open")');
      const {root:dom}=await call('DOM.getDocument');
      const {nodeId}=await call('DOM.querySelector',{nodeId:dom.nodeId,selector:'.context-menu-item'});
      for(const pseudo of ['hover','focus-visible']) {
        await call('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:[pseudo]});
        const colors=await evaluate(`(()=>{const s=getComputedStyle(document.querySelector('.context-menu-item'));return {actual:s.backgroundColor,expected:getComputedStyle(document.querySelector('#hover-reference')).backgroundColor,align:s.justifyContent}})()`);
        assert.equal(colors.actual,colors.expected,`${theme}/${mode}/${pseudo}`);
        assert.notEqual(colors.align,'center');
      }
      await call('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:[]});
      const copyCount=await evaluate('window.copies.length');
      await evaluate(`document.querySelector('.context-menu-item').click()`);
      await wait(`window.copies.length>${copyCount}`);
      assert.equal(await evaluate('Boolean(document.querySelector("dialog[open]"))'),true);
      await evaluate(`document.querySelector('dialog img').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:200}))`);
      await wait('document.querySelector(".context-menu.is-open")');
      await evaluate(`document.querySelectorAll('.context-menu-item')[1].click()`);
      assert.equal(await evaluate('window.downloads.at(-1)'),'first.png');
      const shortcutCopies=await evaluate('window.copies.length');
      await call('Input.dispatchKeyEvent',{type:'keyDown',key:'c',code:'KeyC',modifiers:2,windowsVirtualKeyCode:67});
      await wait(`window.copies.length>${shortcutCopies}`);
      await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await wait('!document.querySelector("dialog[open]")');
      assert.equal(await evaluate('document.activeElement.id'),mode);
    }
    assert.deepEqual(snapshots.lightdraft,snapshots.lightsent);
    assert.deepEqual(snapshots.darkdraft,snapshots.darksent);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({passed:true,checks:'both adapters; light/dark geometry, hover/focus, gallery, copy/download, Escape/focus restoration',snapshots}));
  } finally {
    if(call)await call('Browser.close').catch(()=>{});
    ws?.close();browser.kill();server.close();
  }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
