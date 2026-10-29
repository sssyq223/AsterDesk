#!/usr/bin/env node
/** Real application message actions, isolated profile and local PNG fixture.
 * Run after desktop build; set ASTERDESK_HOST_BIN to the built Host executable.
 * No real session data or model requests. Artifacts remain in scratch/temp.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertDesktopBuild, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const root = repositoryRoot();
const { appDir } = assertDesktopBuild(root);
const { electronBinary } = resolveElectronBinary(root);
const binary = resolveHostBinary();
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "message-actions-"));
const port = Number(process.env.ASTERDESK_CHROME_CDP_PORT || 19487);
const pending = new Map();
let sequence = 0;
let socket;
let child;
let output = "";
let failed = false;

async function waitFor(predicate, label) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}
function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, 15_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function settle() {
  await delay(120);
}
async function click(selector, waitForPaint = true) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({block:'center',behavior:'instant'});true`);
  await delay(120);
  const point = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing target: ' + ${JSON.stringify(selector)});
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) throw new Error('Obscured target: ' + ${JSON.stringify(selector)} + ' by ' + document.elementFromPoint(x, y)?.className);
    return { x, y };
  })()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
  if (waitForPaint) await settle();
}
console.log('artifacts:', temp);
try {
  const host = new Host(binary, join(temp, "data"));
  let sessionId;
  try {
    await host.start();
    await host.call("workspace.set", { path: temp });
    const { session } = await host.call("session.create", { title: "Message actions fixture" });
    sessionId = session.id;
    const imageData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAIAAABM5OhcAAABt0lEQVR4nO3CVRYQBABE0VmnoAgqUnaDlGBixxNEsBO7AzcxK3IT8/nuubmD2vM5QO35HKT2fO6k9nzuovZ8DlF7PndTez6HqT2fI9Sezz3Uns+91J7PfdSez1Fqz+d+as/nGLXnc5za8zlB7fmcpPZ8TlF7Pg9Qez4PUns+D1F7Pg9Tez6PUHs+j1J7Po9Rez6PU3s+T1B7Pk9Sez5PUXs+T1N7Ps9Qez6nqT2fM9Sez7PUns9Zas/nHLXnc57a87lA7flcpPZ8nqP2fC5Rez6XqT2f56k9nxeoPZ8XqT2fl6g9n5epPZ9XqD2fK9Sez6vUns9r1J7P69SezxvUns+b1J7PW9Sez9vUns871J7Pu9Sez3vUng/Uns/71J7PVWrP5xq15/MBtedzndrz+ZDa87lB7fncpPZ8PqL2fD6m9nw+ofZ8PqX2fD6j9nw+p/Z8vqD2fL6k9ny+ovZ8vqb2fL6h9ny+pfZ8blF7Pt9Rez7fU3s+P1B7Pj9Sez4/UXs+P1N7Pr9Qez6/Uns+v1F7Pr9Tez5/UHs+f1J7Pn9Rez5/U3s+/1B7Pv9Sez63qT2f/6g9/z8DLXhZGt0WVAAAAABJRU5ErkJggg==";
    const imageDir = join(temp, 'data', 'scratch', sessionId);
    await mkdir(imageDir, {recursive:true});
    const image = join(imageDir, 'fixture.png');
    await writeFile(image, Buffer.from(imageData.split(',')[1], 'base64'));
    for (const message of [
      {id:'u1',role:'user',content:'Edit these images',attachments:[{kind:'image',name:'first.png',ref:image,mimeType:'image/png'},{kind:'image',name:'second.png',ref:image,mimeType:'image/png'}]},
      {id:'a1',role:'assistant',content:'First answer'},
      {id:'u2',role:'user',content:'Keep this later round'},
      {id:'a2',role:'assistant',content:'Later answer must remain'},
      {id:'image-only',role:'user',content:'',attachments:[{kind:'image',name:'only.png',ref:image,mimeType:'image/png'}]},
    ]) await host.call('session.appendMessage',{sessionId,message:{...message,status:'complete',createdAt:new Date().toISOString()}});
  } finally {
    await host.stop();
  }
  const env = { ...process.env, ASTERDESK_DATA_DIR: join(temp, "data"),
    ASTERDESK_HOST_BIN: binary, ASTERDESK_START_MAXIMIZED: "0", ELECTRON_RENDERER_URL: "" };
  delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(electronBinary, [`--remote-debugging-port=${port}`, `--user-data-dir=${join(temp, "profile")}`, "."],
    { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", data => { output = (output + data).slice(-4000); });
  child.stderr.on("data", data => { output = (output + data).slice(-4000); });
  let target;
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
      target = (await response.json()).find(t => t.type === "page" && t.url.includes("out/renderer/index.html") && !t.url.includes("surface="));
      return !!target;
    } catch { return false; }
  }, "renderer target");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    const entry = pending.get(message.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  };
  await waitFor(() => evaluate(`!!document.querySelector('.main-pane') && !document.querySelector('.startup-splash')`), "ready shell");
  await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(sessionId)})`);
  await waitFor(() => evaluate(`document.querySelector('.app-work-panel-toggle')?.disabled === false`), "active session");
  await settle();
  const row='[data-message-id="u1"]';
  await waitFor(()=>evaluate(`!!document.querySelector('${row} .message-attachment-image img')`),'image-bearing message');
  await send('Input.dispatchMouseEvent',{type:'mouseWheel',x:700,y:300,deltaX:0,deltaY:-1800});await delay(300);
  await evaluate(`document.querySelector('${row}').scrollIntoView({block:'center'});true`);
  await click(`${row} button:has(svg.lucide-pencil-line)`);
  await waitFor(()=>evaluate(`document.querySelectorAll('${row} .message-edit-attachment').length===2`),'edit thumbnails');
  assert.equal(await evaluate(`document.querySelectorAll('${row} .message-edit img').length`),2);
  await writeFile(join(temp,'edit-attachments.png'),Buffer.from((await send('Page.captureScreenshot')).data,'base64'));
  await click(`${row} .message-edit-attachment-remove`);
  assert.equal(await evaluate(`document.querySelectorAll('${row} .message-edit-attachment').length`),1);
  await click(`${row} .message-edit-cancel`);
  await click(`${row} button:has(svg.lucide-pencil-line)`);
  assert.equal(await evaluate(`document.querySelectorAll('${row} .message-edit-attachment').length`),2,'cancel restores original attachments');
  await click(`${row} .message-edit-attachment-remove`);
  await click(`${row} .message-edit-attachment-remove`);
  assert.equal(await evaluate(`document.querySelector('${row} .message-edit-submit').disabled`),false,'text-only edit remains valid');
  await click(`${row} .message-edit-cancel`);
  await evaluate(`document.querySelector('[data-message-id="image-only"]').scrollIntoView({block:'center'});true`);
  await click('[data-message-id="image-only"] button:has(svg.lucide-pencil-line)');
  await click('[data-message-id="image-only"] .message-edit-attachment-remove');
  assert.equal(await evaluate(`document.querySelector('[data-message-id="image-only"] .message-edit-submit').disabled`),true,'empty text plus removed last image cannot submit');
  await click('[data-message-id="image-only"] .message-edit-cancel');
  await evaluate(`document.querySelector('${row}').scrollIntoView({block:'center'});true`);
  await click(`${row} button.copy-btn.danger`);
  await waitFor(()=>evaluate(`!!document.querySelector('.message-delete-dialog')`),'delete confirmation');
  assert.equal(await evaluate(`!!document.querySelector('${row}')`),true,'opening does not delete');
  assert.equal(await evaluate(`document.querySelector('.message-delete-cancel') === document.activeElement`),true,'cancel receives focus');
  await click('.message-delete-cancel');
  assert.equal(await evaluate(`!!document.querySelector('${row}') && !document.querySelector('.message-delete-dialog')`),true,'cancel preserves message');
  await click(`${row} button.copy-btn.danger`);
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await waitFor(()=>evaluate(`!document.querySelector('.message-delete-dialog')`),'escape closes confirmation');
  const menuPoint=await evaluate(`(() => { const r=document.querySelector('${row} .message-bubble').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
  for(const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{type,...menuPoint,button:'right',clickCount:1});
  await waitFor(()=>evaluate(`!!document.querySelector('[data-context-menu-item="delete"]')`),'message menu');
  await click('[data-context-menu-item="delete"]');
  await waitFor(()=>evaluate(`!!document.querySelector('.message-delete-dialog')`),'menu delete confirmation');
  assert.equal(await evaluate(`!!document.querySelector('${row}')`),true,'menu opening does not delete');
  await click('.message-delete-confirm');
  await waitFor(()=>evaluate(`!document.querySelector('${row}')`),'delete completed');
  const result=await evaluate(`window.piDesktop.invoke('asterdesk/session/get',${JSON.stringify(sessionId)},{conversationLimit:10})`);
  assert.equal(result.ok,true,JSON.stringify(result));
  const messages=result.data.session.messages;
  assert.ok(!messages.some(m=>m.id==='u1'||m.id==='a1'));
  assert.ok(messages.some(m=>m.id==='u2')&&messages.some(m=>m.id==='a2'),'later round retained');
  assert.equal(messages.find(m=>m.id==='image-only').attachments.length,1);
  await writeFile(join(temp,'after-delete.png'),Buffer.from((await send('Page.captureScreenshot')).data,'base64'));
  await writeFile(join(temp,'result.json'),JSON.stringify({ok:true,ids:messages.map(m=>m.id),checks:['edit image previews','remove individual image','cancel restores images','all images removed with text','image-only cannot submit empty','delete confirmation from button and menu','cancel and Escape preserve message','confirmation focuses cancel','confirmed delete removes only owned round','next RPC responds']},null,2));
  console.log('PASS message deletion and attachment edit interactions');
} catch(error) {
  failed=true;console.error(error);console.error(output);
  if(socket?.readyState===1) { try {await writeFile(join(temp,'failure.png'),Buffer.from((await send('Page.captureScreenshot')).data,'base64'));console.error(await evaluate(`({title:document.title,buttons:[...document.querySelectorAll('button')].map(b=>({text:b.textContent?.slice(0,60),action:b.getAttribute('data-action'),tool:b.getAttribute('data-work-panel-launcher-item')})).slice(-60)})`));}catch{}}
} finally {
  socket?.close();for(const entry of pending.values())clearTimeout(entry.timer);
  if (child && child.exitCode === null) {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {stdio:"ignore"});
      await once(killer, "exit");
    } else { child.kill("SIGTERM"); }
  }
}
process.exitCode=failed?1:0;
