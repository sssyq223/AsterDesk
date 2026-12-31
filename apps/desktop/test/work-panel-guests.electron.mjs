// Opt-in real Electron integration: node test/work-panel-guests.electron.mjs
// Every runtime artifact/profile is isolated under PI_SCRATCH_DIR (or OS temp).
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
const require=createRequire(import.meta.url);
const {build}=createRequire(require.resolve('vite/package.json'))('esbuild');
const desktop=fileURLToPath(new URL('..',import.meta.url));
const root=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'work-panel-guests-'));
for(const dir of ['main','preload','fixtures'])mkdirSync(join(root,dir));
const source=rel=>JSON.stringify(join(desktop,rel).replaceAll('\\','/'));
const fixture=`<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#e5f0fc;font:18px sans-serif}header{height:45px;background:#c7defa}section{height:1400px;background:linear-gradient(#e5f0fc,#bedcff)}</style><header>Live page · 中文 <b id="ticks"></b></header><input id="field" value="initial"><button id="hit">Click guest</button><section>Retained state</section><script>window.ticks=0;window.hits=0;setInterval(()=>document.querySelector('#ticks').textContent=++ticks,30);document.querySelector('#hit').onclick=()=>hits++</script>`;
const motionCss=readFileSync(join(desktop,'src/styles/work-panel.css'),'utf8');
writeFileSync(join(root,'fixtures','page.html'),fixture);writeFileSync(join(root,'fixtures','plugin.html'),fixture + `<script>
window.excerpts=[];
window.received=new Promise(resolve=>window.pluginBridge.on('view:selection',data=>{window.excerpts.push(data);resolve(data)}));
</script>`);
writeFileSync(join(root,'host.html'),`<!doctype html><meta charset="utf-8"><style>body{margin:0;background:white;font:18px sans-serif}#dialog{position:fixed;left:250px;top:220px;width:300px;height:150px;background:#b52c40;color:white;padding:20px;border-radius:12px;z-index:30}#toast{position:fixed;left:40px;top:120px;background:#154873;color:white;z-index:1200;padding:10px}button{font:18px sans-serif}</style><style>${motionCss}</style><h3>Production guest host integration</h3><div id="dialog">DOM dialog above live browser<br><button id="overlay">Click overlay</button></div><div id="toast">Toast above both guests</div><script>window.overlayClicks=0;document.querySelector('#overlay').onclick=()=>overlayClicks++</script><script src="renderer.js"></script><script>GuestTest.startWorkPanelGuestHost();GuestTest.startWorkPanelGuestHost()</script>`);
const main=`
import {app,BrowserWindow} from 'electron';
import assert from 'node:assert/strict';import {writeFileSync} from 'node:fs';import {join} from 'node:path';
import {workPanelSurfaces} from ${source('electron/main/work-panel-surface.ts')};
import {BrowserPane} from ${source('electron/main/browser-view.ts')};
import {BrowserHost} from ${source('electron/main/browser-host.ts')};
import {PluginViewHost} from ${source('electron/main/plugin-view-host.ts')};
import {BrowserCdp} from ${source('electron/main/browser-cdp.ts')};
const root=${JSON.stringify(root)};const result={checks:[],events:[]};const delay=ms=>new Promise(r=>setTimeout(r,ms));
app.setPath('userData',join(root,'profile'));app.setPath('sessionData',join(root,'profile'));
const check=(name,ok)=>{assert.ok(ok,name);result.checks.push(name)};
let exiting=false;
const done=code=>{writeFileSync(join(root,'result.json'),JSON.stringify(result,null,2));if(!exiting){exiting=true;app.exit(code)}};
process.on('uncaughtException',e=>{if(result.error)result.cleanupError=String(e.stack);else result.error=String(e.stack);done(1)});
setTimeout(()=>{result.error='integration watchdog exceeded';done(1)},35000).unref();
app.on('web-contents-created',(_e,wc)=>{wc.setWindowOpenHandler(()=>({action:'deny'}));wc.on('will-attach-webview',(event,prefs,params)=>{if(!workPanelSurfaces.authorize(wc,prefs,params)){result.events.push('denied:'+params.src);event.preventDefault()}})});
app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:850,height:700,show:true,webPreferences:{preload:join(root,'preload/index.cjs'),webviewTag:true,sandbox:true,contextIsolation:true,nodeIntegration:false,additionalArguments:['--asterdesk-work-panel-backend=webview']}});
 win.webContents.on('console-message',(_e,...args)=>{result.events.push('renderer:'+String(args).slice(0,500))});
 workPanelSurfaces.setWindow(win);const pane=new BrowserPane(()=>{});pane.setWindow(win);const plugins=new PluginViewHost();plugins.setWindow(win);
 await win.loadFile(join(root,'host.html'));win.show();
 plugins.open({pluginId:'fixture',viewId:'panel',locale:'en',theme:'light',htmlPath:join(root,'fixtures','plugin.html'),netDomains:[]});
 const presentationOwner={sessionId:'A',tabId:'one'};
 plugins.setBounds({x:30,y:70,width:750,height:560});plugins.setVisible('fixture','panel',true,presentationOwner);
 pane.setTabId('one',presentationOwner);pane.setBounds({x:30,y:160,width:750,height:470});pane.setVisible(true);
 await pane.navigateAndWait(join(root,'fixtures','page.html'),[{path:root}],5000,'one');
 for(let i=0;i<100&&!pane.getWebContents();i++)await delay(30);
 const wc=pane.getWebContents();assert.ok(wc);const firstId=wc.id;let loads=0;result.navigations=[];wc.on('did-finish-load',()=>{loads++;result.navigations.push({kind:'finish',url:wc.getURL()})});wc.on('did-start-navigation',(_e,url,inPlace,isMain)=>{if(isMain)result.navigations.push({kind:'start',url,inPlace})});await wc.executeJavaScript('window.instanceMarker='+JSON.stringify('retained-instance'));
 const plugin=plugins.views.get('fixture/panel');const pluginWc=await plugin.view.ready;
 for(let i=0;i<100;i++){if(plugin.loaded)break;await delay(20)}
 check('plugin sender mapped before target navigation',plugins.pluginIdForSender(pluginWc.id)==='fixture');
 check('plugin loaded',plugin.loaded);
 check('DOM guests, no native children',win.contentView.children.every(child=>child.webContents===win.webContents));
 check('one stable document host',await win.webContents.executeJavaScript('document.querySelectorAll("#work-panel-guest-host").length')===1);
 check('untrusted page has no Node',await wc.executeJavaScript('typeof require')==='undefined');
 const isolationCdp=new BrowserCdp(); await isolationCdp.attach(wc);
 await win.webContents.executeJavaScript("(()=>{const input=document.createElement('textarea');input.id='draft';input.value='untouched draft';input.style='position:fixed;top:0;left:0;z-index:2000';document.body.appendChild(input)})()");
 async function focusDraft(){win.focus();win.webContents.focus();await win.webContents.executeJavaScript("document.querySelector('#draft').focus()");}
 async function focusGuest(){
   await win.webContents.executeJavaScript('(()=>{const guest=[...document.querySelectorAll("webview")].find(e=>e.getWebContentsId()==='+wc.id+');if(!guest)throw Error("Missing target guest");guest.focus()})()');
   wc.focus();
 }
 await focusDraft();
 await wc.executeJavaScript("document.querySelector('#field').value='';document.querySelector('#field').focus()");
 await assert.rejects(isolationCdp.send(wc,'Input.insertText',{text:'must not reach draft'}),{code:'BROWSER_INPUT_FOCUS_FAILED'});
 check('guest DOM focus alone cannot grant host keyboard focus',await win.webContents.executeJavaScript("document.querySelector('#draft').value")==='untouched draft');
 await focusGuest();
 await isolationCdp.send(wc,'Input.insertText',{text:'isolation 中文'});
 check('CDP insertText never changes host draft',await win.webContents.executeJavaScript("document.querySelector('#draft').value")==='untouched draft');
 check('CDP insertText reaches intended guest',await wc.executeJavaScript("document.querySelector('#field').value")==='isolation 中文');
 await focusDraft();
 await focusGuest();
 await isolationCdp.send(wc,'Input.dispatchKeyEvent',{type:'char',text:'!'});
 check('CDP key event never changes host draft',await win.webContents.executeJavaScript("document.querySelector('#draft').value")==='untouched draft');
 check('CDP key event reaches intended guest',await wc.executeJavaScript("document.querySelector('#field').value")==='isolation 中文!');
 await focusDraft();
 await focusGuest();
 const button=await wc.executeJavaScript("(()=>{const r=document.querySelector('#hit').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
 await isolationCdp.send(wc,'Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...button});
 await isolationCdp.send(wc,'Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...button});
 await delay(100);
 check('CDP pointer reaches intended guest',await wc.executeJavaScript('hits')===1);
 await wc.executeJavaScript('hits=0');
 pane.setVisible(false);await delay(100);await focusDraft();
 await assert.rejects(isolationCdp.send(wc,'Input.insertText',{text:'must not leak'}),{code:'BROWSER_INPUT_FOCUS_FAILED'});
 check('hidden guest input rejects without changing host draft',await win.webContents.executeJavaScript("document.querySelector('#draft').value")==='untouched draft');
 pane.setVisible(true);await delay(100);
 await isolationCdp.detach(wc);
 await delay(150);win.focus();
 win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,x:80,y:215});win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:80,y:215});await delay(100);
 await focusGuest();const cdp=new BrowserCdp();await cdp.send(wc,'Page.bringToFront');await cdp.send(wc,'Runtime.evaluate',{expression:'document.querySelector("#field").focus();document.querySelector("#field").value=""'});
 await cdp.send(wc,'Input.insertText',{text:'retained 中文'});
 const input=await wc.executeJavaScript('document.querySelector("#field").value');result.input=input;result.focus=await wc.executeJavaScript('({active:document.activeElement?.id,focused:document.hasFocus(),visibility:document.visibilityState})');result.surfaces=workPanelSurfaces.snapshot();writeFileSync(join(root,'input.png'),(await win.webContents.capturePage()).toPNG());check('CDP input' ,input==='retained 中文');
 const clickHost=async selector=>{const r=await win.webContents.executeJavaScript('(()=>{const r=document.querySelector('+JSON.stringify(selector)+').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...r});win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...r});await delay(80)};
 await clickHost('#overlay');check('overlay receives pointer',await win.webContents.executeJavaScript('overlayClicks')===1);
 check('overlay does not click through',await wc.executeJavaScript('hits')===0);
 const tick=await wc.executeJavaScript('ticks');await delay(100);check('page remains live beneath overlay',await wc.executeJavaScript('ticks')>tick);
 check('AX read',Boolean((await cdp.snapshot(wc)).tree));
 const bounded=async(p)=>{let timer;try{return await Promise.race([p,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('capture 2s timeout')),2000))])}finally{clearTimeout(timer)}};
 const screenshot=await bounded(cdp.screenshot(wc));
 check('first production CDP screenshot',Boolean(screenshot.data));
 writeFileSync(join(root,'guest.jpg'),Buffer.from(screenshot.data,'base64'));
 const fullPage=await bounded(cdp.screenshot(wc,{fullPage:true}));
 check('full-page CDP screenshot',Boolean(fullPage.data));
 writeFileSync(join(root,'guest-full.jpg'),Buffer.from(fullPage.data,'base64'));
 await wc.executeJavaScript('window.scrollTo(0,123)');result.beforeHide=await wc.executeJavaScript('({scroll:scrollY,height:innerHeight,focused:document.hasFocus(),active:document.activeElement?.id})');
 pane.setVisible(false);await delay(80);pane.setVisible(true);await delay(80);
 result.afterShow=await wc.executeJavaScript('({scroll:scrollY,height:innerHeight,focused:document.hasFocus(),active:document.activeElement?.id})'); result.afterInput=await wc.executeJavaScript('document.querySelector("#field").value');result.scrollDelta=Math.abs((await wc.executeJavaScript('scrollY'))-result.beforeHide.scroll);check('hide/show retains input',result.afterInput===input);check('hide/show retains scroll',result.scrollDelta<1);
 await pane.navigateAndWait(join(root,'fixtures','page.html'),[{path:root}],5000,'two');pane.setTabId('one',presentationOwner);
 check('tab switch retains WebContents',pane.getWebContents().id===firstId);result.loads=loads;result.marker=await wc.executeJavaScript('window.instanceMarker');check('no page reload',result.marker==='retained-instance');
 check('tab switch retains input',await wc.executeJavaScript('document.querySelector("#field").value')===input);
 await wc.executeJavaScript('scrollTo(0,0)');await delay(80);
 const bounds=await wc.executeJavaScript('(()=>{const r=document.querySelector("#hit").getBoundingClientRect();return {x:r.x+4,y:r.y+r.height/2}})()');
 win.focus();win.webContents.debugger.attach('1.3');
 await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x:bounds.x+30,y:bounds.y+160});
 await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:bounds.x+30,y:bounds.y+160});await delay(100);
 check('uncovered guest receives real pointer',await wc.executeJavaScript('hits')===1);
 writeFileSync(join(root,'overlay.png'),(await win.webContents.capturePage()).toPNG());
 await win.webContents.executeJavaScript('(()=>{const e=document.createElement("webview");e.src="about:blank#unregistered";e.setAttribute("nodeintegration","");document.body.append(e)})()');await delay(100);
 check('unregistered attach denied',result.events.some(e=>e==='denied:about:blank#unregistered'));
 await wc.executeJavaScript('window.motionResizes=0;addEventListener("resize",()=>motionResizes++)');
 const motion=await win.webContents.executeJavaScript(\`(async()=>{
   const shell=document.createElement('div');shell.className='app-shell';
   shell.style='position:fixed;left:30px;top:70px;width:750px;height:560px;display:flex;justify-content:flex-end;--motion-duration-normal:200ms;--motion-duration-fast:150ms;--motion-ease-out:ease-out;--motion-ease-in:ease-in';
   shell.innerHTML='<aside class="work-panel" data-guest-backend="webview" style="--work-panel-width:750px"><div class="work-panel-viewport"><div class="work-panel-main"><div class="work-plugin-view-surface" data-guest-session="A" data-guest-tab="one" style="height:100%"></div></div></div></aside>';
   document.body.append(shell);window.motionShell=shell;
   const panel=shell.firstElementChild;const host=document.querySelector('#work-panel-guest-host');
   const paint=async()=>{await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame)};
   const animation=panel.getAnimations()[0];animation.pause();const samples=[];
   for(const time of [0,40,80,120,160,200]){
     animation.currentTime=time;await paint();
     const clip=panel.querySelector('.work-panel-viewport').getBoundingClientRect();
     samples.push({time,width:clip.width,left:clip.left,contentWidth:panel.querySelector('.work-panel-main').getBoundingClientRect().width,clipPath:host.style.clipPath,opacity:host.style.opacity,inputBlocked:[...host.querySelectorAll('webview')].every(e=>e.dataset.inputBlocked==='true')});
   }
   animation.finish();await paint();return samples;
 })()\`);
 result.motion=motion;
 check('opening has intermediate widths, not one final jump',motion.filter(s=>s.width>1&&s.width<749).length>=3);
 check('browser content viewport stays fixed throughout opening',motion.every(s=>s.contentWidth===750));
 check('local guest clip tracks animated allocation',motion.every(s=>s.width<1
   ? s.opacity==='0'&&s.inputBlocked
   : Math.abs(Number(s.clipPath.match(/ ([0-9.]+)px\\)$/)?.[1])-s.left)<1));
 check('opening blocks input during partial frames',motion.filter(s=>s.time<200).every(s=>s.inputBlocked));
 const close=await win.webContents.executeJavaScript(\`(async()=>{
   const panel=motionShell.firstElementChild;panel.dataset.exiting='true';panel.classList.add('is-exiting');
   const animation=panel.getAnimations()[0];animation.pause();animation.currentTime=70;
   await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
   const r=panel.querySelector('.work-panel-viewport').getBoundingClientRect();
   return {width:r.width,left:r.left,clip:document.querySelector('#work-panel-guest-host').style.clipPath};
 })()\`);
 check('closing preserves an intermediate clipped dock',close.width>0&&close.width<750);
 await assert.rejects(cdp.send(wc,'Input.insertText',{text:'blocked while closing'}),{code:'BROWSER_INPUT_FOCUS_FAILED'});
 writeFileSync(join(root,'motion-closing.png'),(await win.webContents.capturePage()).toPNG());
 await win.webContents.executeJavaScript('motionShell.remove()');
 const unmount=await win.webContents.executeJavaScript("(()=>{const host=document.querySelector('#work-panel-guest-host');const guests=[...host.querySelectorAll('webview')];return {clip:host.style.clipPath,opacity:host.style.opacity,painted:guests.every(e=>getComputedStyle(e).visibility==='visible'),blocked:guests.every(e=>e.dataset.inputBlocked==='true'),count:guests.length}})()");
 check('unmount keeps guest paint surfaces attached',unmount.count>0&&unmount.painted);
 check('unmount hides the dock without detaching guests',unmount.clip.startsWith('inset(')&&unmount.clip!=='none'&&unmount.opacity==='0'&&unmount.blocked);
 check('motion never resizes or reloads the page',await wc.executeJavaScript('motionResizes===0&&instanceMarker==="retained-instance"'));
 check('motion preserves form content',await wc.executeJavaScript('document.querySelector("#field").value')===input);
 const pending=workPanelSurfaces.create({partition:'isolated-cancel'},'page');pending.destroy();await assert.rejects(pending.ready);check('pending attach cancellation',!workPanelSurfaces.snapshot().guests.some(s=>s.id===pending.id));
 for(let i=0;i<10;i++)await pane.navigateAndWait(join(root,'fixtures','page.html'),[{path:root}],5000,'lru-'+i);
 check('browser guest LRU bounded',workPanelSurfaces.snapshot().guests.filter(g=>g.layer==='page').length<=8);
 plugins.closePlugin('fixture');pane.dispose();await delay(100);check('dispose removes all guests',workPanelSurfaces.snapshot().guests.length===0);
 // Exercise actual Host -> Pane -> retained DOM guest presentation. The old
 // Host switched only its pane during reuse, leaving the selected tab gray.
 writeFileSync(join(root,'fixtures/manual.html'),'<body style="margin:0;background:#287ac4;color:white"><h1>Manual tab stays visible</h1><input value="manual retained">');
 writeFileSync(join(root,'fixtures/agent-next.html'),'<body style="margin:0;background:#218c64;color:white"><h1>Second agent URL is visible</h1>');
 const browserPane=new BrowserPane(()=>{});browserPane.setWindow(win);
 let selected='agent',announcements=0;
 async function paintOwner(tabId){
   await win.webContents.executeJavaScript('(()=>{let shell=document.querySelector("#reuse-shell");if(!shell){shell=document.createElement("div");shell.id="reuse-shell";shell.className="app-shell";shell.style="position:fixed;left:30px;top:70px;width:750px;height:560px;display:flex";const panel=document.createElement("aside");panel.className="work-panel";panel.style="--work-panel-width:750px;animation:none;width:750px;height:560px";const viewport=document.createElement("div");viewport.className="work-panel-viewport";const surface=document.createElement("div");surface.className="work-plugin-view-surface";surface.dataset.guestSession="A";surface.style.height="100%";viewport.append(surface);panel.append(viewport);shell.append(panel);document.body.append(shell)}shell.querySelector(".work-plugin-view-surface").dataset.guestTab='+JSON.stringify(tabId)+'})()');
 }
 const host=new BrowserHost({pane:browserPane,isPluginLoaded:()=>true,getFileRoots:async()=>[{path:root}],onState:()=>{},
   onNavigate:()=>{announcements++;host.setChromeSession('A','agent');}});
 await paintOwner(selected);host.setChromeSession('A',selected);
 host.setChromeSurface({pluginId:'pi.browser',viewId:'browser',visible:true,bounds:{x:30,y:70,width:750,height:560}});
 host.setGuestHole('pi.browser',{x:0,y:0,width:750,height:560});
 const initial=await host.navigate({path:join(root,'fixtures/page.html')},'A');
 check('first agent navigation waits for the requested document',initial?.url.endsWith('/page.html'));
 const agent=browserPane.getWebContents();const agentId=agent.id;
 selected='manual';await paintOwner(selected);host.setChromeSession('A',selected);
 await host.navigate({path:join(root,'fixtures/manual.html')},undefined,false);
 const manual=browserPane.getWebContents();const manualOrigin=await manual.executeJavaScript('performance.timeOrigin');
 await host.navigate({path:join(root,'fixtures/agent-next.html')},'A');
 check('same-session reuse does not change the selected guest',browserPane.getWebContents()===manual);
 check('second URL loads in retained agent guest',agent.getURL().endsWith('/agent-next.html'));
 check('default reuse does not announce another tab',announcements===1);
 async function assertPainted(target,color,label){
   let surface;
   for(let i=0;i<100;i++){
     surface=workPanelSurfaces.snapshot().guests.find(g=>g.layer==='page'&&g.owner?.tabId===selected);
     if(surface?.visible)break;
     await delay(20);
   }
   assert.ok(surface?.visible,label+' main visibility');
   let painted=false;
   for(let i=0;i<100&&!painted;i++){
     painted=await win.webContents.executeJavaScript('(()=>{const g=[...document.querySelectorAll("webview")].find(g=>g.dataset.guestId==='+JSON.stringify(surface.id)+');return g?.style.opacity==="1"&&g.dataset.inputBlocked==="false"})()');
     if(!painted)await delay(20);
   }
   check(label+' DOM presentation',painted);
   const screenshot=await win.webContents.capturePage();writeFileSync(join(root,label+'.png'),screenshot.toPNG());
   const pixel=(await win.webContents.capturePage({x:650,y:450,width:1,height:1})).toBitmap();
   check(label+' pixels contain the page instead of gray',color.every((channel,i)=>Math.abs(pixel[i]-channel)<5));
   check(label+' page has content',Boolean(await target.executeJavaScript('document.querySelector("h1").textContent')));
 }
 await assertPainted(manual,[196,122,40],'manual-after-reuse');
 check('manual document and form survive agent navigation',await manual.executeJavaScript('performance.timeOrigin')===manualOrigin&&await manual.executeJavaScript('document.querySelector("input").value')==='manual retained');
 selected='agent';await paintOwner(selected);host.setChromeSession('A',selected);
 await assertPainted(agent,[100,140,33],'agent-second-url');
 check('selecting the agent tab reuses the same live guest',browserPane.getWebContents().id===agentId);
 // The bundled toolbar lives in a separate webview from the page being inspected.
 const browserHtml=${source('resources/plugins/pi.browser/views/browser.html')};
 plugins.onSurface=surface=>host.setChromeSurface(surface);
 plugins.open({pluginId:'pi.browser',viewId:'browser',locale:'en',theme:'light',htmlPath:browserHtml,netDomains:[]});
 plugins.setBounds({x:30,y:70,width:750,height:560});
 plugins.setVisible('pi.browser','browser',true,{sessionId:'A',tabId:selected});
 const toolbar=plugins.views.get('pi.browser/browser');
 const toolbarWc=await toolbar.view.ready;
 for(let i=0;i<100&&!toolbar.loaded;i++)await delay(20);
 const allowed=(sender,file=browserHtml)=>plugins.isVisibleViewSender(sender,'pi.browser','browser',undefined,file);
 check('only the visible bundled toolbar can request a pick',toolbar.loaded&&allowed(toolbarWc.id)&&!allowed(agent.id)&&!allowed(toolbarWc.id,join(root,'fixtures','plugin.html')));
 host.setGuestHole('pi.browser',{x:0,y:56,width:750,height:504});
 let delivered=false;
 const ready=Promise.withResolvers();
 const picking=host.pickElement('A',selected,async()=>{delivered=true},active=>{if(active)ready.resolve()});
 await Promise.race([ready.promise,picking.then(()=>{throw Error('picker exited before inspect mode')})]);
 plugins.setVisible('pi.browser','browser',false,{sessionId:'A',tabId:selected});
 check('hiding the toolbar revokes its sender and cancels inspection',!allowed(toolbarWc.id)&&(await picking).status==='cancelled'&&!delivered);
 plugins.closePlugin('pi.browser');plugins.onSurface=undefined;
 host.disposeGuest();check('Host cleanup releases real guests',workPanelSurfaces.snapshot().guests.length===0);
 // Real scoped pages retain independent document state in one plugin partition.
 const scopedPage=async (sessionId,text)=>{
   const instance='session:'+sessionId;
   plugins.open({pluginId:'fixture',viewId:'panel',locale:'en',theme:'light',htmlPath:join(root,'fixtures','plugin.html'),netDomains:[],instance,context:{scope:'session',sessionId,projectPath:null},
     selection:text ? {sessionId,text,current:()=>true,projectPath:null} : undefined});
   plugins.setVisible('fixture','panel',true,{sessionId,tabId:'one'},instance);
   const page=plugins.views.get('fixture/panel#'+instance);
   const guest=await page.view.ready;
   if(!page.loaded)await new Promise(resolve=>guest.once('did-finish-load',resolve));
   return guest;
 };
 const firstPage=await scopedPage('A','only this excerpt');
 const excerpt=await firstPage.executeJavaScript('window.received');
 check('only selected text and session cross the preload',excerpt.sessionId==='A'&&excerpt.text==='only this excerpt'&&Object.keys(excerpt).length===2);
 check('selection is absent from the entry URL',new URL(firstPage.getURL()).search==='');
 await firstPage.executeJavaScript('document.querySelector("#field").value="private-A"');
 const secondPage=await scopedPage('B');
 check('session pages have independent form state',firstPage.id!==secondPage.id&&await secondPage.executeJavaScript('document.querySelector("#field").value')==='initial');
 check('scope does not change the storage partition or entry URL',firstPage.session===secondPage.session&&new URL(secondPage.getURL()).search==='');
 const restored=await scopedPage('A');
 check('selection stays in the chosen page without replay',await restored.executeJavaScript('window.excerpts.length')===1&&await secondPage.executeJavaScript('window.excerpts.length')===0);
 check('returning to a session restores its document',restored.id===firstPage.id&&await restored.executeJavaScript('document.querySelector("#field").value')==='private-A');
 await firstPage.loadURL(firstPage.getURL());
 check('reloading the page does not replay the excerpt',await firstPage.executeJavaScript('window.excerpts.length')===0);
 plugins.closeContext({sessionId:'A'});
 check('session teardown keeps siblings alive',!plugins.has('fixture','panel','session:A')&&plugins.has('fixture','panel','session:B'));
 plugins.dispose();
 done(0);
}).catch(e=>{result.error=String(e.stack);done(1)});
`;
writeFileSync(join(root,'entry.ts'),main);
const base={bundle:true,logLevel:'silent',absWorkingDir:desktop};
await build({...base,entryPoints:[join(root,'entry.ts')],outfile:join(root,'main/main.cjs'),platform:'node',format:'cjs',external:['electron']});
await build({...base,entryPoints:[join(desktop,'electron/preload/index.ts')],outfile:join(root,'preload/index.cjs'),platform:'node',format:'cjs',external:['electron']});
await build({...base,entryPoints:[join(desktop,'electron/preload/plugin-panel.ts')],outfile:join(root,'preload/plugin-panel.js'),platform:'node',format:'cjs',external:['electron']});
await build({...base,entryPoints:[join(desktop,'src/components/workpanel/WorkPanelGuestHost.tsx')],outfile:join(root,'renderer.js'),platform:'browser',format:'iife',globalName:'GuestTest'});
const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;delete env.ASTERDESK_WORK_PANEL_BACKEND;
const child=spawn(require('electron'),[join(root,'main/main.cjs')],{env,stdio:['ignore','pipe','pipe']});let logs='';
for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{logs=(logs+data).slice(-18000)});
const timer=setTimeout(()=>child.kill(),45000);
const code=await new Promise((res,rej)=>{child.on('error',rej);child.on('exit',res)});clearTimeout(timer);
writeFileSync(join(root,'electron.log'),logs);console.log('artifacts:',root);
const result=JSON.parse(readFileSync(join(root,'result.json'),'utf8'));console.log(JSON.stringify(result,null,2));
assert.equal(code,0,result.error||logs);assert.ok(result.checks.length>=18);
