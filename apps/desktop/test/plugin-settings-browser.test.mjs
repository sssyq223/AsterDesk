import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));

test("plugin settings and project/session permission reviews use the actual dialogs", {
  skip: !existsSync(browser), timeout: 60000,
}, async () => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "plugin-settings-ui-"));
  try {
    const entry = join(dir, "entry.jsx"), api = join(dir, "api.js"), store = join(dir, "store.js");
    writeFileSync(api, "export const api = new Proxy({}, {get:(_,key)=>(...args)=>globalThis.fixtureApi(key,...args)});");
    writeFileSync(store, "export const useAppStore = select => select({settings:{}});");
    writeFileSync(entry, `
import React, {useState} from ${modulePath(require.resolve("react"))};
import {createRoot} from ${modulePath(require.resolve("react-dom/client"))};
import {flushSync} from ${modulePath(require.resolve("react-dom"))};
import {PluginDialogs} from ${modulePath(join(root, "src/features/plugins/PluginDialogs.tsx"))};
import {InstalledPluginsPanel} from ${modulePath(join(root, "src/features/plugins/InstalledPluginsPanel.tsx"))};
import {PluginSettingsSheet} from ${modulePath(join(root, "src/components/plugins/PluginSettingsSheet.tsx"))};
` + String.raw`
const checks=[], calls=[], errors=[];
const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)};
const wait=()=>new Promise(resolve=>setTimeout(resolve,40));
const setting={key:'persona',title:'Persona',type:'string',default:'Default',value:'Saved'};
const plugins=['custom','ordinary','disabled','failure','none','only'].map(id=>({id,name:id,version:'1',
  enabled:id!=='disabled',permissions:[],settings:id==='only'?[]:[setting],
  ui:id==='ordinary'?{}:{settingsView:'settings'},scope:{mode:'global'},status:'loaded'}));
globalThis.fixtureApi=async(method,id,payload)=>{
  calls.push({method,id,payload});
  if(method==='openPluginSettings'){
    if(id==='failure')throw Error('Fixture launch failed');
    return {opened:id!=='none'};
  }
  if(method==='setPluginSettings')return {ok:true};
  throw Error('Unexpected host call '+method);
};
const t=key=>key;
function Fixture(){
  const [rowMenu,setRowMenu]=useState(null),[settingsPlugin,setSettingsPlugin]=useState(null);
  return <><InstalledPluginsPanel {...{t,plugins,rowMenu,setRowMenu,setSettingsPlugin,
    installedGroups:[{rows:plugins}],installedQuery:'',setInstalledQuery:()=>{},projects:[],
    servicesByPlugin:new Map(),run:async action=>{try{await action()}catch(e){errors.push(e.message)}},
    refreshPlugins:async()=>{},openDetail:()=>{},selectedId:null}}/>
    {settingsPlugin&&<PluginSettingsSheet plugin={settingsPlugin} platform='win32'
      onClose={()=>setSettingsPlugin(null)} onSaved={async()=>{}}/>}</>;
}
createRoot(document.getElementById('root')).render(<Fixture/>);
const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent===text);
const sheet=()=>document.querySelector('.plugins-settings-modal');
async function open(id){
  const card=[...document.querySelectorAll('[role=listitem]')].find(el=>el.querySelector('.plugins-row-id')?.textContent===id);
  const trigger=card.querySelector('[aria-label="plugins.rowActions"]');
  trigger.scrollIntoView();trigger.click();await wait();
  const action=button('plugins.openSettings');
  if(!action)throw Error('Settings action missing: '+document.body.innerText.slice(0,4000));
  action.click();await wait();
}
(async()=>{
  await wait();await open('custom');
  check(!sheet()&&calls.at(-1).id==='custom','custom settings action opens the declared host page');
  await open('only');check(!sheet()&&calls.at(-1).id==='only','custom-only plugin still exposes Settings');
  await open('ordinary');check(!!sheet(),'ordinary plugin opens existing generated fields');
  const input=sheet().querySelector('input');
  const setValue=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
  setValue.call(input,'Changed');input.dispatchEvent(new Event('input',{bubbles:true}));await wait();
  button('plugins.settingsSave').click();await wait();
  check(calls.at(-1).method==='setPluginSettings'&&calls.at(-1).payload.persona==='Changed'&&!sheet(),
    'ordinary generated settings still edit and save');
  await open('ordinary');button('plugins.settingsReset').click();await wait();
  check(sheet().querySelector('input').value==='Default','generated field reset remains available');
  button('plugins.cancel').click();await wait();
  const before=calls.length;await open('disabled');
  check(!!sheet()&&calls.length===before,'disabled plugin opens generated form without launching code');
  button('plugins.cancel').click();await wait();
  await open('failure');check(!!sheet()&&errors.includes('Fixture launch failed'),'failed custom launch reports error and opens fallback form');
  button('plugins.cancel').click();await wait();
  await open('none');check(!!sheet(),'unavailable custom page falls back to generated form');
  button('plugins.cancel').click();
  const reviews=createRoot(document.body.appendChild(document.createElement('div')));
  const explicit=['session.read.history','session.update.all','session.delete.all','projects.read','session.autoTitle',
    'agent.expert','net.anyHost','session.artifacts.read','session.artifacts.preview'];
  const permissions=['project.create','session.read.all','session.read.own',...explicit];
  const accepted=[];
  const review=(kind,id)=>{
    const request={kind,id,name:id,permissions,addedPermissions:explicit,newPermissions:explicit};
    const props=kind==='reload'?{pendingReview:request,confirmReview:()=>accepted.push(id)}:
      {pendingInstall:request,confirmInstall:()=>accepted.push(id)};
    flushSync(()=>reviews.render(<PluginDialogs t={t} {...props}/>));
    return [...document.querySelectorAll('.plugins-risk-group.risk-high input[type=checkbox]')];
  };
  for(const kind of ['reload','install']){
    const boxes=review(kind,kind);
    check(boxes.length===explicit.length&&boxes.every((box,i)=>!box.checked&&box.ariaLabel==='plugins.permissions.'+explicit[i]),
      kind+' prompts independently for artifact paths, snapshots, auto-titles, the project list and each history grant');
    const accept=button(kind==='reload'?'plugins.devReviewAccept':'plugins.acceptInstall');
    const before=accepted.length;
    for(const box of boxes){accept.click();box.click()}
    check(accepted.length===before,kind+' cannot grant unchecked permissions');
    accept.click();
    check(accepted.length===before+1&&accepted.at(-1)===kind,kind+' accepts the reviewed permissions');
    check(review(kind,'other').every(box=>!box.checked),kind+' does not carry approval to another plugin');
  }
  document.getElementById('results').textContent=JSON.stringify({checks});
})().catch(error=>{document.getElementById('results').textContent=JSON.stringify({checks,error:error.stack})});
`);
    const bundle = await build({ configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      plugins: [{ name: "isolated-settings-host", enforce: "pre", resolveId(source) {
        if (source.endsWith("/lib/api")) return api;
        if (source.endsWith("/stores/app-store")) return store;
      }}],
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "SettingsFixture", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><div id="root"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=7000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 45000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser settings results missing: " + dom.slice(-1500));
    const report = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
    assert.equal(report.error, undefined, JSON.stringify(report));
    assert.equal(report.checks.length, 16);
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
