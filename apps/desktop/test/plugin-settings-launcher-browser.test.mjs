import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));

// Real WorkPanel, plugin card, store navigation and PluginViewTab effects.
// Only the external preload/IPC boundary is replaced; no user profile or Host.
test("New hides declared settings but keeps ordinary tools, existing tabs and plugin Settings", {
  skip: !existsSync(browser), timeout: 60000,
}, async () => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "plugin-settings-launcher-"));
  try {
    const entry = join(dir, "entry.jsx"), api = join(dir, "api.js");
    writeFileSync(api, `export const api = new Proxy({}, { get: (_, key) =>
      key.startsWith('on') ? () => () => {} : (...args) => globalThis.fixtureApi(key, ...args) });
      export const invoke = async () => ({ok:true});`);
    writeFileSync(entry, `
import React, {useState} from ${modulePath(require.resolve("react"))};
import {createRoot} from ${modulePath(require.resolve("react-dom/client"))};
import {flushSync} from ${modulePath(require.resolve("react-dom"))};
import {WorkPanel} from ${modulePath(join(root, "src/components/workpanel/WorkPanel.tsx"))};
import {InstalledPluginsPanel} from ${modulePath(join(root, "src/features/plugins/InstalledPluginsPanel.tsx"))};
import {useAppStore} from ${modulePath(join(root, "src/stores/app-store.ts"))};
import {pluginWorkPanelTab} from ${modulePath(join(root, "src/lib/work-panel-tabs.ts"))};
` + String.raw`
const checks=[], calls=[];
const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)};
const waitFor=async(predicate,label)=>{
  const start=performance.now();
  while(!predicate()){
    if(performance.now()-start>4000)throw Error('Timeout: '+label);
    await new Promise(requestAnimationFrame);
  }
};
const plugin={id:'companion',name:'Companion',version:'1',enabled:true,permissions:['ui.view'],
  settings:[],ui:{settingsView:'preferences'},scope:{mode:'global'},status:'loaded'};
const view=(pluginId,viewId,extra={})=>({pluginId,viewId,ref:pluginId+'/'+viewId,title:pluginId+' '+viewId,
  pluginName:pluginId,order:0,placement:'workPanel',scope:'global',...extra});
const catalog=[view('companion','preferences',{isSettingsView:true}),view('bots','settings',{isSettingsView:true}),view('companion','settings',{isSettingsView:false}),
  view('ordinary','preferences'),view('legacy','settings'),view('pi.browser','browser'),
  view('pi.files','files'),view('phone','phone'),view('sidebar','page',{placement:'sidebar'})];
window.piDesktop={platform:'win32',workPanelGuestBackend:'native'};
globalThis.fixtureApi=async(method,...args)=>{
  calls.push({method,args});
  if(method==='browserGetState')return null;
  if(method==='listPluginViews')return catalog;
  if(method==='openPluginSettings')return {opened:true};
  return {ok:true};
};
useAppStore.setState({activeSessionId:'session',sessions:[{id:'session'}],page:'chat',workPanelOpen:true,
  workPanelTabs:[],activeWorkPanelTabId:null,workPanelContexts:{},pluginViews:catalog});
function Fixture(){
  const [rowMenu,setRowMenu]=useState(null);
  return <><WorkPanel containerWidth={1280} sidebarCollapsed/>
    <InstalledPluginsPanel t={key=>key} plugins={[plugin]} {...{rowMenu,setRowMenu}}
      setSettingsPlugin={()=>{throw Error('Custom Settings fell back to the generated form')}}
      installedGroups={[{rows:[plugin]}]} installedQuery='' setInstalledQuery={()=>{}} projects={[]}
      servicesByPlugin={new Map()} run={action=>action()} refreshPlugins={async()=>{}}
      openDetail={()=>{}} selectedId={null}/></>;
}
const row=ref=>[...document.querySelectorAll('[data-work-panel-launcher-item]')]
  .find(el=>el.dataset.workPanelLauncherItem===ref);
const ids=()=>[...document.querySelectorAll('[data-work-panel-launcher-item]')].map(el=>el.dataset.workPanelLauncherItem);
const expected=['review','companion/settings','ordinary/preferences','legacy/settings','pi.browser/browser','pi.files/files','phone/phone'];
const activeRef=()=>useAppStore.getState().workPanelTabs.find(tab=>tab.id===useAppStore.getState().activeWorkPanelTabId)?.resource;
createRoot(document.getElementById('root')).render(<Fixture/>);
(async()=>{
  await waitFor(()=>row('review'),'empty launcher');
  check(!row('companion/preferences'),'declared settings are absent from the empty launcher');
  check(JSON.stringify(ids())===JSON.stringify(expected),'same-plugin tools, cross-plugin names, browser, files and phone keep their order');
  check(useAppStore.getState().pluginViews===catalog,'launcher filtering does not mutate the view catalog');
  flushSync(()=>row('legacy/settings').click());
  await waitFor(()=>activeRef()==='legacy/settings' && !document.querySelector('.work-panel-launcher-row'),'ordinary tool renders its tab');
  check(!document.querySelector('.work-panel-launcher-row'),'an ordinary settings-named tool opens a real tab');
  for(const ref of ['pi.browser/browser','pi.files/files']){
    flushSync(()=>document.querySelector('.work-panel-new-tab').click());
    await waitFor(()=>row(ref),'New launcher');
    check(!row('companion/preferences'),'New also excludes the declared settings page: '+ref);
    flushSync(()=>row(ref).click());
    await waitFor(()=>activeRef()===ref,'normal tool opens');
    check(activeRef()===ref,'normal tool remains navigable: '+ref);
  }
  flushSync(()=>useAppStore.getState().openWorkPanelTab(pluginWorkPanelTab('companion','preferences')));
  await waitFor(()=>calls.some(call=>call.method==='pluginViewOpen'&&call.args[0]==='companion'&&call.args[1]==='preferences'),'existing settings view mounts');
  const selected=document.querySelector('[role=tab][aria-selected=true]');
  check(selected?.textContent.includes('companion preferences'),'an existing settings tab retains its metadata label');
  check(useAppStore.getState().workPanelTabs.some(tab=>tab.resource==='companion/preferences'),'an existing settings tab is not removed');
  flushSync(()=>document.querySelector('[aria-label="plugins.rowActions"]').click());
  await waitFor(()=>[...document.querySelectorAll('button')].some(button=>button.textContent==='plugins.openSettings'),'plugin card Settings');
  flushSync(()=>[...document.querySelectorAll('button')].find(button=>button.textContent==='plugins.openSettings').click());
  await waitFor(()=>calls.some(call=>call.method==='openPluginSettings'),'Settings reaches host');
  check(calls.find(call=>call.method==='openPluginSettings').args[0]==='companion','plugin Settings still opens the declared host page');
  flushSync(()=>useAppStore.getState().openNewWorkPanelTab());
  await waitFor(()=>row('review'),'new launcher after settings');
  check(JSON.stringify(ids())===JSON.stringify(expected),'opening Settings leaves New filtered without losing ordinary tools');
  document.getElementById('results').textContent=JSON.stringify({checks});
})().catch(error=>{document.getElementById('results').textContent=JSON.stringify({checks,error:error.stack})});
`);
    const bundle = await build({ configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      plugins: [{ name: "isolated-launcher-host", enforce: "pre", resolveId(source) {
        if (source.endsWith("/lib/api")) return api;
      }}],
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "LauncherFixture", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><div id="root"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")};document.currentScript.remove();</script>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=12000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 45000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser launcher results missing: " + dom.slice(-1500));
    const report = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
    assert.equal(report.error, undefined, JSON.stringify(report));
    assert.equal(report.checks.length, 12);
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
