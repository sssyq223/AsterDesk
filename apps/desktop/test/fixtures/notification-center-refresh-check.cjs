// Isolated component fixture: real NotificationCenter + styles, deferred Host
// actions. Run with Electron; never loads a user profile or starts Host/runtime.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../../../..').replaceAll('\\', '/');
const scratch = process.argv[2];
if (!scratch) throw Error('Isolated output directory required');
fs.mkdirSync(scratch, { recursive: true });
app.setPath('userData', path.join(scratch, 'profile'));
const { build } = require(require.resolve('esbuild', { paths: [root + '/packages/remote-web'] }));
const entry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import i18n from 'i18next';
  import {initReactI18next} from 'react-i18next';
  import zh from '${root}/packages/i18n/src/locales/zh-CN/index';
  import {NotificationCenter} from '${root}/apps/desktop/src/components/NotificationCenter';
  import '${root}/apps/desktop/src/styles/chrome.css';
  window.requests = []; window.opened = []; window.toasts = [];
  window.state = {
    notifications: [1,2].map(n=>({id:'n'+n,sessionId:'s'+n,kind:'task.failed',sessionTitle:'Session '+n,turnId:'t'+n,createdAt:'2026-11-20T00:00:00Z'})),
    refreshNotifications: ()=>new Promise((resolve,reject)=>window.requests.push({resolve,reject})),
    openNotification: async id=>{window.opened.push(id)},
    markAllNotificationsRead: ()=>new Promise(resolve=>{window.finishMutation=resolve}),
    clearNotifications: async()=>{},
    showToast: message=>window.toasts.push(message),
  };
  i18n.use(initReactI18next).init({lng:'zh-CN',resources:{'zh-CN':{translation:zh}},interpolation:{escapeValue:false}}).then(()=>{
    createRoot(document.getElementById('root')).render(<NotificationCenter/>);
  });
`;
async function run() {
  await build({ stdin: { contents: entry, resolveDir: root + '/apps/desktop', loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: path.join(scratch, 'app.js'), jsx: 'automatic', plugins: [{ name: 'deferred-host', setup(b) {
    b.onResolve({filter:/stores\/app-store$/},()=>({path:'store',namespace:'fixture'}));
    b.onResolve({filter:/useMemoryNotifications$/},()=>({path:'memory-hook',namespace:'fixture'}));
    b.onResolve({filter:/\/MemoryManagerDialog$/},()=>({path:'memory-dialog',namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents: args.path==='store' ? 'export const useAppStore = selector => selector(window.state);' : args.path==='memory-hook' ? 'export const useMemoryNotifications = () => {};' : 'export const MemoryManagerDialog = () => null;',loader:'js'}));
  }}] });
  fs.writeFileSync(path.join(scratch,'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="app.js"></script>');
  await app.whenReady();
  const win = new BrowserWindow({show:false,width:900,height:700,webPreferences:{contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  await win.loadFile(path.join(scratch,'index.html'));
  const evaluate = script=>win.webContents.executeJavaScript(script);
  async function until(script) {
    for(let i=0;i<100;i++) { if(await evaluate(script)) return; await new Promise(r=>setTimeout(r,20)); }
    throw Error('Timed out: '+script+' '+JSON.stringify(await evaluate('({requests:window.requests.length,rows:document.querySelectorAll(".notification-item").length,focus:document.activeElement?.outerHTML})')));
  }
  await until('!!document.querySelector(".notification-trigger")');
  await evaluate('document.querySelector(".notification-trigger").click()');
  await until('window.requests.length===1 && document.activeElement?.dataset.notificationId==="n1"');
  // A Host request that never settles must not disable existing inbox rows.
  assert.equal(await evaluate('document.querySelector(".notification-item").disabled'),false);
  await evaluate('document.querySelector("[data-notification-id=n2]").click()');
  await until('window.opened[0]==="n2" && !document.querySelector(".notification-popover")');
  // Closing/reopening starts another refresh; an old rejection is silent.
  await evaluate('document.querySelector(".notification-trigger").click()');
  await until('window.requests.length===2 && document.activeElement?.dataset.notificationId==="n1"');
  await evaluate('document.querySelector("[data-notification-id=n2]").focus(); window.requests[0].reject(Error("old refresh")); window.requests[1].resolve()');
  await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
  assert.equal(await evaluate('document.activeElement?.dataset.notificationId'),'n2');
  assert.equal(await evaluate('window.toasts.length'),0);
  // A bulk write blocks duplicate bulk actions, not independent navigation.
  await evaluate('document.querySelector(".notification-action").click()');
  await until('document.querySelector(".notification-action").disabled');
  assert.equal(await evaluate('document.querySelector(".notification-item").disabled'),false);
  await evaluate('document.querySelector("[data-notification-id=n1]").click(); window.finishMutation()');
  await until('window.opened.length===2');
  // A current refresh failure reports an error and leaves rows actionable.
  await evaluate('document.querySelector(".notification-trigger").click()');
  await until('window.requests.length===3');
  await evaluate('window.requests[2].reject(Error("current refresh"))');
  await until('window.toasts.length===1');
  assert.equal(await evaluate('document.querySelector(".notification-item").disabled'),false);
  fs.writeFileSync(path.join(scratch,'result.json'),JSON.stringify({passed:true,checks:['pending refresh navigation','close/reopen stale failure','late refresh focus','bulk action navigation','refresh failure recovery']}));
  win.destroy();
}
run().then(()=>app.exit(0)).catch(error=>{fs.writeFileSync(path.join(scratch,'result.json'),JSON.stringify({passed:false,error:String(error.stack)}));app.exit(1)});
