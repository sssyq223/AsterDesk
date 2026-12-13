import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { IPC, ok, err } from "@asterdesk/shared";
import { HostProcess } from "../../../../packages/host-runtime/src/host-process";

const [directory, binaryPath] = process.argv.slice(2);
app.setPath("userData", join(directory, "profile"));
app.setPath("sessionData", join(directory, "profile"));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
const report = { checks: [] };
let host;
let finishing = false;
async function finish(code, error) {
  if (finishing) return;
  finishing = true;
  if (error) report.error = error.stack || String(error);
  await host?.dispose();
  writeFileSync(join(directory, "result.json"), JSON.stringify(report, null, 2));
  app.exit(code);
}
const check = (name, condition) => { assert.ok(condition, name); report.checks.push(name); };
process.on("uncaughtException", error => void finish(1, error));
setTimeout(() => void finish(1, new Error("Fast mode acceptance watchdog")), 45000).unref();
app.whenReady().then(async () => {
  const open = async () => {
    host = new HostProcess({ binaryPath, dataDir: join(directory, "host"), onStderr: text => process.stderr.write(text) });
    await host.handshake();
  };
  await open();
  const { provider } = await host.call("providers.create", {
    name: "Offline Responses", vendorKey: "custom", authKind: "none", apiStyle: "responses", baseUrl: "https://example.test/v1",
    models: [{ id: "fixture-model", contextWindow: 128000, maxTokens: 8192, thinkingLevels: ["off"], defaultThinkingLevel: "off" }],
  });
  await host.call("session.create", { title: "Fast fixture", mode: "agent", providerId: provider.id, modelId: "fixture-model" });
  // Fixture routes replace the application bootstrap only; renderer API, preload,
  // Host transport and SQLite remain real. No model endpoint is contacted.
  for (const [channel, method] of [
    [IPC.invoke.providersList, "providers.list"], [IPC.invoke.providersUpdate, "providers.update"],
    [IPC.invoke.sessionList, "session.list"], [IPC.invoke.sessionCreate, "session.create"],
  ]) ipcMain.handle(channel, async (_event, input) => {
    try { return ok(await host.call(method, input ?? {})); }
    catch (error) { return err("INTERNAL", String(error)); }
  });
  ipcMain.handle(IPC.invoke.sessionConfigure, async (_event, id, config) => {
    try { return ok(await host.call("session.configure", { id, ...config })); }
    catch (error) { return err("INTERNAL", String(error)); }
  });
  const win = new BrowserWindow({ show: false, width: 1000, height: 900,
    webPreferences: { preload: join(directory, "preload.cjs"), sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  win.webContents.on("console-message", event => console.log("renderer:", event.message));
  const js = expression => win.webContents.executeJavaScript(expression);
  const ready = () => js("new Promise(resolve => { if(window.fastFixture) resolve(); else window.addEventListener('fast-fixture-ready', () => resolve(), { once:true }); })");
  const wait = condition => js(`fastFixture.waitFor(() => ${condition})`);
  const click = selector => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const fastInput = "[...document.querySelectorAll('.provider-chosen-capability')].find(label=>label.textContent.trim()==='Fast mode').querySelector('input')";
  await win.loadFile(join(directory, "index.html"));
  await ready();
  await wait("!!document.querySelector('.provider-chosen-advanced-toggle')");
  await click(".provider-chosen-advanced-toggle");
  check("Fast permission defaults off in production model settings", await js(`!${fastInput}.checked`));
  await click("#toggle-fast");
  await wait("document.querySelector('#notice').textContent.includes('not configured')");
  check("unconfigured model cannot enable Fast or show its Composer mark", !await js("!!document.querySelector('.composer-fast-mode')"));
  await js(`${fastInput}.click()`);
  await click("#save");
  await wait("document.querySelector('#saved').textContent === '1'");
  check("settings opt-in persists through renderer/preload/Host/SQLite", (await host.call("providers.list"))["providers"][0].models[0].fastModeAllowed === true);
  await click("#toggle-fast");
  await wait("!!document.querySelector('.composer-fast-mode')");
  check("/fast persists the session switch and shows an accessible Composer mark",
    (await host.call("session.list")).sessions[0].fastMode === true && await js("document.querySelector('.composer-model-thinking-chip').getAttribute('aria-label').includes('Fast')"));
  check("per-token activation warns about the higher price", await js("document.querySelector('#notice').textContent.includes('higher price')"));
  await host.dispose();
  await open();
  const reloaded = new Promise(resolve => win.webContents.once("did-finish-load", resolve));
  win.reload();
  await reloaded;
  await ready();
  await wait("!!document.querySelector('.composer-fast-mode')");
  check("host restart and renderer reload retain permission and session switch", true);
  await click("#toggle-fast");
  await wait("!document.querySelector('.composer-fast-mode')");
  check("/fast turns the session off without changing model permission", (await host.call("session.list")).sessions[0].fastMode === false);
  await click("#draft");
  await wait("document.querySelector('#session').textContent === 'draft'");
  await click("#toggle-fast");
  await wait("!!document.querySelector('.composer-fast-mode')");
  await click("#create");
  await wait("document.querySelector('#session').textContent !== 'draft'");
  const list = (await host.call("session.list")).sessions;
  check("new-task /fast materializes into a durable session", list.length === 2 && list.some(session => session.fastMode));
  await click(".provider-chosen-advanced-toggle");
  await js("(() => { const input=document.querySelector('#wire'); input.value='chat_completions'; input.dispatchEvent(new Event('change',{bubbles:true})); })()");
  await wait(`${fastInput}.disabled`);
  check("unsupported wire disables the Fast capability control", true);
  await click("#save");
  await wait("document.querySelector('#saved').textContent === '1'");
  await wait("!document.querySelector('.composer-fast-mode')");
  check("a stored switch becomes inert on an unsupported wire", true);
  await finish(0);
}).catch(error => void finish(1, error));
