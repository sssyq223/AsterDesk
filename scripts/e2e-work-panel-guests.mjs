#!/usr/bin/env node
/** Real application guest overlays, isolated profile and local-only HTTP fixture.
 * Run after desktop build; set ASTERDESK_HOST_BIN to the built Host executable.
 * No real session data or model requests. Artifacts remain in scratch/temp.
 */
import assert from "node:assert/strict";
import {createServer} from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertDesktopBuild, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const root = repositoryRoot();
const { appDir } = assertDesktopBuild(root);
const { electronBinary } = resolveElectronBinary(root);
const binary = resolveHostBinary();
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "guest-app-"));
const port = Number(process.env.ASTERDESK_CHROME_CDP_PORT || 19487);
const pending = new Map();
let sequence = 0;
let socket;
let child;
let output = "";
let failed = false; let fixtureServer; let fixtureUrl;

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
  // Keep awaited renderer promises reachable while transcript rendering triggers GC.
  const retained = `globalThis.__guestTestEvaluation = Promise.resolve((0,eval)(${JSON.stringify(expression)}))`;
  const result = await send("Runtime.evaluate", { expression: retained, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function settle() {
  await evaluate(`(async () => {
    await new Promise(requestAnimationFrame);
    await Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity)
      .map(a => a.finished.catch(() => {})));
    await new Promise(requestAnimationFrame);
  })()`);
}
async function click(selector, waitForPaint = true) {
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
async function guestEval(target, expression) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  try { return await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(Error('guest evaluation timed out')), 8000);
    ws.onmessage = event => { const r = JSON.parse(event.data); if (r.id !== 1) return;
      clearTimeout(timer); if (r.error || r.result.exceptionDetails) rej(Error(JSON.stringify(r))); else res(r.result.result.value); };
    ws.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
  }); } finally { ws.close(); }
}
async function targets() { return (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); }
console.log('artifacts:', temp);
try {
  await writeFile(join(temp, 'guest.html'), '<!doctype html><meta charset="utf-8"><style>body{background:#d8edfc;font:22px sans-serif;padding:24px}section{height:1400px}</style><h1>Live browser fixture</h1><input value="retained 中文"><p id="ticks"></p><section>Guest state must survive application overlays.</section><script>window.marker="retained";window.ticks=0;setInterval(()=>document.querySelector("#ticks").textContent=++ticks,50)</script>');
  fixtureServer=createServer(async (_req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end(await readFile(join(temp,'guest.html')))});
  await new Promise(resolve=>fixtureServer.listen(0,'127.0.0.1',resolve));
  fixtureUrl='http://127.0.0.1:'+fixtureServer.address().port+'/guest.html';
  const host = new Host(binary, join(temp, "data"));
  let sessionId, plainSessionId, blankBrowserSessionId;
  try {
    await host.start();
    await host.call("workspace.set", { path: temp });
    const { session } = await host.call("session.create", { title: "Guest overlay regression" });
    sessionId = session.id;
    plainSessionId = (await host.call("session.create", { title: "Plain motion fixture" })).session.id;
    blankBrowserSessionId = (await host.call("session.create", { title: "Retained blank browser fixture" })).session.id;
    // Exercise real cold/warm transcript selection, not only empty sessions.
    for (const id of [sessionId, plainSessionId, blankBrowserSessionId]) {
      for (let index = 0; index < 24; index++) {
        await host.call('session.appendMessage', { sessionId: id, message: {
          id: `fixture-${index}`, role: index % 2 ? 'assistant' : 'user',
          content: `Local fixture message ${index + 1}.\n\n` + 'Retain each conversation and its browser independently. '.repeat(25),
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        } });
      }
    }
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
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await waitFor(() => evaluate(`!!document.querySelector('.main-pane') && !document.querySelector('.startup-splash')`), "ready shell");
  await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(blankBrowserSessionId)})`);
  await waitFor(() => evaluate(`document.querySelector('.app-work-panel-toggle')?.disabled === false`), 'blank browser session');
  await settle();
  await click('.app-work-panel-toggle');
  await waitFor(() => evaluate(`!!document.querySelector('[data-work-panel-launcher-item="pi.browser/browser"]')`), 'blank browser launcher');
  await click('[data-work-panel-launcher-item="pi.browser/browser"]');
  await waitFor(async () => (await targets()).some(t => t.url.includes('/pi.browser/views/browser.html')), 'retained blank browser');
  await settle();
  await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(sessionId)})`);
  await waitFor(() => evaluate(`document.querySelector('.app-work-panel-toggle')?.disabled === false`), "active session");
  await settle();
  await click('.app-work-panel-toggle');
  await waitFor(() => evaluate(`!!document.querySelector('[data-work-panel-launcher-item="pi.browser/browser"]')`), 'browser launcher');
  await settle();
  await click('[data-work-panel-launcher-item="pi.browser/browser"]');
  let chrome;
  await waitFor(async () => { chrome = (await targets()).find(t => t.url.includes('/pi.browser/views/browser.html')); return !!chrome; }, 'browser plugin guest');
  await guestEval(chrome, `document.querySelector('#url').value=${JSON.stringify(fixtureUrl)};document.querySelector('#form').requestSubmit();true`);
  let page;
  await waitFor(async () => { page = (await targets()).find(t => t.url.endsWith('/guest.html')); return !!page; }, 'fixture page guest');
  await waitFor(() => evaluate(`document.querySelectorAll('#work-panel-guest-host webview').length>=2`), 'both DOM guests');
  await settle();
  // UI chrome has no trusted agent invocation. It must not acquire automation
  // authority from a supplied session id or fall back to the visible target.
  await waitFor(() => guestEval(page, `innerWidth > 0 && innerHeight > 0`), 'laid-out fixture viewport');
  const originalDocument = await guestEval(page, 'performance.timeOrigin');
  const retainedScroll = await guestEval(page, 'scrollTo(0, 180);scrollY');
  // A retained toolbar with unchanged geometry emits no ResizeObserver event.
  // Main must request its hole again when returning from a closed-panel session;
  // checking only page DOM or the restore grace window misses a hidden live page.
  for (let index = 0; index < 3; index++) {
    await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(plainSessionId)})`);
    await waitFor(() => evaluate(`!document.querySelector('.work-panel')`), 'plain session hides panel');
    await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(sessionId)})`);
    await waitFor(async () => {
      const state = await evaluate(`window.piDesktop.invoke('asterdesk/workPanel/guests/get')`);
      return state.ok && state.data.guests.some(guest => guest.layer === 'page' && guest.visible && guest.owner?.sessionId === sessionId);
    }, 'returning page is visible in main, independently of restore grace');
    await settle();
    assert.ok(await evaluate(`(async () => {
      const state = await window.piDesktop.invoke('asterdesk/workPanel/guests/get');
      const id = state.data.guests.find(guest => guest.layer === 'page' && guest.visible && guest.owner?.sessionId === ${JSON.stringify(sessionId)})?.id;
      const guest = [...document.querySelectorAll('#work-panel-guest-host webview')]
        .find(element => element.dataset.guestId === id);
      return guest && guest.style.opacity === '1' && guest.dataset.inputBlocked === 'false';
    })()`), 'restored page is painted and accepts input');
    assert.equal(await guestEval(page, 'performance.timeOrigin'), originalDocument, 'restoration never reloads the document');
    assert.equal(await guestEval(page, `document.querySelector('input').value`), 'retained 中文');
    assert.equal(await guestEval(page, 'scrollY'), retainedScroll, 'restoration preserves scroll position');
  }
  await writeFile(join(temp, 'session-restore.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
  await guestEval(page, 'scrollTo(0, 0);true');
  console.log('PASS returning from a closed-panel session restores the retained page without refresh');
  const originalMetrics = await guestEval(page, `({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})`);
  await assert.rejects(guestEval(chrome, `window.pluginBridge.invoke('browser.automation', {action:'viewport',width:390,height:844,sessionId:${JSON.stringify(sessionId)}})`), /requires a calling session/);
  assert.deepEqual(await guestEval(page, `({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})`), originalMetrics);
  console.log('PASS panel bridge rejects automation without trusted invocation context');
  async function narrowTabStrip(width) {
    await evaluate(`(() => {
      const wrap = document.querySelector('.work-panel-tab-strip-wrap');
      wrap.style.flex = ${JSON.stringify(width ? `0 0 ${width}px` : '')};
      wrap.style.maxWidth = ${JSON.stringify(width ? `${width}px` : '')};
    })()`);
    await settle();
  }
  async function assertActiveTabFits() {
    const bounds = await evaluate(`(() => {
      const strip = document.querySelector('.work-panel-tab-strip');
      const tab = strip.querySelector('.work-panel-tab.active');
      const viewport = strip.getBoundingClientRect(), rect = tab.getBoundingClientRect();
      const icon = tab.querySelector('.work-panel-tab-icon').getBoundingClientRect();
      const close = tab.querySelector('.work-panel-tab-close');
      const r = close.getBoundingClientRect();
      return { fits: rect.left >= viewport.left - 1 && rect.right <= viewport.right + 1,
        iconVisible: icon.left >= viewport.left && icon.right <= viewport.right,
        closeHit: close.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) };
    })()`);
    assert.ok(bounds.fits && bounds.iconVisible && bounds.closeHit, JSON.stringify(bounds));
  }
  for (const width of [220, 96, 136]) { await narrowTabStrip(width); await assertActiveTabFits(); }
  await writeFile(join(temp, 'narrow-single-tab.png'), Buffer.from((await send('Page.captureScreenshot')).data,'base64'));
  console.log('PASS narrow single tab: favicon, title start and close remain visible');
  const oldTabId = await evaluate(`document.querySelector('.work-panel-tab-button[aria-selected="true"]').closest('[data-work-panel-tab-id]').dataset.workPanelTabId`);
  await click('.work-panel-new-tab');
  await click('[data-work-panel-launcher-item="pi.browser/browser"]');
  const newTabId = await evaluate(`document.querySelector('.work-panel-tab-button[aria-selected="true"]').closest('[data-work-panel-tab-id]').dataset.workPanelTabId`);
  assert.notEqual(newTabId, oldTabId, 'New -> Browser creates an independent tab');
  await waitFor(async () => await guestEval(chrome, `document.querySelector('#url').value === ''`), 'new browser address is blank');
  await assertActiveTabFits();
  assert.equal(await evaluate(`!!document.querySelector('.work-panel-tab-scroll-back')`), true, 'hidden tabs have a left navigation control');
  await writeFile(join(temp, 'narrow-multiple-tabs.png'), Buffer.from((await send('Page.captureScreenshot')).data,'base64'));
  assert.ok((await targets()).some(t => t.id === page.id), 'new browser retains the old page');
  const secondUrl = fixtureUrl + '?tab=second';
  await guestEval(chrome, `document.querySelector('#url').value=${JSON.stringify(secondUrl)};document.querySelector('#form').requestSubmit();true`);
  let secondPage;
  await waitFor(async () => { secondPage = (await targets()).find(t => t.url === secondUrl); return !!secondPage; }, 'second browser page');
  assert.notEqual(secondPage.id, page.id, 'new browser owns a separate page');
  await waitFor(async () => await guestEval(secondPage, `document.readyState === 'complete' && window.marker === 'retained'`), 'second fixture script initialized');
  await guestEval(secondPage, `window.marker='second';document.querySelector('input').value='second page';true`);
  const tabSelector = id => `[data-work-panel-tab-id=${JSON.stringify(id)}]`;
  async function clickTab(id, control = '.work-panel-tab-button') {
    const selector = tabSelector(id) + ' ' + control;
    const side = await evaluate(`(() => {
      const strip = document.querySelector('.work-panel-tab-strip').getBoundingClientRect();
      const tab = document.querySelector(${JSON.stringify(tabSelector(id))}).getBoundingClientRect();
      return tab.left < strip.left ? 'back' : tab.right > strip.right ? 'forward' : null;
    })()`);
    if (side) await click('.work-panel-tab-scroll-' + side);
    await click(selector);
  }
  await clickTab(oldTabId);
  await waitFor(async () => await guestEval(chrome, `document.querySelector('#url').value === ${JSON.stringify(fixtureUrl)}`), 'old browser address restored');
  assert.equal(await guestEval(page, 'marker'), 'retained', 'old page state is preserved');
  assert.equal(await guestEval(page, `document.querySelector('input').value`), 'retained 中文');
  await clickTab(newTabId);
  await waitFor(async () => await guestEval(chrome, `document.querySelector('#url').value === ${JSON.stringify(secondUrl)}`), 'second browser address restored');
  assert.equal(await guestEval(secondPage, 'marker'), 'second');
  console.log('PASS independent browser tabs and retained page state');
  await clickTab(newTabId, '.work-panel-tab-close');
  // Explicit close may dispose and recreate the shared browser toolbar guest.
  await waitFor(async () => {
    chrome = (await targets()).find(t => t.url.includes('/pi.browser/views/browser.html'));
    if (!chrome) return false;
    return await guestEval(chrome, `document.querySelector('#url')?.value === ${JSON.stringify(fixtureUrl)}`);
  }, 'closing second browser restores old page');
  await narrowTabStrip(null);
  console.log('PASS closing new browser restores the original page');
  await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(blankBrowserSessionId)})`);
  await settle();
  await waitFor(async () => {
    chrome = (await targets()).find(t => t.url.includes('/pi.browser/views/browser.html'));
    return chrome && await guestEval(chrome, `document.querySelector('#url')?.value === ''`);
  }, 'retained blank browser must not inherit another session URL');
  const blankState = await evaluate(`window.piDesktop.invoke('asterdesk/workPanel/guests/get')`);
  assert.ok(blankState.ok && !blankState.data.guests.some(g => g.visible && g.layer === 'page'), 'blank browser must not display another session page');
  const otherSessionUrl = fixtureUrl + '?session=blank-owner';
  await guestEval(chrome, `document.querySelector('#url').value=${JSON.stringify(otherSessionUrl)};document.querySelector('#form').requestSubmit();true`);
  let otherSessionPage;
  await waitFor(async () => { otherSessionPage = (await targets()).find(t => t.url === otherSessionUrl); return !!otherSessionPage; }, 'other session page');
  assert.notEqual(otherSessionPage.id, page.id);
  await waitFor(async () => await guestEval(otherSessionPage, `document.readyState === 'complete' && window.marker === 'retained'`), 'other session fixture script initialized');
  await guestEval(otherSessionPage, `window.marker='other-session';true`);
  for (let i = 0; i < 2; i++) {
    await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(sessionId)})`);
    await settle();
    await waitFor(async () => await guestEval(chrome, `document.querySelector('#url').value === ${JSON.stringify(fixtureUrl)}`), 'first session owns its address');
    assert.equal(await guestEval(page, 'marker'), 'retained');
    await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(blankBrowserSessionId)})`);
    await settle();
    await waitFor(async () => await guestEval(chrome, `document.querySelector('#url').value === ${JSON.stringify(otherSessionUrl)}`), 'second session owns its address');
    assert.equal(await guestEval(otherSessionPage, 'marker'), 'other-session');
  }
  await click('.work-panel-tab.active .work-panel-tab-close');
  await waitFor(() => evaluate(`!!document.querySelector('[data-work-panel-launcher-item="pi.browser/browser"]')`), 'closed browser returns to launcher');
  const emptyBrowserLabel = await evaluate(`document.querySelector('[data-work-panel-launcher-item="pi.browser/browser"]').textContent.trim()`);
  await click('[data-work-panel-launcher-item="pi.browser/browser"]');
  await waitFor(async () => {
    chrome = (await targets()).find(t => t.url.includes('/pi.browser/views/browser.html'));
    return chrome && await guestEval(chrome, `document.querySelector('#url')?.value === ''`);
  }, 'reopened browser address is empty');
  await waitFor(() => evaluate(`document.querySelector('.work-panel-tab.active .work-panel-tab-label')?.textContent === ${JSON.stringify(emptyBrowserLabel)}`), 'reopened browser title clears the previous page');
  console.log('PASS closing and reopening the same browser clears its previous title and URL');
  await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(sessionId)})`);
  await settle();
  console.log('PASS retained blank browser and two populated browser sessions stay isolated');
  await evaluate(`window.__ASTERDESK__.showToast('Guest overlay regression test');true`);
  await settle();
  await writeFile(join(temp, 'app-toast.png'), Buffer.from((await send('Page.captureScreenshot')).data,'base64'));
  const before = await guestEval(page, 'ticks');
  await click('[data-action="new-project"]');
  await waitFor(() => evaluate(`!!document.querySelector('.project-create-dialog')`), 'actual create-project dialog');
  await evaluate(`document.querySelector('.work-panel [aria-valuenow]').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}));true`);
  await settle();
  const state = await evaluate(`window.piDesktop.invoke('asterdesk/workPanel/guests/get')`);
  assert.ok(state.ok && state.data.guests.filter(g=>g.visible).length>=2, 'overlays keep both guests visible');
  const hit = await evaluate(`(()=>{const r=document.querySelector('.project-create-dialog').getBoundingClientRect();return document.elementFromPoint(r.right-12,r.top+r.height/2)?.closest('.project-create-dialog')!==null})()`);
  assert.equal(hit,true,'real dialog is hit-testable above guests');
  const rect=await evaluate(`(()=>{const r=document.querySelector('.project-create-dialog').getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom}})()`);
  const bounds=state.data.guests.find(g=>g.visible&&g.layer==='page').bounds;
  assert.ok(rect.right>bounds.x&&rect.left<bounds.x+bounds.width&&rect.bottom>bounds.y&&rect.top<bounds.y+bounds.height,'dialog must overlap the actual page');
  await writeFile(join(temp, 'app-project-dialog.png'), Buffer.from((await send('Page.captureScreenshot')).data,'base64'));
  assert.ok(await guestEval(page,'ticks') > before,'page keeps running under real dialog');
  await click('.project-create-dialog-close');
  await waitFor(() => evaluate(`!document.querySelector('.project-create-dialog')`), 'dialog closed');
  assert.equal(await guestEval(page,'marker'),'retained');
  await waitFor(() => evaluate(`!document.querySelector('.toast')`), 'overlay toast no longer covers panel toggle');
  await click('.app-work-panel-toggle');await delay(200);await click('.app-work-panel-toggle');await settle();
  const pageAfter=(await targets()).find(t=>t.id===page.id);
  assert.ok(pageAfter,'collapse retains page identity');
  assert.equal(await guestEval(pageAfter,'marker'),'retained');
  async function recordMotion(label, action) {
    await evaluate(`(() => {
      window.motionSamples=[];window.motionRecording=true;
      const sample=()=>{
        if(!window.motionRecording)return;
        const panel=document.querySelector('.work-panel');const host=document.querySelector('#work-panel-guest-host');
        const viewport=panel?.querySelector('.work-panel-viewport')?.getBoundingClientRect();
        const content=panel?.querySelector('.work-panel-main')?.getBoundingClientRect();
        motionSamples.push({time:performance.now(),width:viewport?.width??0,left:viewport?.left??innerWidth,contentWidth:content?.width??0,clip:host?.style.clipPath,opacity:host?.style.opacity,visible:[...(host?.querySelectorAll('webview')??[])].filter(e=>Number(getComputedStyle(host).opacity)>0&&getComputedStyle(e).visibility==='visible'&&Number(getComputedStyle(e).opacity)>0).length});
        requestAnimationFrame(()=>setTimeout(sample,0));
      };sample();return true;
    })()`);
    await action();
    await delay(330);
    const samples=await evaluate('window.motionRecording=false;window.motionSamples');
    await writeFile(join(temp,label+'.json'),JSON.stringify(samples,null,2));
    return samples;
  }
  const fullWidth=await evaluate("document.querySelector('.work-panel-main').getBoundingClientRect().width");
  await guestEval(page,'window.motionResizes=0;addEventListener("resize",()=>motionResizes++)');
  const closing=await recordMotion('session-close',()=>evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(plainSessionId)})`));
  // Session selection intentionally replaces layout before paint. Only manual
  // close/open uses motion; carrying A's exit into B would expose A's page.
  assert.ok(closing.filter(s=>s.width>1).every(s=>Math.abs(s.contentWidth-fullWidth)<2),'session close pins content width');
  assert.equal(closing.at(-1).width,0,'plain session releases dock');
  assert.equal(closing.at(-1).visible,0,'plain session has no ghost guests');
  const reopening=await recordMotion('session-reopen',()=>evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(sessionId)})`));
  assert.ok(reopening.at(-1).width > 0, 'returning to the owner restores its panel');
  assert.equal(await guestEval(page,'marker'),'retained');
  assert.equal(await guestEval(page,'motionResizes'),0,'session motion does not resize live page');
  const manualClose=await recordMotion('manual-close',()=>click('.app-work-panel-toggle',false));
  const manualOpen=await recordMotion('manual-open',()=>click('.app-work-panel-toggle',false));
  assert.ok(manualClose.some(s=>s.width>2&&s.width<fullWidth-2));
  assert.ok(manualOpen.some(s=>s.width>2&&s.width<fullWidth-2));
  for(let i=0;i<3;i++){
    await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(plainSessionId)})`);
    await delay(35);
    await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(sessionId)})`);
    await delay(50);
  }
  await settle();await delay(250);
  assert.equal(await evaluate("!!document.querySelector('.work-panel:not(.is-exiting)')"),true,'rapid switch keeps destination panel');
  assert.equal(await guestEval(page,'marker'),'retained');
  assert.equal(await guestEval(page,'document.querySelector("input").value'),'retained 中文');
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(plainSessionId)})`);
  await delay(250);
  assert.equal(await evaluate("!!document.querySelector('.work-panel')"),false,'reduced motion closes without a stuck dock');
  await evaluate(`window.__ASTERDESK__.selectSession(${JSON.stringify(sessionId)})`);
  await settle();await delay(100);
  assert.equal(await evaluate("!!document.querySelector('.work-panel:not(.is-exiting)')"),true);
  await send('Emulation.setEmulatedMedia',{features:[]});
  await evaluate(`window.__ASTERDESK__.showToast('Personal assistants cannot be deleted through this action',{variant:'error',durationMs:60000});true`);
  await settle();
  const toastLayer=await evaluate(`(()=>{
    const toast=document.querySelector('.toast-viewport');
    const panel=document.querySelector('.work-panel-viewport').getBoundingClientRect();
    toast.style.left=(panel.left+160)+'px';toast.style.top='100px';
    const card=toast.querySelector('.toast');const r=card.getBoundingClientRect();
    const x=Math.max(panel.left+10,r.left+10), y=r.top+r.height/2;
    return {root:toast.parentElement===document.body,overlap:x<Math.min(r.right,panel.right),hit:!!document.elementFromPoint(x,y)?.closest('.toast'),chatRight:document.querySelector('.work-panel').previousElementSibling.getBoundingClientRect().right,panelLeft:panel.left};
  })()`);
  assert.ok(toastLayer.root && toastLayer.overlap && toastLayer.hit,'real toast paints and hit-tests above guest');
  assert.ok(toastLayer.chatRight<=toastLayer.panelLeft+1,'browser clip does not cover chat allocation');
  await writeFile(join(temp,'toast-over-browser.png'),Buffer.from((await send('Page.captureScreenshot')).data,'base64'));
  const intervals=manualOpen.slice(1).map((s,i)=>s.time-manualOpen[i].time);
  const metrics={checks:['narrow tabs retain icon and close button with working overflow controls','New -> Browser opens an independent blank tab and preserves both pages','retained blank and populated browsers stay isolated across conversations','close/reopen of the same browser ID resets its title and URL','real application overlay layering and live page','session switch hides foreign pages and restores owner','fixed content width','zero page resize during session switch','manual close/open intermediate frames','rapid A/B switches keep correct panel','page identity and form retained'],pageId:page.id,manualOpenFrames:manualOpen.length,maxFrameInterval:Math.max(...intervals)};
  await writeFile(join(temp,'result.json'),JSON.stringify({ok:true,...metrics},null,2));
  await writeFile(join(temp,'motion-final.png'),Buffer.from((await send('Page.captureScreenshot')).data,'base64'));
  console.log('PASS full application dock motion',JSON.stringify(metrics));
} catch(error) {
  failed=true;console.error(error);console.error(output);
  if(socket?.readyState===1) { try {await writeFile(join(temp,'failure.png'),Buffer.from((await send('Page.captureScreenshot')).data,'base64'));console.error(await evaluate(`({title:document.title,buttons:[...document.querySelectorAll('button')].map(b=>({text:b.textContent?.slice(0,60),action:b.getAttribute('data-action'),tool:b.getAttribute('data-work-panel-launcher-item')})).slice(-60)})`));}catch{}}
} finally {
  fixtureServer?.closeAllConnections();fixtureServer?.close();
  socket?.close();for(const entry of pending.values())clearTimeout(entry.timer);
  if (child && child.exitCode === null) {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {stdio:"ignore"});
      await once(killer, "exit");
    } else { child.kill("SIGTERM"); }
  }
}
process.exitCode=failed?1:0;
