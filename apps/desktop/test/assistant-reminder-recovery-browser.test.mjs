import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));

// Real React components and renderer API; only the preload IPC edge is replaced.
test("reminder recovery controls respect immutable delivery payloads in both surfaces", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser", timeout: 90000,
}, async t => {
  assert.ok(process.env.PI_SCRATCH_DIR, "test-env must provide an isolated scratch directory");
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "reminder-recovery-ui-"));
  try {
    const entry = join(directory, "entry.jsx");
    const i18n = join(directory, "i18n.js");
    writeFileSync(i18n, `import { en } from ${modulePath(join(root, "../../packages/i18n/src/locales/en/index.ts"))};
export const useTranslation = () => ({ t: key => key.split('.').reduce((value, part) => value?.[part], en) ?? key });`);
    writeFileSync(entry, `
import React, { act } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { flushSync } from ${modulePath(require.resolve("react-dom"))};
import { AssistantReminderPopover } from ${modulePath(join(root, "src/components/AssistantReminderPopover.tsx"))};
import { AssistantRemindersPanel } from ${modulePath(join(root, "src/components/AssistantRemindersPanel.tsx"))};
import { IPC } from ${modulePath(join(root, "../../packages/shared/src/protocol.ts"))};
` + String.raw`
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const checks = [], calls = [];
const check = (condition, message) => checks.push({ pass: Boolean(condition), message });
const root = createRoot(document.getElementById('root'));
const tick = async () => { await act(async () => {}); };
let changed = 0, deferred;
window.piDesktop = { platform: 'win32', async invoke(channel, input) {
  if (channel !== IPC.invoke.assistantReminder) throw Error('Unexpected IPC '+channel);
  calls.push(structuredClone(input));
  if (deferred) await deferred;
  return { ok: true, data: { ok: true } };
}};
const base = { id:'reminder', sourceSessionId:'assistant', messageId:'assistant-reminder:reminder', text:'Water', dueAt:Date.now()+3600000, createdAt:Date.now(), updatedAt:Date.now(), state:'scheduled', revision:7, failures:0, registrationKey:'register', requestFingerprint:'a'.repeat(64), recurrence:{ frequency:'weekly', weekdays:[1,3] } };
const buttons = () => [...document.querySelectorAll('button')];
const button = label => buttons().find(node => node.textContent.trim() === label);
const click = async node => { if (!node) throw Error('Missing control'); flushSync(() => node.click()); await tick(); };
const setInput = async (node, value) => {
  const proto = node.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto,'value').set.call(node,value);
  flushSync(() => node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input',{bubbles:true})));
  await tick();
};
const render = async (surface, row, enabled=true) => {
  flushSync(() => root.render(<surface.Component key={surface.name+':'+row.id+':'+row.state+':'+enabled} enabled={enabled} reminders={[row]} alwaysShowTrigger onChanged={async()=>{changed++;}} />));
  await tick();
  if (surface.name === 'popover' && !document.querySelector('[role=dialog]')) await click(document.querySelector('.assistant-reminder-trigger'));
};
(async () => {
  for (const surface of [{name:'panel',Component:AssistantRemindersPanel,save:'保存提醒'}, {name:'popover',Component:AssistantReminderPopover,save:'Save'}]) {
    const label = text => surface.name+': '+text;
    const edit = surface.name === 'panel' ? '编辑' : 'Edit';
    const contentField = surface.name === 'panel' ? 'input[aria-label="提醒内容"]' : 'input[aria-label="Reminder text"]';
    const repeatField = surface.name === 'panel' ? 'select[aria-label="重复周期"]' : 'select[aria-label="Repeat"]';
    await render(surface,{...base,id:'report',state:'failed',deliveryStartedAt:Date.now()-1000,reportTarget:{sessionId:'worker',messageId:'receipt'}});
    check(!button('Retry'),label('failed reports hide ordinary Retry'));
    check(!document.querySelector('[title*="Retry the original"]'),label('failed reports do not advertise ordinary recovery'));
    const beforeCancel=calls.length;
    await click(button('Cancel'));
    check(calls.length===beforeCancel+1 && calls.at(-1).action==='cancel' && calls.at(-1).revision===7,label('failed reports retain revision-guarded cancellation'));

    await render(surface,{...base,id:'failed',state:'failed',deliveryStartedAt:Date.now()-1000});
    let release; deferred=new Promise(resolve=>{release=resolve;});
    const beforeRetry=calls.length, beforeChanged=changed;
    await click(button('Retry'));
    check(button('Retry')?.disabled && button('Cancel')?.disabled,label('recovery disables overlapping actions'));
    await click(button('Retry'));
    const command=calls.at(-1);
    check(calls.length===beforeRetry+1 && command.id==='failed' && command.revision===7 && command.action==='update' && !('text' in command) && !('recurrence' in command) && Number.isFinite(Date.parse(command.dueAt)),label('retry sends one time-only update with the original identity'));
    deferred=undefined; release(); await tick();
    check(changed===beforeChanged+1 && !button('Retry')?.disabled,label('successful recovery refreshes the surface'));

    await render(surface,{...base,id:'disabled',state:'failed'},false);
    check(!button('Retry') && !button('Cancel'),label('disabled assistant exposes no recovery action'));

    await render(surface,{...base,id:'recovered',deliveryStartedAt:Date.now()-1000});
    await click(button(edit));
    const text=document.querySelector(contentField);
    const recurrence=document.querySelector(repeatField);
    const weekdays=[...document.querySelectorAll('input[type=checkbox]')];
    const time=document.querySelector(surface.name === 'panel' ? 'input[aria-label="提醒时间"]' : 'input[aria-label="Reminder time"]');
    check(text.readOnly || text.disabled,label('recovered message content is locked'));
    check(recurrence.disabled && weekdays.length===7 && weekdays.every(node=>node.disabled),label('recovered recurrence and weekdays are locked'));
    check(!time.disabled && !time.readOnly,label('recovered delivery time remains editable'));
    check(document.getElementById('root').textContent.includes('Only the retry time can be changed'),label('immutable payload restriction is explained'));
    const next='2026-12-21T12:34:56';
    await setInput(time,next);
    const beforeSave=calls.length;
    await click(button(surface.save));
    const saved=calls.at(-1);
    check(calls.length===beforeSave+1 && saved.id==='recovered' && saved.revision===7 && saved.dueAt===new Date(next).toISOString() && !('text' in saved) && !('recurrence' in saved),label('saving a recovered row sends only the changed time'));

    await render(surface,{...base,id:'new'});
    await click(button(edit));
    const freshText=document.querySelector(contentField);
    const freshRule=document.querySelector(repeatField);
    check(!freshText.readOnly && !freshText.disabled && !freshRule.disabled && [...document.querySelectorAll('input[type=checkbox]')].every(node=>!node.disabled),label('unattempted reminders retain normal content and recurrence editing'));
    await setInput(freshText,'Exercise');
    await setInput(freshRule,'daily');
    await click(button(surface.save));
    const fresh=calls.at(-1);
    check(fresh.id==='new' && fresh.text==='Exercise' && fresh.recurrence==='daily',label('normal edits still save content and recurrence'));
  }
  flushSync(()=>root.unmount());
  document.getElementById('results').textContent=JSON.stringify({checks});
})().catch(error=>{document.getElementById('results').textContent=JSON.stringify({error:String(error),checks});});
`);
    const bundle = await build({
      configFile:false, root, logLevel:"silent", esbuild:{jsx:"automatic"},
      plugins:[{name:"isolated-reminder-translations",enforce:"pre",resolveId(source){if(source==="react-i18next") return i18n;}}],
      resolve:{alias:[{find:"react/jsx-runtime",replacement:require.resolve("react/jsx-runtime")}]},
      define:{"process.env.NODE_ENV":JSON.stringify("development")},
      build:{write:false,minify:false,lib:{entry,name:"ReminderRecoveryFixture",formats:["iife"]}},
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item=>item.type==="chunk").code;
    const page=join(directory,"index.html");
    writeFileSync(page,`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="results"></pre><script>window.onerror=message=>document.getElementById('results').textContent=JSON.stringify({error:String(message)});</script><script>${script.replaceAll("</script","<\\/script")}</script></body></html>`);
    const dom=execFileSync(browser,["--headless=new","--disable-gpu","--no-first-run","--disable-background-networking",`--user-data-dir=${join(directory,"profile")}`,"--virtual-time-budget=6000","--dump-dom",pathToFileURL(page).href],{encoding:"utf8",timeout:60000,maxBuffer:12*1024*1024,windowsHide:true,stdio:["ignore","pipe","pipe"]});
    const raw=dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw,"browser results missing: "+dom.slice(0,dom.indexOf("<script>")));
    const result=JSON.parse(raw.replaceAll("&quot;",'"').replaceAll("&gt;",">").replaceAll("&lt;","<").replaceAll("&amp;","&"));
    assert.equal(result.error,undefined,JSON.stringify(result));
    assert.equal(result.checks.length,28,JSON.stringify(result));
    for(const check of result.checks) await t.test(check.message,()=>assert.equal(check.pass,true));
  } finally {
    rmSync(directory,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
});
