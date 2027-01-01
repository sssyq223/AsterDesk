import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const mainDir = fileURLToPath(new URL("../electron/main/", import.meta.url));
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

// Run the public startup entry with the real shared main-state facade. Only
// Electron and the resource/service boundaries are replaced; no app is launched.
function fixture({ pause, bootError, stopError, hasSingleInstanceLock = true } = {}) {
  const ready = deferred(), entered = deferred(), release = deferred();
  const events = [], timers = [], cache = new Map();
  let completion;
  function step(name, value) {
    events.push(name);
    if (pause === name) {
      entered.resolve();
      return release.promise.then(() => value);
    }
    return Promise.resolve(value);
  }
  const mark = (name) => () => { events.push(name); };
  const lan = { stop: async () => { events.push("lan.stop"); if (stopError) throw stopError; } };
  const relay = { stop: async () => { events.push("relay.stop"); if (stopError) throw stopError; } };
  const electron = {
    app: {
      whenReady: () => ({ then(callback) { completion = ready.promise.then(callback); return completion; } }),
      setAboutPanelOptions: mark("about"), getLocale: () => "en",
    },
    nativeTheme: { shouldUseDarkColors: false },
    safeStorage: {},
  };
  const modules = {
    electron,
    "@asterdesk/shared": {
      APP_NAME: "test", APP_VERSION: "test",
      ErrorCodes: { HOST_UNAVAILABLE: "HOST_UNAVAILABLE" },
      IPC: { invoke: {}, event: { hostStatus: "hostStatus" } },
    },
    "../notification-branding": {
      ensureWindowsNotificationShortcut: () => "skipped",
      ensureWindowsNotificationAssets: () => step("assets", "skipped"),
    },
    "../application-menu": { installApplicationMenu: mark("menu") },
    "../plugin-asset-protocol": {
      registerPluginAssetScheme: mark("scheme"), installPluginAssetProtocol: mark("protocol"),
    },
    "../wallpaper-engine": {
      registerWallpaperEngineScheme() {}, installWallpaperEngineProtocol() {},
    },
    "../network-proxy": { applyNetworkProxyFromAppSettings: () => step("proxy") },
    "../window-preferences": { readCloseBehavior: () => null },
    "../agent-host-bridge": {
      createAgentHostBridge: () => ({ agentHost: { start: () => step("queue") } }),
    },
    "../remote/backend-router": { createBackendRouter: () => ({}) },
    "./remote-hosts": {
      createRemoteHostsBoot: () => ({ open: async () => 0 }), setActiveRemoteHostsBoot() {},
    },
    "../mcp-control": {
      createMcpControlController: () => ({}),
      McpControlServer: class { start() { return step("mcp"); } },
    },
    "../session-list-probe": {},
    "../lan-remote-server": { startLanRemoteServer: () => step("lan", lan) },
    "../relay-remote-service": { startRelayRemoteService: () => step("relay", relay) },
  };
  function load(path) {
    if (cache.has(path)) return cache.get(path);
    const exports = {};
    cache.set(path, exports);
    const code = ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const require = (id) => {
      if (Object.hasOwn(modules, id)) return modules[id];
      if (["../main-state", "./work-panel-window", "../session-open-activation"].includes(id)) {
        return load(resolve(dirname(path), `${id}.ts`));
      }
      throw new Error(`Unexpected startup dependency: ${id}`);
    };
    new Function("require", "exports", "process", "setTimeout", code)(
      require, exports,
      { env: { ASTERDESK_LAN_REMOTE: "1", ASTERDESK_MCP_CONTROL: "1" } },
      (callback) => { timers.push(callback); return timers.length; },
    );
    return exports;
  }
  const { state: mainState, startupState, shutdownState } = load(resolve(mainDir, "main-state.ts"));
  const { registerApplicationStartup } = load(resolve(mainDir, "bootstrap/startup.ts"));
  const settings = { language: "en" };
  const host = { call: () => step("settings", settings) };
  registerApplicationStartup({
    hasSingleInstanceLock, isolatedProfile: true, state: startupState, dataDir: "fixture",
    logger: { app: (_scope, _level, message) => { events.push(message); } },
    updater: { startAutoCheck: mark("updater") },
    modelsDevCatalog: { ensureLoaded: async () => {} },
    plugins: { setServices() {} }, activeTurns: new Map(), wallpaperEngine: {},
    isSessionBusy: () => false, getHost: () => bootError ? null : host,
    getMainWindow: () => null,
    sendToRenderer: (channel, payload) => { events.push({ channel, payload }); },
    applyDevelopmentBranding: mark("branding"), createTray: mark("tray"),
    dispatchApplicationMenuCommand() {}, dispatchNativeMenuAction() {},
    prewarmPluginLauncher: mark("launcher"), registerIpc: () => async () => {},
    bootBackends: async () => { await step("boot"); if (bootError) throw bootError; },
    planUiProbe: { install: mark("probe") },
    applyApplicationMenuSettings: mark("settings.apply"), applyDeveloperMode: mark("developer"),
    applyPluginLauncherShortcut: mark("shortcut"), applyToggleWindowShortcut: mark("toggle"),
    ensureWindow: () => step("window", true), revealMainWindow: () => step("reveal"), refreshTaskbarBadge: mark("badge"),
    bootHostStatus: (error) => ({ ok: !error, message: error ? String(error) : null }),
    flushPendingApplicationMenuCommands: mark("flush"),
  });
  return {
    events, timers, entered, release, startupState,
    start() { ready.resolve(); return completion; },
    quit() {
      shutdownState.quitting = true;
      assert.equal(mainState.quitting, true, "startup observes the shutdown-owned flag");
    },
  };
}

