// ASTERDESK_TEST_EXE must point to a packaged candidate; all profiles are temporary.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostProcess } from "../../../packages/host-runtime/dist/host-process.js";

const exe = process.env.ASTERDESK_TEST_EXE;
if (!exe) throw Error("Set ASTERDESK_TEST_EXE to the packaged candidate");
const root = await mkdtemp(join(tmpdir(), "asterdesk-sidebar-db-"));
const data = join(root, "data"), profile = join(root, "legacy-profile");
const projectA = join(root, "project-a").replaceAll("\\", "/");
const projectB = join(root, "project-b").replaceAll("\\", "/");
await Promise.all([data, projectA, projectB].map(path => mkdir(path, { recursive: true })));
const hostBin = join(dirname(exe), "resources/bin/asterdesk-host-core.exe");
const host = new HostProcess({ binaryPath: hostBin, dataDir: data, onStderr() {} });
let first, second;
try {
  await host.handshake();
  first = (await host.call("session.create", { title: "Migration first" })).session;
  second = (await host.call("session.create", { title: "Migration second" })).session;
} finally { await host.dispose(); }
assert(first?.id && second?.id);
const legacy = {
  sessionMeta: { [first.id]: { pinned: true, manualTitle: true } },
  projectMeta: { [projectA]: { name: "Retained project", collapsed: true, pinned: true } },
  projectSort: "name", sessionView: { sort: "created", archived: false }, openProjectPaths: [projectA],
};
const recents = [{ path: projectA, name: "Retained project", openedAt: 123, pinned: true }];
const normalized = path => path.replaceAll("\\", "/");
async function until(check, label, timeout = 40000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await check()) return; await sleep(100); }
  throw Error(`Timed out: ${label}`);
}
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let sequence = 0;
  const pending = new Map();
  socket.onmessage = event => {
    const value = JSON.parse(event.data);
    if (pending.has(value.id)) { pending.get(value.id)(value); pending.delete(value.id); }
  };
  return {
    close: () => socket.close(),
    async evaluate(expression) {
      const id = ++sequence;
      const result = new Promise(resolve => pending.set(id, resolve));
      socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
      let timer;
      const response = await Promise.race([result, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("CDP evaluation timed out")), 30000); })]).finally(() => clearTimeout(timer));
      if (response.error || response.result.exceptionDetails) throw Error(JSON.stringify(response.error ?? response.result.exceptionDetails));
      return response.result.result.value;
    },
  };
}
let launchNumber = 0;
async function launch(dataDir, userData, run) {
  const port = 24640 + launchNumber++ * 2;
  const env = { ...process.env, ASTERDESK_DATA_DIR: dataDir, ASTERDESK_HOST_BIN: hostBin };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, [`--user-data-dir=${userData}`, `--inspect=127.0.0.1:${port + 1}`, `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"], { cwd: root, env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  let diagnostic = "", page, main;
  child.stderr.on("data", bytes => { diagnostic = (diagnostic + bytes).slice(-5000); });
  try {
    let target;
    await until(async () => {
      try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === "page" && t.url.startsWith("file:") && !t.url.includes("surface=")); return !!target; }
      catch { return false; }
    }, "packaged window");
    page = await connect(target.webSocketDebuggerUrl);
    const mainTarget = (await (await fetch(`http://127.0.0.1:${port + 1}/json/list`)).json())[0];
    main = await connect(mainTarget.webSocketDebuggerUrl);
    await until(async () => page.evaluate(`(async()=>{const url=document.querySelector('script[type="module"][src]')?.src;if(!url)return false;const module=await import(url);globalThis.testStore=Object.values(module).find(v=>typeof v?.getState==='function'&&typeof v.getState().toggleSessionPinned==='function');return !!testStore?.getState().ready})()`), "store hydration");
    await run(page.evaluate.bind(page));
  } catch (error) { console.error(diagnostic); throw error; }
  finally {
    page?.close();
    const exited = once(child, "exit");
    try { await main?.evaluate(`setTimeout(()=>process.getBuiltinModule('module').createRequire(process.cwd()+'/test.cjs')('electron').app.quit(),100);true`); }
    finally { main?.close(); }
    await Promise.race([exited, sleep(5000).then(() => { if (child.exitCode === null) child.kill(); })]);
  }
}
const db = `window.piDesktop.invoke('asterdesk/sidebarPreferences/load',null).then(r=>{if(!r.ok)throw Error(JSON.stringify(r.error));return r.data})`;
await launch(join(root, "seed-data"), profile, async evaluate => {
  await evaluate(`localStorage.setItem('pi.desktop.sidebarPreferences',${JSON.stringify(JSON.stringify(legacy))});localStorage.setItem('pi.desktop.recentProjects',${JSON.stringify(JSON.stringify(recents))});true`);
});
await launch(data, profile, async evaluate => {
  const hydrated = await evaluate(`(()=>{const s=testStore.getState();return {pins:s.sessionMeta,paths:s.openProjectPaths,projects:s.projectMeta,sessions:s.sessions.map(s=>s.id)}})()`);
  assert.equal(hydrated.pins[first.id].pinned, true);
  assert.equal(hydrated.projects[projectA].collapsed, true);
  assert.deepEqual(hydrated.paths, [projectA]);
  assert(hydrated.sessions.includes(first.id));
  assert.deepEqual((await evaluate(db)).preferences.recentProjects, recents);
  await evaluate(`(async()=>{const s=testStore.getState();s.toggleSessionPinned(${JSON.stringify(first.id)});s.toggleSessionPinned(${JSON.stringify(second.id)});await s.closeProjectPath(${JSON.stringify(projectA)});await s.openProjectPath(${JSON.stringify(projectB)});s.renameProject(${JSON.stringify(projectB)},'Database project');s.toggleProjectPinned(${JSON.stringify(projectB)},true);return true})()`);
  await until(async () => {
    const saved = (await evaluate(db)).preferences;
    return !saved.sessionMeta[first.id].pinned && saved.sessionMeta[second.id]?.pinned
      && saved.openProjectPaths.length === 1 && normalized(saved.openProjectPaths[0]) === projectB
      && saved.recentProjects.some(p => normalized(p.path) === projectB && p.name === "Database project" && p.pinned);
  }, "normal actions acknowledged by database");
});
await launch(data, join(root, "fresh-profile"), async evaluate => {
  const restored = await evaluate(`(()=>{const s=testStore.getState();return {pins:s.sessionMeta,paths:s.openProjectPaths,projects:s.projectMeta,sessions:s.sessions.map(s=>s.id)}})()`);
  assert.equal(restored.pins[first.id].pinned, false);
  assert.equal(restored.pins[second.id].pinned, true);
  assert.deepEqual(restored.paths.map(normalized), [projectB]);
  assert.equal(restored.projects[projectB].name, "Database project");
  assert.equal(restored.projects[projectB].pinned, true);
  assert(restored.sessions.includes(first.id) && restored.sessions.includes(second.id));
  const stale = await evaluate(`window.piDesktop.invoke('asterdesk/sidebarPreferences/load',${JSON.stringify({ ...legacy, recentProjects: recents })}).then(r=>{if(!r.ok)throw Error(JSON.stringify(r.error));return r.data})`);
  assert.equal(stale.preferences.sessionMeta[first.id].pinned, false);
  assert.deepEqual(stale.preferences.openProjectPaths.map(normalized), [projectB]);
  const recentCache = await evaluate(`JSON.parse(localStorage.getItem('pi.desktop.recentProjects'))`);
  assert.equal(recentCache.find(p => normalized(p.path) === projectB).name, "Database project");
});
console.log("PASS packaged sidebar migration, normal edits, fresh-profile restore, stale-cache rejection and session preservation", { root, executable: resolve(exe) });
