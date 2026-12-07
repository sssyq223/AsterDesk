import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { edgeExecutable, startEdge, newPage, until } from "./fixtures/mobile-connection-browser.mjs";
import { loadStylesSync } from "./helpers/styles.mjs";

const desktop = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(new URL("../../../packages/remote-web/package.json", import.meta.url));
const { build } = require("esbuild");

test("paired devices refresh independently, distinguish identical labels and dispose stale work", { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "asterdesk-device-inventory-"));
  let browser, page, server;
  try {
    await build({ stdin: { resolveDir: desktop, loader: "tsx", contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {createInstance} from 'i18next';
      import {I18nextProvider} from 'react-i18next';
      import zh from '../../packages/i18n/src/locales/zh-CN/index.ts';
      import en from '../../packages/i18n/src/locales/en/index.ts';
      import {RemoteDevicesPage} from './src/components/settings/RemoteDevicesPage.tsx';
      import {LanPairedDevices} from './src/components/settings/LanPairedDevices.tsx';
      const i18n=createInstance();
      await i18n.init({lng:'zh-CN',interpolation:{escapeValue:false},resources:{'zh-CN':{translation:zh},en:{translation:en}}});
      const root=createRoot(document.querySelector('#root'));
      window.fixtureMount=()=>root.render(<I18nextProvider i18n={i18n}><RemoteDevicesPage/></I18nextProvider>);
      window.fixtureUnmount=()=>root.render(null);
      window.fixtureMountInventory=()=>root.render(<React.StrictMode><I18nextProvider i18n={i18n}><LanPairedDevices/></I18nextProvider></React.StrictMode>);
      window.fixtureLanguage=language=>i18n.changeLanguage(language);
      fixtureMount();
    ` }, bundle: true, format: "esm", jsx: "automatic", outfile: join(directory, "fixture.js") });
    const setup = `
      const timers=new Map(),listeners=new Map();let timerId=0;
      window.setInterval=(callback,delay)=>{const id=++timerId;timers.set(id,{callback,delay});return id};
      window.clearInterval=id=>timers.delete(id);
      const first={deviceId:'dev_first-device',label:'iPhone · Safari',roles:['owner'],createdAt:'2026-12-01T08:00:00Z',lastSeenAt:'2026-12-07T08:00:00Z'};
      window.fixture={devices:[first],calls:0,active:0,maxActive:0,hold:false,fail:false,revoked:[],pending:[]};
      window.fixtureEmit=()=>{for(const listener of [...(listeners.get('asterdesk/lanRemote/event/devicesChanged')||[])])listener({})};
      window.fixtureListeners=()=>listeners.get('asterdesk/lanRemote/event/devicesChanged')?.size||0;
      window.fixtureTimers=()=>timers.size;
      window.fixtureRelease=()=>{fixture.hold=false;for(const resolve of fixture.pending.splice(0))resolve()};
      window.piDesktop={platform:'win32',on:(channel,listener)=>{if(!listeners.has(channel))listeners.set(channel,new Set());listeners.get(channel).add(listener);return ()=>listeners.get(channel).delete(listener)},invoke:async(channel,args)=>{
        if(channel==='asterdesk/lanRemote/status'){
          fixture.calls++;fixture.active++;fixture.maxActive=Math.max(fixture.maxActive,fixture.active);
          const devices=structuredClone(fixture.devices);
          if(fixture.hold)await new Promise(resolve=>fixture.pending.push(resolve));
          fixture.active--;
          if(fixture.fail)return {ok:false,error:{message:'Fixture inventory unavailable'}};
          return {ok:true,data:{running:true,port:18765,addresses:['http://192.0.2.1:18765'],devices}};
        }
        if(channel==='asterdesk/relayRemote/status')return {ok:true,data:{configured:false,connected:false,devices:[],diagnostics:{desktopConnected:false,mobileConnected:false,activeDesktopConnections:0,activeMobileConnections:0,reconnecting:false,reconnectAttempt:0}}};
        if(channel==='asterdesk/lanRemote/revokeDevice'){fixture.revoked.push(args.deviceId);fixture.devices=fixture.devices.filter(d=>d.deviceId!==args.deviceId);fixtureEmit();return {ok:true,data:{ok:true}}}
        throw new Error('Unexpected fixture IPC: '+channel);
      }};
    `;
    const styles = loadStylesSync().replace(/@theme\s*\{/g, ":root {");
    await writeFile(join(directory, "index.html"), `<!doctype html><html data-theme="light"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><style>${styles}
      body{margin:0;padding:16px;display:block;overflow:auto}#root{max-width:1000px}</style>
      <div id="root"></div><output id="settingsState" hidden></output><script>${setup}</script><script type="module" src="./fixture.js"></script></html>`);
    server = createServer(async (req, res) => {
      const script = req.url === "/fixture.js";
      res.setHeader("Content-Type", script ? "text/javascript" : "text/html");
      res.end(await readFile(join(directory, script ? "fixture.js" : "index.html")));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    browser = await startEdge(await edgeExecutable(), join(directory, "profile"));
    page = await newPage(browser, `http://127.0.0.1:${server.address().port}/`);
    await until(() => page.evaluate("document.querySelectorAll('.settings-device-row').length===1"), "initial device");
    assert.equal(await page.evaluate("fixtureTimers()"), 0, "LAN inventory has no polling timer");
    // Pairing another identically named browser must become visible without reopening Settings.
    await page.evaluate("fixture.devices.push({...fixture.devices[0],deviceId:'dev_second-device',createdAt:'2026-12-07T09:00:00Z',lastSeenAt:undefined});fixtureEmit()");
    await until(() => page.evaluate("document.querySelectorAll('.settings-device-row').length===2"), "automatically refreshed device inventory", 3000);
    for (const language of ["zh-CN", "en"]) {
      await page.evaluate(`fixtureLanguage(${JSON.stringify(language)})`);
      await until(() => page.evaluate(`document.body.textContent.includes(${JSON.stringify(language === "en" ? "Paired at" : "配对时间")})`), "localized device metadata");
      assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.settings-device-row time')].map(time=>time.dateTime)"),
        ["2026-12-01T08:00:00Z", "2026-12-07T09:00:00Z"], "each record shows only its pairing time");
      assert.equal(await page.evaluate("document.querySelector('#root').textContent.includes('first-device')||document.querySelector('#root').textContent.includes('second-device')"), false, "authorization IDs do not clutter the inventory");
      assert.equal(await page.evaluate(`document.querySelector('#root').textContent.includes(${JSON.stringify(language === "en" ? "Last accessed:" : "最近访问：")})`), false);
      assert.equal(await page.evaluate(`document.querySelector('#root').textContent.includes(${JSON.stringify(language === "en" ? "Names come from the browser" : "名称来自浏览器识别")})`), false);
      assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.settings-device-details')].map(details=>details.innerText)"),
        Array(2).fill(`iPhone · Safari\n${language === "en" ? "owner · expires never" : "owner · 有效期至 永久"}`), "left column retains only name and access details");
      for (const width of [1000, 760, 320]) {
        await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
        const boxes = await page.evaluate(`([...document.querySelectorAll('.settings-device-row')].map(row=>{
          const bounds=row.getBoundingClientRect(),details=row.querySelector('.settings-device-details').getBoundingClientRect(),
            time=row.querySelector('time').getBoundingClientRect(),button=row.querySelector('button').getBoundingClientRect();
          return {height:bounds.height,overflow:row.scrollWidth>row.clientWidth,
            ordered:time.left>=button.right,contained:time.right<=bounds.right&&button.left>=bounds.left,
            separate:details.right<=button.left||details.bottom<=button.top};
        }))`);
        assert.equal(await page.evaluate("document.documentElement.scrollWidth>innerWidth"), false, `${language}/${width}: no page overflow`);
        for (const box of boxes) {
          assert.ok(!box.overflow && box.ordered && box.contained && box.separate, `${language}/${width}: ${JSON.stringify(box)}`);
          if (width >= 760) assert.ok(box.height <= 80, `paired device row stays compact: ${JSON.stringify(box)}`);
        }
      }
    }
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.evaluate("fixtureLanguage('zh-CN')");
    // Events change the device inventory only, preserving edits in the parent page.
    await page.evaluate(`(()=>{const input=document.querySelector('input[aria-label="固定端口"]');
      const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
      setter.call(input,'19999');input.dispatchEvent(new Event('input',{bubbles:true}));fixtureEmit()})()`);
    await until(() => page.evaluate("fixture.active===0"), "event refresh settled");
    assert.equal(await page.evaluate("document.querySelector('input[aria-label=\"固定端口\"]').value"), "19999");
    await page.evaluate("fixture.hold=true;fixtureEmit();fixtureEmit();fixtureEmit()");
    assert.equal(await page.evaluate("fixture.active"), 1, "event reads cannot overlap");
    await page.evaluate("fixture.devices[1].label='Named iPhone';fixtureRelease()");
    await until(() => page.evaluate("document.querySelector('.settings-device-row:last-child').textContent.includes('Named iPhone')&&fixture.active===0"), "events during an in-flight read are not lost");
    await page.evaluate("fixture.hold=true;fixtureEmit()");
    // A late snapshot must not resurrect a device removed through the real Revoke action.
    await page.evaluate("document.querySelector('.settings-device-row button').click()");
    await until(() => page.evaluate("fixture.revoked.length===1"), "revoke IPC");
    await page.evaluate("fixtureRelease()");
    await until(() => page.evaluate("document.querySelectorAll('.settings-device-row').length===1&&fixture.active===0"), "revoked row stays removed");
    assert.deepEqual(await page.evaluate("fixture.revoked"), ["dev_first-device"]);
    await page.evaluate("fixture.fail=true;fixtureEmit()");
    await until(() => page.evaluate("document.querySelector('.settings-devices-error')?.textContent.includes('Fixture inventory unavailable')"), "observable refresh failure");
    assert.equal(await page.evaluate("document.querySelectorAll('.settings-device-row').length"), 1, "failed refresh retains known devices");
    await page.evaluate("fixture.fail=false;window.dispatchEvent(new Event('focus'))");
    await until(() => page.evaluate("!document.querySelector('.settings-devices-error')"), "refresh error recovery");
    const artifacts = process.env.ASTERDESK_TEST_ARTIFACTS;
    if (artifacts) {
      await mkdir(artifacts, { recursive: true });
      for (const width of [1000, 320]) {
        await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
        await page.evaluate("document.querySelector('.settings-device-row').scrollIntoView({block:'center'})");
        const { data } = await page.send("Page.captureScreenshot", { format: "png" });
        await writeFile(join(artifacts, `paired-devices-${width}.png`), Buffer.from(data, "base64"));
      }
    }
    await page.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 650, deviceScaleFactor: 1, mobile: false });
    assert.equal(await page.evaluate("document.documentElement.scrollWidth>innerWidth"), false, "device details fit narrow settings");
    await page.evaluate("fixture.hold=true;fixtureEmit();fixtureUnmount()");
    await until(() => page.evaluate("document.querySelector('#root').childElementCount===0"), "settings unmounted");
    assert.equal(await page.evaluate("fixtureTimers()"), 0, "no inventory polling timer is created");
    assert.equal(await page.evaluate("fixtureListeners()"), 0, "leaving Settings removes the inventory subscription");
    await page.evaluate("fixtureRelease();fixtureEmit()");
    await until(() => page.evaluate("fixture.active===0"), "disposed read completed");
    // Strict Mode replays effects using the same refs. Complete the newer read
    // first, then the disposed read; the pending connection event must survive.
    await page.evaluate("fixture.hold=true;fixtureMountInventory()");
    await until(() => page.evaluate("fixture.pending.length===2"), "Strict Mode initial reads held");
    await page.evaluate("fixture.devices[0].label='Connected during remount';fixtureEmit();fixture.pending.pop()()");
    await until(() => page.evaluate("fixture.active===1"), "newer read completed before disposed read");
    await page.evaluate("fixtureRelease()");
    await until(() => page.evaluate("document.querySelector('.settings-device-row')?.textContent.includes('Connected during remount')&&fixture.active===0"), "last connection event survives effect replay", 3000);
    await page.evaluate("fixtureUnmount()");
    await until(() => page.evaluate("fixtureListeners()===0"), "remounted subscription removed");
    assert.deepEqual(page.errors, []);
  } finally {
    await page?.close(); await browser?.stop();
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
