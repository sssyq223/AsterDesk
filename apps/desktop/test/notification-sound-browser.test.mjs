import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));

test("Settings → Notifications exposes the real custom/None interaction and IPC save/preview path", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser", timeout: 90000,
}, async () => {
  const pageSource = readFileSync(join(root, "src/features/settings/SettingsPage.tsx"), "utf8");
  assert.match(pageSource, /tab === "notifications"[\s\S]*?<NotificationSoundSection/);
  const directory = mkdtempSync(join(tmpdir(), "asterdesk-sound-ui-"));
  try {
    const entry = join(directory, "entry.jsx");
    const i18n = join(directory, "i18n.js");
    writeFileSync(i18n, `import { en } from ${modulePath(join(root, "../../packages/i18n/src/locales/en/index.ts"))};
export const useTranslation = () => ({ t: key => key.split('.').reduce((value, part) => value?.[part], en) ?? key });`);
    writeFileSync(entry, `
import React, { act, useState } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { flushSync } from ${modulePath(require.resolve("react-dom"))};
import { NotificationSoundSection } from ${modulePath(join(root, "src/components/settings/NotificationSoundSection.tsx"))};
import { api } from ${modulePath(join(root, "src/lib/api.ts"))};
import { SETTINGS_NAV, searchSettings } from ${modulePath(join(root, "src/lib/settings-search.ts"))};
import { IPC } from ${modulePath(join(root, "../../packages/shared/src/protocol.ts"))};
` + String.raw`
const checks = [];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const check = (condition, message) => { if (!condition) throw new Error(message); checks.push(message); document.getElementById('results').textContent=JSON.stringify({checks}); };
const sound = { mode:'custom', assetId:'a'.repeat(64)+'.mp3', name:'my sound.mp3' };
let saved = { defaultMode:'agent', theme:'dark', enterToSend:true, onboardingDismissed:true };
let chosen = sound, failure = false, previewEnd, pickerEnd;
const writes = [], previews = [], stops = [];
window.piDesktop = { platform:'win32', async invoke(channel, ...args) {
  if (failure) return {ok:false,error:{message:'test host failure',code:'INTERNAL'}};
  if (channel === IPC.invoke.notificationSoundChoose) return {ok:true,data:await chosen};
  if (channel === IPC.invoke.settingsSet) { writes.push(args[0]); saved=args[0]; return {ok:true,data:{ok:true}}; }
  if (channel === IPC.invoke.notificationSoundPreview) { previews.push(args[0]); await new Promise(resolve => { previewEnd=resolve; }); return {ok:true,data:{ok:true}}; }
  if (channel === IPC.invoke.notificationSoundStop) { stops.push(true); previewEnd?.(); return {ok:true,data:{ok:true}}; }
  throw new Error('unexpected IPC '+channel);
}};
let render;
function Fixture() {
  const [settings, setSettings] = useState(saved);
  render = setSettings;
  return <NotificationSoundSection settings={settings} saveSettings={async patch => {
    const next={...saved,...patch}; await api.setSettings(next); setSettings(saved);
  }} />;
}
const app = createRoot(document.getElementById('root'));
const tick = async () => { await act(async () => {}); };
const trigger = () => document.querySelector('.settings-menu-select-trigger');
const select = async label => {
  flushSync(() => trigger().click());
  const option=[...document.querySelectorAll('[role=option]')].find(node => node.textContent.includes(label));
  if (!option) throw new Error('missing option '+label);
  flushSync(() => option.click()); await tick();
};
(async () => {
  const destination=SETTINGS_NAV.find(entry => entry.id==='notifications');
  check(destination?.group==='preferences','Notifications is an ordinary settings destination');
  check(searchSettings('notification',key=>key).some(hit=>hit.tab==='notifications'),'settings search finds Notifications');
  flushSync(() => app.render(<Fixture />)); await tick();
  check(trigger().textContent.includes('Follow system'),'older settings default to Follow system');
  chosen=null; await select('Custom audio');
  check(writes.length===0 && trigger().textContent.includes('Follow system'),'canceling the picker preserves the saved mode');
  chosen=sound; await select('Custom audio');
  check(saved.notificationSound.assetId===sound.assetId && saved.theme==='dark','choosing audio saves only the intended preference and retains unrelated settings');
  check(document.getElementById('root').textContent.includes('my sound.mp3'),'the selected file name is visible');
  const preview=[...document.querySelectorAll('button')].find(node=>node.textContent==='Preview');
  flushSync(() => preview.click()); await tick();
  check(previews.length===1 && previews[0].assetId===sound.assetId && trigger().disabled,'preview uses the selected managed asset and prevents overlapping input');
  previewEnd(); await tick();
  check(!trigger().disabled,'the preview releases busy state');
  await select('None');
  check(saved.notificationSound.mode==='off' && !document.getElementById('root').textContent.includes('my sound.mp3'),'None persists mute and removes obsolete custom controls');
  await select('Follow system');
  check(saved.notificationSound.mode==='system','Follow system restores native sound policy');
  failure=true; await select('Custom audio');
  check(document.querySelector('[role=alert]') && saved.notificationSound.mode==='system','file selection errors remain visible without changing the saved mode');
  failure=false;
  chosen=new Promise(resolve => {pickerEnd=resolve;});
  await select('Custom audio');
  const before=writes.length;
  flushSync(() => app.render(<div />)); pickerEnd(sound); await tick();
  check(writes.length===before,'a picker resolving after leaving Notifications cannot change settings');
  flushSync(() => app.render(<Fixture />)); render({...saved,notificationSound:sound}); await tick();
  const finalPreview=[...document.querySelectorAll('button')].find(node=>node.textContent==='Preview');
  flushSync(() => finalPreview.click()); await tick();
  flushSync(() => app.unmount()); await tick();
  check(stops.length===1,'leaving Notifications stops an active preview');
  document.getElementById('results').textContent=JSON.stringify({checks});
})().catch(error => { document.getElementById('results').textContent=JSON.stringify({error:String(error),checks}); });
`);
    const bundle = await build({
      configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      plugins: [{ name: "isolated-sound-translations", enforce: "pre", resolveId(source) { if (source === "react-i18next") return i18n; } }],
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "NotificationSoundFixture", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const page = join(directory, "index.html");
    writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="results"></pre><script>window.onerror = message => document.getElementById('results').textContent=JSON.stringify({error:String(message)});</script><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(directory, "profile")}`, "--virtual-time-budget=6000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 12 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser regression results missing: " + dom.slice(0, dom.indexOf("<script>")));
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.checks.length, 13, JSON.stringify(result));
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
