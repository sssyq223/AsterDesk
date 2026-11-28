#!/usr/bin/env node
/** Run after remote-web build. Isolated real-browser UI regression; no production data or AI calls. */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mobileClientHtml } from '../packages/remote-web/dist/mobile-client.js';
import { MobileConnectionServer, SUBPROTOCOL, SESSION_ID } from '../apps/desktop/test/fixtures/mobile-connection-server.mjs';
import { edgeExecutable, startEdge, newPage, until, delay } from '../apps/desktop/test/fixtures/mobile-connection-browser.mjs';

const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'thinking-slider-'));
const fixture = new MobileConnectionServer(mobileClientHtml({ appVersion: 'slider-test', subprotocol: SUBPROTOCOL }));
const levels = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
const models = [
  { providerId: 'fixture', providerName: 'Test provider', modelId: 'sol', label: 'GPT-6.1 Sol', thinkingLevels: levels, isDefault: true },
  { providerId: 'fixture', providerName: 'Test provider', modelId: 'plain', label: 'No reasoning', thinkingLevels: ['off'] },
  { providerId: 'fixture', providerName: 'Test provider', modelId: 'short', label: 'Two levels', thinkingLevels: ['low', 'high'] },
];
let session = { id: SESSION_ID, title: 'Thinking slider fixture', status: 'idle', permissionMode: 'ask', providerId: 'fixture', modelId: 'sol', thinkingLevel: 'medium' };
let rejectNext = false, browser, page;
const original = fixture.respond.bind(fixture);
fixture.respond = (peer, method, params) => {
  if (method === 'model/list') return { models };
  if (method === 'session/configure') {
    if (rejectNext) { rejectNext = false; throw Error('Expected configuration rejection'); }
    session = { ...session, ...params, id: SESSION_ID }; return { session };
  }
  const result = original(peer, method, params);
  if (['session/attach', 'session/get'].includes(method)) return { ...result, session };
  if (method === 'session/list') return { ...result, sessions: [session] };
  return result;
};
const passed = [];
try {
  await fixture.start();
  browser = await startEdge(await edgeExecutable(), join(directory, 'profile'));
  page = await newPage(browser, `http://127.0.0.1:${fixture.port}/`);
  const evaluate = expression => page.evaluate(expression);
  const state = () => evaluate(`(()=>{const el=document.querySelector('[role="slider"]');return el?{value:+el.getAttribute('aria-valuenow'),max:+el.getAttribute('aria-valuemax'),label:el.getAttribute('aria-valuetext'),saving:el.getAttribute('aria-disabled')==='true'}:null})()`);
  const count = () => fixture.calls.filter(call => call.method === 'session/configure').length;
  const open = async () => {
    await evaluate(`if(document.querySelector('#chatSheet').dataset.open!=='true')document.querySelector('#chatMore').click()`);
    await evaluate(`if(document.querySelector('#modelThinkingMenu').hidden)document.querySelector('#modelThinkingTrigger').click()`);
    await until(async () => !(await evaluate(`document.querySelector('#modelThinkingMenu').hidden`)), 'model menu open');
  };
  const geometry = async () => {
    let previous;
    return until(async () => {
      const r = await evaluate(`(()=>{const r=document.querySelector('[role="slider"]').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,visible:r.y>=0&&r.bottom<=innerHeight}})()`);
      const stable = r.visible && previous && Math.abs(previous.y-r.y)<0.1 && Math.abs(previous.x-r.x)<0.1;
      previous = r; return stable ? r : false;
    }, 'visible stable slider');
  };
  const touch = async (type, x, y) => page.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y, id: 1, radiusX: 1, radiusY: 1, force: 1 }] });
  const drag = async (ratio, during) => {
    const r = await geometry(), start = r.x + 15, end = start + (r.w - 30) * ratio, y = r.y + r.h / 2;
    await touch('touchStart', start, y); await delay(30);
    await touch('touchMove', end, y); await delay(40);
    if (during) await during();
    await touch('touchEnd', end, y);
  };
  const key = async keyName => {
    await evaluate(`document.querySelector('[role="slider"]').focus()`);
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code: keyName });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code: keyName });
  };
  await until(() => evaluate(`connectionReady && models.length===3`), 'model catalog');
  await evaluate(`window.sliderEvents=[];for(const name of ['pointerdown','pointermove','pointerup','pointercancel'])document.addEventListener(name,e=>sliderEvents.push({type:e.type,x:e.clientX,y:e.clientY,primary:e.isPrimary,button:e.button,target:e.target.className}),true)`);
  await evaluate(`document.querySelector('#headerNewSession').click();newConversationConfig={providerId:'fixture',modelId:'sol',thinkingLevel:'high'};renderComposerControls()`);
  await open(); assert.equal((await state()).value, 3);
  await drag(1, async () => { assert.equal((await state()).value, 5); assert.equal(count(), 0); });
  await until(() => evaluate(`newConversationConfig.thinkingLevel==='max'`), 'new conversation setting');
  assert.equal(count(), 0); passed.push('new conversation uses local config and touch preview');

  await evaluate(`closeControlMenus();setView('list');document.querySelector('[data-session-id="${SESSION_ID}"]').click()`);
  await until(() => evaluate(`currentSessionMeta?.id==='${SESSION_ID}' && !sessionLoad`), 'selected session');
  await open(); assert.equal((await state()).value, 2);
  for (const width of [390, 900]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: true });
    await delay(80);
    const r = await geometry(); assert.ok(r.w > 120 && r.x >= 0 && r.x + r.w <= width); assert.ok(r.h >= 44);
    const before = count();
    await drag(1, async () => { assert.equal(count(), before, 'no RPC before touch release'); });
    await until(async () => (await state()).saving === false, 'saved configuration');
    assert.equal(session.thinkingLevel, 'max');
    assert.equal(count(), width === 390 ? before + 1 : before, 'only changed levels commit');
    const screenshot = await page.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(directory, `slider-${width}.png`), Buffer.from(screenshot.data, 'base64'));
  }
  passed.push('narrow/wide touch geometry and one final RPC');
  const beforeCancel = count(), r = await geometry();
  await touch('touchStart', r.x + 15, r.y + r.h / 2); await delay(20);
  await touch('touchCancel'); await delay(40);
  assert.equal(count(), beforeCancel); assert.equal((await state()).value, 5); passed.push('cancel restores saved value');
  await key('Home'); await until(() => session.thinkingLevel === 'off', 'keyboard Home');
  assert.equal((await state()).label, '关闭');
  await key('End'); await until(() => session.thinkingLevel === 'max', 'keyboard End');
  rejectNext = true; const beforeReject = count();
  await drag(0); await until(async () => count() === beforeReject + 1 && !(await state()).saving, 'failed save settled');
  assert.equal(session.thinkingLevel, 'max'); assert.equal((await state()).value, 5); passed.push('keyboard and failed configuration rollback');
  await evaluate(`document.querySelector('.mobile-model-entry').click()`);
  await evaluate(`document.querySelector('.model-provider-option').click()`);
  await evaluate(`[...document.querySelectorAll('.menu-option')].find(e=>e.textContent.includes('No reasoning')).click()`);
  await until(() => session.modelId === 'plain', 'model choice');
  await open(); assert.equal(await state(), null); passed.push('single-level model hides slider');
  await evaluate(`document.querySelector('.mobile-model-entry').click();document.querySelector('.model-provider-option').click()`);
  await evaluate(`[...document.querySelectorAll('.menu-option')].find(e=>e.textContent.includes('Two levels')).click()`);
  await until(() => session.modelId === 'short', 'two-level choice');
  await open(); assert.equal((await state()).max, 1); assert.equal((await state()).label, '低');
  await key('End'); await until(() => session.thinkingLevel === 'high', 'filtered ladder commit');
  passed.push('model switches use supported levels only');
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.composer-thinking-slider-spark')).animationName`), 'none');
  assert.deepEqual(page.errors, []);
  assert.deepEqual(fixture.violations, ['Expected configuration rejection']);
  const html = await evaluate(`(()=>{const clone=document.documentElement.cloneNode(true);clone.querySelectorAll('script').forEach(e=>e.remove());return '<!doctype html>'+clone.outerHTML})()`);
  await writeFile(join(directory, 'preview.html'), html);
  console.log(JSON.stringify({ ok: true, passed, artifact: directory }, null, 2));
} catch (error) {
  if (page) {
    console.error(JSON.stringify(await page.evaluate(`({events:window.sliderEvents,menu:document.querySelector('#modelThinkingMenu')?.outerHTML.slice(0,1800),viewport:{w:innerWidth,h:innerHeight},errors:window.testErrors})`)));
    const shot=await page.send('Page.captureScreenshot',{format:'png'});
    await writeFile(join(directory,'failure.png'),Buffer.from(shot.data,'base64'));
    console.error('Failure artifact: '+directory);
  }
  throw error;
} finally {
  await page?.close(); await fixture.stop(); await browser?.stop();
  await rm(join(directory, 'profile'), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
