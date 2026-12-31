import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
const desktop = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "guest-ownership-"));
const source = path => JSON.stringify(join(desktop, path).replaceAll("\\", "/"));
writeFileSync(join(root, "host.html"), `<!doctype html><meta charset="utf-8">
<style>body{margin:0}.work-panel{position:fixed;left:20px;top:20px;width:600px;height:500px}
.work-panel-viewport,.work-plugin-view-surface{width:100%;height:100%}
#subagent{position:absolute;left:40px;top:100px;width:200px;height:80px}</style>
<div class="app-shell"><aside class="work-panel"><div class="work-panel-viewport">
<div class="work-plugin-view-surface" data-guest-session="A" data-guest-tab="one"></div>
</div></aside></div><script src="renderer.js"></script><script>GuestTest.startWorkPanelGuestHost()</script>`);
writeFileSync(join(root, "page.html"), `<!doctype html><meta charset="utf-8">
<style>body{margin:0}button{position:absolute;left:40px;top:100px;width:200px;height:80px}</style>
<input id="field"><button onclick="window.hits++">Browser page</button>
<script>window.hits=0;window.marker='original';</script>`);
const main = `
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workPanelSurfaces } from ${source("electron/main/work-panel-surface.ts")};
const root=${JSON.stringify(root)}, result={checks:[]};let finishing=false;
app.setPath('userData',join(root,'profile'));app.setPath('sessionData',join(root,'profile'));
function done(code,error){if(finishing)return;finishing=true;if(error)result.error=String(error.stack||error);writeFileSync(join(root,'result.json'),JSON.stringify(result,null,2));app.exit(code)}
process.on('uncaughtException',error=>done(1,error));
setTimeout(()=>done(1,Error('ownership integration watchdog exceeded')),25000).unref();
function check(name,value){assert.ok(value,name);result.checks.push(name)}
app.on('web-contents-created',(_event,wc)=>wc.on('will-attach-webview',(event,prefs,params)=>{if(!workPanelSurfaces.authorize(wc,prefs,params))event.preventDefault()}));
app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:800,height:650,show:true,webPreferences:{preload:join(root,'preload.cjs'),webviewTag:true,sandbox:true,contextIsolation:true,nodeIntegration:false,additionalArguments:['--asterdesk-work-panel-backend=webview']}});
 workPanelSurfaces.setWindow(win);await win.loadFile(join(root,'host.html'));win.show();
 const bounds={x:20,y:20,width:600,height:500};
 const surfaces=['plugin','page'].map(layer=>workPanelSurfaces.create({partition:'ownership-'+layer},layer));
 for(const surface of surfaces){surface.owner={sessionId:'A',tabId:'one'};surface.setBounds(bounds);surface.setVisible(true);const wc=await surface.ready;await wc.loadFile(join(root,'page.html'))}
 const wc=surfaces[1].webContents,originalId=wc.id;await wc.executeJavaScript('document.querySelector("#field").value="retained draft"');
 const paint=()=>win.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
 const states=()=>win.webContents.executeJavaScript('[...document.querySelectorAll("#work-panel-guest-host webview")].map(e=>({opacity:e.style.opacity,blocked:e.dataset.inputBlocked,pointer:e.style.pointerEvents}))');
 const hidden=async()=>{const values=await states();return values.length===2&&values.every(e=>e.opacity==='0'&&e.blocked==='true'&&e.pointer==='none')};
 const shown=async()=>{const values=await states();return values.length===2&&values.every(e=>e.opacity==='1'&&e.blocked==='false')};
 win.webContents.debugger.attach('1.3');
 const click=async()=>{win.focus();await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x:100,y:150});await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:100,y:150});await paint()};
 await paint();check('both browser layers are visible for A',await shown());
 await win.webContents.capturePage();
 await wc.executeJavaScript('window.pointerReceipt=new Promise(resolve=>document.addEventListener("click",()=>resolve(true),{once:true}));void 0');
 await click();
 await wc.executeJavaScript('Promise.race([pointerReceipt,new Promise((_,reject)=>setTimeout(()=>reject(Error("browser pointer timeout")),3000))])');
 check('browser receives real pointer before switch',await wc.executeJavaScript('hits')===1);
 await win.webContents.executeJavaScript('window.savedPanel=document.querySelector(".work-panel");savedPanel.remove()');await paint();
 await win.webContents.executeJavaScript(\`document.querySelector('.app-shell').append(savedPanel);savedPanel.querySelector('.work-panel-viewport').innerHTML='<button id="subagent">B subagent</button>';window.subagentClicks=0;document.querySelector('#subagent').onclick=()=>subagentClicks++;void 0\`);await paint();
 check('main still reports both old browser layers visible',workPanelSurfaces.snapshot().guests.every(g=>g.visible));
 check('B subagent immediately suppresses stale visible guests',await hidden());
 await click();check('subagent receives real pointer over old page',await win.webContents.executeJavaScript('subagentClicks')===1);
 check('hidden browser never receives subagent click',await wc.executeJavaScript('hits')===1);
 await win.webContents.executeJavaScript(\`savedPanel.querySelector('.work-panel-viewport').innerHTML='<div class="work-plugin-view-surface" data-guest-session="B" data-guest-tab="one"></div>'\`);await paint();
 check('same tab label in B cannot paint A guests',await hidden());
 await win.webContents.executeJavaScript('savedPanel.querySelector(".work-plugin-view-surface").dataset.guestSession="A"');await paint();
 check('returning to A restores both guests',await shown());
 check('original live document and draft survive switches',wc.id===originalId&&await wc.executeJavaScript('marker==="original"&&document.querySelector("#field").value==="retained draft"'));
 await win.webContents.executeJavaScript('savedPanel.remove()');await paint();
 for(const surface of surfaces){surface.setVisible(false);surface.setBounds({x:0,y:0,width:0,height:0})}
 // Main publishes in a microtask; synchronize with the renderer's next paint.
 await paint();
 await win.webContents.executeJavaScript('document.querySelector(".app-shell").append(savedPanel)');await paint();
 check('same owner retains painted guests during grace',await shown());
 await win.webContents.executeJavaScript(\`new Promise((resolve,reject)=>{const host=document.querySelector('#work-panel-guest-host');const timer=setTimeout(()=>{observer.disconnect();reject(Error('restore grace never expired'))},3000);const observer=new MutationObserver(()=>{if([...host.querySelectorAll('webview')].every(e=>e.style.opacity==='0')){clearTimeout(timer);observer.disconnect();resolve()}});observer.observe(host,{subtree:true,attributes:true})})\`);
 check('grace expires without another main snapshot or panel mutation',await hidden());
 for(const surface of surfaces){surface.setBounds(bounds);surface.setVisible(true)}await paint();
 check('new main visibility restores original live page',await shown()&&await wc.executeJavaScript('marker==="original"'));
 await win.webContents.executeJavaScript('savedPanel.remove()');await paint();
 await win.webContents.executeJavaScript(\`document.querySelector('.app-shell').innerHTML='<section class="plugin-page"><header>Notes</header><div class="work-plugin-view" style="position:fixed;left:60px;top:85px;width:520px;height:400px"><div class="work-plugin-view-surface" data-guest-session="" data-guest-tab="sidebar:demo/notes"></div></div></section>'\`);await paint();
 check('sidebar page does not expose the previous panel',await hidden());
 for(const surface of surfaces){surface.owner={sessionId:null,tabId:'sidebar:demo/notes'};surface.setBounds({x:60,y:85,width:520,height:400});surface.setVisible(true)}await paint();
 const dock=()=>win.webContents.executeJavaScript('document.getElementById("work-panel-guest-host").style.opacity');
 check('sidebar page presents the matching guest',await dock()==='1'&&await shown());
 check('sidebar viewport excludes the header',await win.webContents.executeJavaScript('document.getElementById("work-panel-guest-host").style.clipPath.startsWith("inset(85px ")'));
 await win.webContents.executeJavaScript('document.querySelector(".work-plugin-view-surface").dataset.guestBlocked="true"');await paint();
 check('overlay blocks the sidebar before a main snapshot',await hidden());
 await win.webContents.executeJavaScript('delete document.querySelector(".work-plugin-view-surface").dataset.guestBlocked');await paint();
 check('closing the overlay restores the sidebar',await shown());
 await win.webContents.executeJavaScript('document.querySelector(".work-plugin-view-surface").dataset.guestTab="sidebar:demo/other"');await paint();
 check('other sidebar view cannot paint the old page',await hidden());
 await win.webContents.executeJavaScript('document.querySelector(".plugin-page").remove()');await paint();
 check('leaving the sidebar page hides the dock',await dock()==='0');
 await win.webContents.executeJavaScript('document.querySelector(".app-shell").append(savedPanel)');await paint();
 check('restoring the panel rejects stale sidebar owners',await hidden());
 for(const surface of surfaces){surface.owner={sessionId:'A',tabId:'one'};surface.setBounds(bounds);surface.setVisible(true)}await paint();
 check('returning to the panel keeps the original guest',await shown()&&wc.id===originalId&&await wc.executeJavaScript('marker==="original"'));
 for(const surface of surfaces)surface.destroy();done(0);
}).catch(error=>done(1,error));
`;
writeFileSync(join(root, "entry.ts"), main);
const base = { bundle: true, logLevel: "silent", absWorkingDir: desktop };
await build({ ...base, entryPoints: [join(root, "entry.ts")], outfile: join(root, "main.cjs"), platform: "node", format: "cjs", external: ["electron"] });
await build({ ...base, entryPoints: [join(desktop, "electron/preload/index.ts")], outfile: join(root, "preload.cjs"), platform: "node", format: "cjs", external: ["electron"] });
await build({ ...base, entryPoints: [join(desktop, "src/components/workpanel/WorkPanelGuestHost.tsx")], outfile: join(root, "renderer.js"), platform: "browser", format: "iife", globalName: "GuestTest" });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ASTERDESK_WORK_PANEL_BACKEND;
const child = spawn(require("electron"), [join(root, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
let logs = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { logs = (logs + data).slice(-18000); });
const timer = setTimeout(() => child.kill(), 35000);
const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
clearTimeout(timer);
writeFileSync(join(root, "electron.log"), logs);
console.log("artifacts:", root);
const result = JSON.parse(readFileSync(join(root, "result.json"), "utf8"));
console.log(JSON.stringify(result, null, 2));
assert.equal(code, 0, result.error || logs);
assert.equal(result.checks.length, 21);