for (const rejects of [false, true]) {
  test(`quit during backend boot ${rejects ? "rejection" : "resolution"} stops later startup`, async () => {
    const f = fixture({ pause: "boot" });
    const done = f.start();
    await f.entered.promise;
    f.quit();
    const count = f.events.length;
    if (rejects) f.release.reject(new Error("boot cancelled"));
    else f.release.resolve();
    await done;
    assert.deepEqual(f.events.slice(count), []);
    assert.equal(f.timers.length, 0);
    assert.equal(f.startupState.applicationBooted, false);
  });
}

for (const pause of ["assets", "settings", "proxy", "window", "mcp"]) {
  for (const rejects of pause === "settings" || pause === "proxy" || pause === "mcp" ? [false, true] : [false]) {
    test(`quit during ${pause} ${rejects ? "rejection" : "resolution"} stops subsequent initialization`, async () => {
      const f = fixture({ pause });
      const done = f.start();
      await f.entered.promise;
      f.quit();
      const count = f.events.length;
      if (rejects) f.release.reject(new Error(`${pause} cancelled`));
      else f.release.resolve();
      await done;
      assert.deepEqual(f.events.slice(count), []);
      assert.equal(f.timers.length, 0);
      assert.equal(f.startupState.applicationBooted, false);
    });
  }
}

for (const pause of ["lan", "relay"]) {
  for (const rejects of [false, true]) {
    test(`quit during ${pause} ${rejects ? "rejection" : "resolution"} cannot publish a late service`, async () => {
      const f = fixture({ pause });
      const done = f.start();
      await f.entered.promise;
      f.quit();
      const count = f.events.length;
      if (rejects) f.release.reject(new Error(`${pause} cancelled`));
      else f.release.resolve();
      await done;
      assert.deepEqual(f.events.slice(count), rejects ? [] : [`${pause}.stop`]);
      assert.equal(f.startupState[pause === "lan" ? "lanRemote" : "relayRemote"], null);
      assert.equal(f.timers.length, 0);
    });
  }
}

for (const pause of ["lan", "relay"]) {
  test(`late ${pause} cleanup failure remains observable without resuming startup`, async () => {
    const f = fixture({ pause, stopError: new Error("stop failed") });
    const done = f.start();
    await f.entered.promise;
    f.quit();
    const count = f.events.length;
    f.release.resolve();
    await done;
    assert.deepEqual(f.events.slice(count), [
      `${pause}.stop`,
      pause === "lan" ? "LAN remote control server failed to stop" : "public relay service failed to stop",
    ]);
    assert.equal(f.timers.length, 0);
    assert.equal(f.startupState[pause === "lan" ? "lanRemote" : "relayRemote"], null);
  });
}

test("quit before Electron readiness does not initialize startup resources", async () => {
  const f = fixture();
  f.quit();
  const count = f.events.length;
  await f.start();
  assert.deepEqual(f.events.slice(count), []);
});

test("quit before the delayed boot outcome suppresses status and queued menu work", async () => {
  const f = fixture();
  await f.start();
  assert.equal(f.timers.length, 1);
  f.quit();
  const count = f.events.length;
  f.timers[0]();
  assert.deepEqual(f.events.slice(count), []);
  assert.equal(f.startupState.applicationBooted, false);
});

for (const bootError of [null, new Error("backend unavailable")]) {
  test(bootError ? "ordinary backend failure keeps the failure UI and outcome" : "healthy startup preserves services, window and ready outcome", async () => {
    const f = fixture({ bootError });
    await f.start();
    for (const event of ["window", "badge", "mcp", "updater"]) {
      assert.ok(f.events.includes(event), event);
    }
    for (const event of ["probe", "queue", "lan", "relay", "settings.apply", "proxy"]) {
      assert.equal(f.events.includes(event), !bootError, event);
    }
    assert.equal(f.events.includes("backend boot failed"), !!bootError);
    if (bootError) assert.ok(f.events.includes("shortcut"));
    assert.equal(f.timers.length, 1);
    f.timers[0]();
    assert.equal(f.startupState.applicationBooted, true);
    assert.deepEqual(f.events.at(-2), {
      channel: "hostStatus", payload: { ok: !bootError, message: bootError ? String(bootError) : null },
    });
    assert.equal(f.events.at(-1), "flush");
  });
}

test("a duplicate launch retains the single-instance startup fence", async () => {
  const f = fixture({ hasSingleInstanceLock: false });
  const count = f.events.length;
  await f.start();
  assert.deepEqual(f.events.slice(count), []);
});
