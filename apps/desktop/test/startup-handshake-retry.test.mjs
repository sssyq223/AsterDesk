import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const nativeRequire = createRequire(import.meta.url);
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
// Drain only microtasks: all process, RPC timeout and cleanup boundaries below
// are explicit test-owned events, never wall-clock sleeps or live providers.
const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };

function fixture(t, outcomes = ["timeout", "success"], options = {}) {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "startup-handshake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const children = [], timers = new Map(), events = [], cache = new Map();
  let quitting = false, nextTimer = 0, maxLive = 0;
  const clock = {
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const shared = {
    ErrorCodes: { HOST_UNAVAILABLE: "HOST_UNAVAILABLE", HOST_OVERLOADED: "HOST_OVERLOADED" },
    PROTOCOL_VERSION: 11, APP_NAME: "test", APP_VERSION: "test",
    MAX_HOST_STDIN_LINE_BYTES: 64 * 1024 * 1024,
    IPC: { event: { hostStatus: "hostStatus", pluginChanged: "pluginChanged" } },
    stripProxyEnv: (env) => env, rpcTimeoutMs: () => 10_000,
    readNdjsonLines(stream, callback) { stream.on("data", callback); return { close() { stream.off("data", callback); } }; },
  };
  function spawn() {
    const child = new EventEmitter();
    const index = children.length, outcome = outcomes[index] ?? "success";
    Object.assign(child, { exitCode: null, killed: false, pid: index + 100 });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
    child.exit = (code = 0) => { child.exitCode = code; child.emit("exit", code, null); events.push(`exit:${index}`); };
    child.kill = () => { child.killed = true; events.push(`kill:${index}`); if (!options.refuseExit) child.exit(); };
    child.stdin = {
      destroyed: false, writableEnded: false,
      end() { this.writableEnded = true; events.push(`dispose:${index}`); if (!options.holdExit) child.exit(); },
      write(raw, callback) {
        const request = JSON.parse(raw);
        events.push(`${request.method}:${index}`);
        callback(null);
        if (request.method === "app.handshake") {
          if (outcome === "timeout") return;
          if (outcome === "crash") { child.exit(1); return; }
          if (outcome === "schema" || outcome === "schema-timeout") {
            child.stderr.emit("data", "database schema version 99 is newer than supported 16");
            if (outcome === "schema") child.exit(1);
            return;
          }
          if (outcome === "protocol" || outcome === "fake-timeout" || outcome === "database") {
            child.stdout.emit("data", JSON.stringify({ id: request.id, error: {
              code: -32602, message: outcome === "fake-timeout" ? "host RPC timeout: app.handshake" : outcome === "database" ? "database is locked" : "protocol mismatch",
            } })); return;
          }
        }
        const result = request.method === "workspace.get" ? { workspace: null }
          : request.method === "plugins.list" ? { plugins: options.pluginRows ?? [{ id: "fixture", enabled: true, path: "fixture" }] } : {};
        const reply = () => child.stdout.emit("data", JSON.stringify({ id: request.id, result }));
        if (options.holdMethod === request.method) options.releaseReply = reply;
        else reply();
      },
    };
    children.push(child);
    maxLive = Math.max(maxLive, children.filter((c) => c.exitCode === null).length);
    events.push(`spawn:${index}`);
    return child;
  }
  function load(path) {
    path = resolve(root, path);
    if (cache.has(path)) return cache.get(path);
    const exports = {}; cache.set(path, exports);
    const code = ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const require = (id) => {
      if (id === "@asterdesk/shared") return shared;
      if (id === "@asterdesk/host-runtime") return {
        ...load("packages/host-runtime/src/host-process.ts"),
        ...load("packages/host-runtime/src/runtime-supervisor.ts"),
      };
      if (id === "node:child_process") return { ...nativeRequire(id), spawn };
      if (id.startsWith("node:")) return nativeRequire(id);
      if (id === "./logger") return { redactValue: (value) => value };
      const relative = resolve(dirname(path), id.replace(/\.js$/, ".ts"));
      return load(existsSync(relative) ? relative : `${relative}.ts`);
    };
    new Function("require", "exports", "process", "__dirname", "setTimeout", "clearTimeout", code)(
      require, exports, { ...process, env: { ...process.env, ASTERDESK_HOST_BIN: process.execPath } }, dirname(path), clock.setTimeout, clock.clearTimeout,
    );
    return exports;
  }
  const runtimeState = { host: null, sidecar: null };
  const logger = { app: (...args) => events.push(args[2]), child() {}, flushChild() {} };
  const lifecycleModule = load("apps/desktop/electron/main/runtime/lifecycle.ts");
  const hostModule = load("apps/desktop/electron/main/runtime/host.ts");
  let lifecycle;
  const hostRuntime = hostModule.createHostRuntime({
    runtimeState, dataDir: dir, logger, isQuitting: () => quitting,
    persistenceOutbox: { flush: async () => {
      events.push("outbox");
      if (options.outboxError) throw options.outboxError;
      await options.outbox?.promise;
    }, size: () => 0 },
    claimedExecutionSessions: new Map(),
    sendToRenderer: (channel, payload) => events.push({ channel, payload }),
    importLegacyScheduled: async () => { events.push("legacy"); },
    superviseRestart: (kind) => { events.push("supervise"); return lifecycle.superviseRestart(kind); },
  });
  lifecycle = lifecycleModule.createRuntimeLifecycle({
    runtimeState, dataDir: dir, logger, startHost: hostRuntime.startHost,
    startSidecar: async () => { events.push("sidecar"); },
    isQuitting: () => quitting, getDisplayLocale: () => "en",
    sendToRenderer: (channel, payload) => events.push({ channel, payload }),
    applyNetworkProxyFromAppSettings: async () => { events.push("proxy"); },
    plugins: { setServices() {}, loadFromPath: async () => { events.push("plugin"); await options.pluginGate?.promise; }, watchDevPlugin() { events.push("watch"); } },
    setCurrentWorkspacePath() { events.push("workspace"); }, rememberPluginScopes() { events.push("scopes"); },
    refreshUserMcp: async () => { events.push("mcp"); await options.mcpGate?.promise; },
    drainApprovedPlanExecutions: async () => { events.push("drain"); },
  });
  function expire(ms = 10_000) {
    const entry = [...timers].find(([, timer]) => timer.ms === ms);
    assert.ok(entry, `pending timer ${ms}`);
    timers.delete(entry[0]); entry[1].fn();
  }
  return { lifecycle, runtimeState, children, timers, events, expire,
    quit() { quitting = true; }, get maxLive() { return maxLive; },
    timeoutClass: load("packages/host-runtime/src/host-process.ts").HostRpcTimeoutError,
  };
}

test("cold boot retries only the handshake timeout and initializes once after exit", async (t) => {
  const f = fixture(t, undefined, { holdExit: true });
  const boot = f.lifecycle.bootBackends();
  f.expire(); await flush();
  assert.equal(f.children.length, 1);
  assert.ok(f.events.includes("dispose:0"));
  assert.equal(f.events.includes("sidecar"), false);
  f.children[0].exit(); await boot;
  assert.equal(f.children.length, 2); assert.equal(f.maxLive, 1);
  assert.ok(f.events.indexOf("exit:0") < f.events.indexOf("spawn:1"));
  for (const event of ["legacy", "outbox", "proxy", "sidecar", "plugin", "mcp", "drain"]) {
    assert.equal(f.events.filter((e) => e === event).length, 1, event);
  }
  assert.equal(f.events.includes("supervise"), false);
});

test("two timeout attempts fail visibly with the second typed error", async (t) => {
  const f = fixture(t, ["timeout", "timeout"]);
  const boot = f.lifecycle.bootBackends();
  const rejected = assert.rejects(boot, (error) => {
    assert.ok(error instanceof f.timeoutClass);
    assert.equal(error.method, "app.handshake");
    assert.equal(f.lifecycle.bootHostStatus(error).message, "HostRpcTimeoutError: host RPC timeout: app.handshake");
    return true;
  });
  f.expire(); await flush(); f.expire(); await rejected;
  assert.equal(f.children.length, 2); assert.equal(f.maxLive, 1);
  assert.equal(f.events.includes("sidecar"), false);
  assert.equal(f.runtimeState.host, null);
});

for (const outcome of ["crash", "schema", "protocol", "fake-timeout", "database"]) {
  test(`${outcome} never starts a boot retry or crash supervision`, async (t) => {
    const f = fixture(t, [outcome]);
    await assert.rejects(f.lifecycle.bootBackends());
    await flush();
    assert.equal(f.children.length, 1);
    assert.equal(f.events.includes("supervise"), false);
    assert.equal(f.events.includes("sidecar"), false);
  });
}

for (const when of ["handshake", "cleanup"]) {
  test(`quit during ${when} prevents replacement and post-boot resources`, async (t) => {
    const f = fixture(t, undefined, { holdExit: true });
    const boot = f.lifecycle.bootBackends();
    const rejected = assert.rejects(boot);
    if (when === "handshake") f.quit();
    f.expire(); await flush();
    if (when === "cleanup") f.quit();
    assert.equal(f.runtimeState.host !== null, true, "shutdown can still own and await the retiring host");
    const shutdown = f.runtimeState.host.dispose();
    f.children[0].exit(); await shutdown; await rejected;
    assert.equal(f.children.length, 1);
    assert.equal(f.events.includes("sidecar"), false);
  });
}

test("quit while successful startup awaits recovery cannot create sidecar/plugins", async (t) => {
  const outbox = deferred();
  const f = fixture(t, ["success"], { outbox });
  const boot = f.lifecycle.bootBackends(); const rejected = assert.rejects(boot);
  await flush(); f.quit(); outbox.resolve(); await rejected;
  assert.equal(f.events.includes("sidecar"), false);
  assert.equal(f.runtimeState.host, null);
});

test("unconfirmed child termination fails closed instead of spawning an overlapping host", async (t) => {
  const f = fixture(t, undefined, { holdExit: true, refuseExit: true });
  const boot = f.lifecycle.bootBackends(); const rejected = assert.rejects(boot, /did not exit/);
  f.expire(); await flush(); f.expire(3_000); await flush(); f.expire(1_000); await rejected;
  assert.equal(f.children.length, 1); assert.equal(f.maxLive, 1);
  assert.equal(f.events.includes("sidecar"), false);
});

test("a diagnosed schema refusal is not retried even if the process stays alive until timeout", async (t) => {
  const f = fixture(t, ["schema-timeout"]);
  const boot = f.lifecycle.bootBackends();
  const rejected = assert.rejects(boot, (error) => error.code === "DB_SCHEMA_TOO_NEW");
  f.expire(); await rejected;
  assert.equal(f.children.length, 1);
});

test("post-handshake RPC timeout never enters the startup retry", async (t) => {
  const options = {};
  const f = fixture(t, ["success"], options);
  options.outboxError = new f.timeoutClass("settings.get");
  await assert.rejects(f.lifecycle.bootBackends(), (error) => error === options.outboxError);
  assert.equal(f.children.length, 1);
  assert.equal(f.events.includes("sidecar"), false);
});

test("a crash during post-handshake recovery fails boot without starting supervision", async (t) => {
  const outbox = deferred();
  const f = fixture(t, ["success"], { outbox });
  const boot = f.lifecycle.bootBackends(); const rejected = assert.rejects(boot, /exited during startup/);
  await flush(); f.children[0].exit(1); outbox.resolve(); await rejected;
  assert.equal(f.events.includes("supervise"), false);
  assert.equal(f.events.includes("sidecar"), false);
});

test("confirmed force-kill finishes before the retry can spawn", async (t) => {
  const f = fixture(t, undefined, { holdExit: true });
  const boot = f.lifecycle.bootBackends();
  f.expire(); await flush(); f.expire(3_000); await boot;
  assert.ok(f.events.includes("kill:0"));
  assert.equal(f.maxLive, 1); assert.equal(f.children.length, 2);
});

test("quitting before boot does not allocate a Host", async (t) => {
  const f = fixture(t);
  f.quit(); await assert.rejects(f.lifecycle.bootBackends(), { name: "AbortError" });
  assert.equal(f.children.length, 0);
});

test("a running Host crash retains the existing supervisor budget and backoff", async (t) => {
  const f = fixture(t, ["success", "timeout", "timeout", "timeout"]);
  await f.lifecycle.bootBackends();
  f.children[0].exit(1); await flush();
  for (const delay of [500, 1000, 2000]) {
    f.expire(delay); await flush(); f.expire(); await flush();
  }
  assert.equal(f.children.length, 4);
  assert.equal(f.events.filter((event) => event === "supervise").length, 1);
  assert.equal(f.events.includes("host startup handshake timed out; retrying once"), false);
  assert.ok(f.events.some((event) => event?.payload?.fatal === true));
  assert.equal(f.maxLive, 1);
});
test("external startup cancellation never counts as a handshake timeout", async (t) => {
  const f = fixture(t);
  const boot = f.lifecycle.bootBackends();
  const rejected = assert.rejects(boot, (error) => error.errorCode === "HOST_UNAVAILABLE" && !(error instanceof f.timeoutClass));
  await f.runtimeState.host.dispose(); await rejected;
  assert.equal(f.children.length, 1);
  assert.equal(f.events.includes("sidecar"), false);
  assert.equal(f.timers.size, 0);
});

test("a healthy first handshake keeps the normal one-pass boot path", async (t) => {
  const f = fixture(t, ["success"]);
  await f.lifecycle.bootBackends();
  assert.equal(f.children.length, 1);
  assert.equal(f.events.includes("host startup handshake timed out; retrying once"), false);
  assert.ok(f.events.includes("plugin"));
  assert.equal(f.timers.size, 0);
});
test("a failed retry reports the second attempt rather than the first timeout", async (t) => {
  const f = fixture(t, ["timeout", "protocol"]);
  const boot = f.lifecycle.bootBackends();
  const rejected = assert.rejects(boot, { message: "protocol mismatch" });
  f.expire(); await rejected;
  assert.equal(f.children.length, 2);
  assert.equal(f.runtimeState.host, null);
});
test("supervisor retains the unretired Host across every retry after forced cleanup fails", async (t) => {
  const f = fixture(t, ["success", "timeout", "success"], { holdExit: true, refuseExit: true });
  await f.lifecycle.bootBackends();
  f.children[0].exit(1); await flush();
  f.expire(500); await flush();
  const retiring = f.runtimeState.host;
  f.expire(); await flush(); f.expire(3_000); await flush(); f.expire(1_000); await flush();
  assert.equal(f.runtimeState.host, retiring);
  for (const delay of [1000, 2000]) {
    f.expire(delay); await flush();
    assert.equal(f.runtimeState.host, retiring, "failed disposal must retain the same owner");
    assert.equal(f.children.length, 2, "supervisor cannot spawn over a live retiring process");
  }
  assert.equal(f.maxLive, 1);
  assert.ok(f.events.some((event) => event?.payload?.fatal === true));
});

for (const method of ["plugins.setLocale", "settings.get", "workspace.get", "plugins.list"]) {
  test(`quit while awaiting ${method} blocks later boot initialization`, async (t) => {
    const options = { holdMethod: method };
    const f = fixture(t, ["success"], options);
    const boot = f.lifecycle.bootBackends(); const rejected = assert.rejects(boot, { name: "AbortError" });
    await flush(); assert.equal(typeof options.releaseReply, "function");
    f.quit(); await f.runtimeState.host.dispose(); options.releaseReply(); await rejected;
    assert.equal(f.events.includes("plugin"), false);
    assert.equal(f.events.includes("mcp"), false);
    assert.equal(f.events.includes("drain"), false);
    if (method !== "plugins.list") assert.equal(f.events.includes("scopes"), false);
  });
}

for (const stage of ["plugin", "mcp"]) {
  test(`quit during ${stage} restore prevents subsequent registrations`, async (t) => {
    const gate = deferred();
    const f = fixture(t, ["success"], {
      [stage === "plugin" ? "pluginGate" : "mcpGate"]: gate,
      pluginRows: ["one", "two"].map((id) => ({ id, path: id, enabled: true, source: "dev" })),
    });
    const boot = f.lifecycle.bootBackends(); const rejected = assert.rejects(boot, { name: "AbortError" });
    await flush(); f.quit(); await f.runtimeState.host.dispose(); gate.resolve(); await rejected;
    assert.equal(f.events.includes("drain"), false);
    if (stage === "plugin") {
      assert.equal(f.events.filter((event) => event === "plugin").length, 1);
      assert.equal(f.events.includes("watch"), false);
      assert.equal(f.events.includes("mcp"), false);
    }
  });
}