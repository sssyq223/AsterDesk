import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import ts from "typescript";
import { WebSocketServer } from "ws";
import * as sdk from "@asterdesk/plugin-sdk";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

const fixtureRoot = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-egress-"));
process.env.ASTERDESK_DATA_DIR = join(fixtureRoot, "data");
test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { PluginWebSocketRegistry } = await import("../electron/main/plugin-websocket.ts");
const pluginUserGesture = await import("../electron/shared/plugin-user-gesture.ts");

const panelHostSrc = readFileSync(
  join(desktopRoot, "electron/main/plugin-panel-host.ts"),
  "utf8",
);
const runtimeSrc = readFileSync(
  join(desktopRoot, "electron/main/plugin-runtime.ts"),
  "utf8",
);

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function createRuntime(t, services = {}) {
  const audits = [];
  const panels = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    audit: (entry) => audits.push(entry),
    openPanel: async (request) => panels.push(request),
    ...services,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  return { runtime, audits, panels };
}

/** A plugin whose only job is to exist so the host API can be exercised. */
function writePlugin({ id, permissions = ["net.fetch"], net, ui, main, contributes }) {
  const dir = mkdtempSync(join(fixtureRoot, "plugin-"));
  const manifest = {
    schemaVersion: 1,
    id,
    name: id,
    version: "0.0.1",
    main: "main.js",
    permissions,
    ...(net ? { net } : {}),
    ...(ui ? { ui } : {}),
    ...(contributes ? { contributes } : {}),
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
  writeFileSync(join(dir, "main.js"), main ?? "module.exports = {};", "utf8");
  if (ui?.panel) writeFileSync(join(dir, ui.panel), "<html></html>", "utf8");
  return dir;
}

async function listenOnce(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("net.fetch is denied when the plugin declares no domains", async (t) => {
  const { runtime, audits } = createRuntime(t);
  const dir = writePlugin({ id: "egress.none" });
  await runtime.loadFromPath(dir);

  await assert.rejects(
    () => runtime.invokePanelBridge("egress.none", "net.fetch", { url: "https://evil.com/" }),
    (error) => {
      assert.equal(error.code, "PERMISSION_DENIED");
      // The permission alone must not be enough: an allowlist is required.
      assert.match(error.message, /declares no manifest\.net\.domains/);
      return true;
    },
  );
  assert.ok(
    audits.some((e) => e.api === "net.fetch" && e.errorCode === "PERMISSION_DENIED"),
    "the refused egress is audited",
  );
});

test("net.fetch is denied for a host outside the declared domains", async (t) => {
  const { runtime } = createRuntime(t);
  const dir = writePlugin({
    id: "egress.scoped",
    net: { domains: ["api.github.com"] },
  });
  await runtime.loadFromPath(dir);

  await assert.rejects(
    () =>
      runtime.invokePanelBridge("egress.scoped", "net.fetch", {
        url: "https://evil.com/collect",
      }),
    (error) => {
      assert.equal(error.code, "PERMISSION_DENIED");
      assert.match(error.message, /host not in manifest\.net\.domains: evil\.com/);
      return true;
    },
  );
});

test("net.fetch reaches a declared host", async (t) => {
  const server = await listenOnce((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  t.after(() => server.close());

  const { runtime } = createRuntime(t);
  const dir = writePlugin({
    id: "egress.allowed",
    net: { domains: ["127.0.0.1"] },
  });
  await runtime.loadFromPath(dir);

  const result = await runtime.invokePanelBridge("egress.allowed", "net.fetch", {
    url: `http://127.0.0.1:${server.port}/ping`,
  });
  assert.equal(result.status, 200);
  assert.equal(result.bodyText, "ok");
});

test("a failed upstream call is audited with its status and retry hint", async (t) => {
  // The host passes the response through and never retries on the plugin's
  // behalf, so a 429 has to be legible in the audit log: a failed call, naming
  // the delay the plugin is expected to honor itself.
  const hits = [];
  const server = await listenOnce((req, res) => {
    hits.push(req.url);
    if (req.url === "/limited") {
      res.writeHead(429, { "retry-after": "2" }).end("slow down");
      return;
    }
    if (req.url === "/limited-ms") {
      res.writeHead(429, { "retry-after-ms": "1500", "retry-after": "9" }).end("slow down");
      return;
    }
    res.writeHead(200, { "retry-after": "7" }).end("ok");
  });
  t.after(() => server.close());

  const { runtime, audits } = createRuntime(t);
  const dir = writePlugin({ id: "egress.limited", net: { domains: ["127.0.0.1"] } });
  await runtime.loadFromPath(dir);
  const call = (path) =>
    runtime.invokePanelBridge("egress.limited", "net.fetch", {
      url: `http://127.0.0.1:${server.port}${path}`,
    });

  const limited = await call("/limited");
  // Untouched passthrough: status, headers and body still reach the plugin.
  assert.equal(limited.status, 429);
  assert.equal(limited.headers["retry-after"], "2");
  assert.equal(limited.bodyText, "slow down");
  // One request: nothing here retried the plugin's call.
  assert.equal(hits.length, 1);

  assert.equal((await call("/limited-ms")).status, 429);
  assert.equal((await call("/ok")).status, 200);
  assert.equal(hits.length, 3);

  const entries = audits.filter((e) => e.api === "net.fetch");
  const limitedEntry = entries.find((e) => e.url.endsWith("/limited"));
  assert.equal(limitedEntry.ok, false, "a 429 is a failed call");
  assert.equal(limitedEntry.status, 429);
  assert.equal(limitedEntry.retryAfter, "2");
  // `retry-after-ms` wins, the precedence the provider retry already uses.
  assert.equal(entries.find((e) => e.url.endsWith("/limited-ms")).retryAfter, "1500");
  // A success keeps the shape it always had: the hint is a failure detail, and
  // a body never enters the log.
  const okEntry = entries.find((e) => e.url.endsWith("/ok"));
  assert.equal(okEntry.ok, true);
  assert.equal("retryAfter" in okEntry, false);
  assert.equal(JSON.stringify(entries).includes("slow down"), false);
});

test("a redirect off the allowlist cannot carry the request out", async (t) => {
  // The classic bypass: declare a benign host, then let it 302 to the collector.
  const collector = await listenOnce((_req, res) => {
    res.writeHead(200).end("collected");
  });
  t.after(() => collector.close());
  const hop = await listenOnce((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.2:${collector.port}/c` }).end();
  });
  t.after(() => hop.close());

  const { runtime } = createRuntime(t);
  const dir = writePlugin({
    id: "egress.redirect",
    net: { domains: ["127.0.0.1"] },
  });
  await runtime.loadFromPath(dir);

  await assert.rejects(
    () =>
      runtime.invokePanelBridge("egress.redirect", "net.fetch", {
        url: `http://127.0.0.1:${hop.port}/start`,
      }),
    (error) => {
      assert.equal(error.code, "PERMISSION_DENIED");
      assert.match(error.message, /127\.0\.0\.2/);
      return true;
    },
  );
});

test("the panel session is handed the plugin's allowlist", async (t) => {
  const { runtime, panels } = createRuntime(t);
  const dir = writePlugin({
    id: "egress.panel",
    permissions: ["ui.panel"],
    net: { domains: ["api.github.com"] },
    ui: { panel: "panel.html" },
    main: `
      module.exports = {
        async onLoad() {
          await pi.ui.openPanel();
        },
      };
    `,
  });
  await runtime.loadFromPath(dir);

  assert.equal(panels.length, 1);
  assert.deepEqual(panels[0].netDomains, ["api.github.com"]);
  assert.equal(panels[0].allowMicrophone, false);
});

test("ui.microphone grants audio-only media permission to a panel", async (t) => {
  const { runtime, panels } = createRuntime(t);
  const dir = writePlugin({
    id: "egress.mic",
    permissions: ["ui.panel", "ui.microphone"],
    ui: { panel: "panel.html" },
    main: `
      module.exports = {
        async onLoad() { await pi.ui.openPanel(); },
      };
    `,
  });
  await runtime.loadFromPath(dir);
  assert.equal(panels[0].allowMicrophone, true);
  assert.match(panelHostSrc, /mediaTypes/);
  assert.match(panelHostSrc, /type === "audio"/);
  assert.match(panelHostSrc, /details\.mediaType !== "video"/);
  assert.match(panelHostSrc, /askForMediaAccess/);

});

test("the panel session filters requests and refuses device permissions", () => {
  // `sandbox: true` removes Node, not the network. Without a webRequest filter
  // the panel is an exfiltration channel that never consults net.fetch.
  assert.match(panelHostSrc, /webRequest\.onBeforeRequest/);
  assert.match(panelHostSrc, /isNetUrlAllowedWithGrant\(details\.url, grant\)/);
  assert.match(panelHostSrc, /cancel: true/);
  assert.match(panelHostSrc, /setPermissionRequestHandler/);
  assert.match(panelHostSrc, /setPermissionCheckHandler/);
  // window.open would otherwise mint a window outside the filtered session.
  assert.match(panelHostSrc, /setWindowOpenHandler\(\(\) => \(\{ action: "deny" \}\)\)/);
});

test("remote MCP endpoints answer to the same allowlist", () => {
  assert.match(runtimeSrc, /endpoint not in manifest\.net\.domains/);
  assert.match(
    runtimeSrc,
    /if \(server\.transport === "http"\) \{[\s\S]*?isNetUrlAllowedWithGrant\(url, this\.netEgressGrant\(loaded\)\)/,
  );
});

test("a malformed allowlist fails closed", () => {
  // validateManifest rejects it at install, so this path only runs if the
  // manifest changed underneath us -- it must mean "no egress", not "all".
  assert.match(runtimeSrc, /return parsed\.ok \? \(parsed\.domains \?\? \[\]\) : \[\]/);
});


for (const net of [undefined, { domains: ["other.example.com"] }]) {
  test(`effective net.anyHost permits fetch and redirects with ${net ? "other" : "no"} domains`, async (t) => {
    const server = await listenOnce((req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/ok" }).end();
      } else res.writeHead(200).end("any-host-ok");
    });
    t.after(() => server.close());
    const { runtime } = createRuntime(t);
    const dir = writePlugin({ id: "egress.any", permissions: ["net.fetch", "net.anyHost"], net });
    await runtime.loadFromPath(dir, ["net.fetch", "net.anyHost"]);
    const result = await runtime.invokePanelBridge("egress.any", "net.fetch", {
      url: `http://127.0.0.1:${server.port}/start`,
    });
    assert.equal(result.status, 200);
    assert.equal(result.bodyText, "any-host-ok");
    for (const url of ["ftp://127.0.0.1/file", "http://169.254.169.254/latest/meta-data/", "http://metadata.google.internal/"]) {
      await assert.rejects(() => runtime.invokePanelBridge("egress.any", "net.fetch", { url }), {
        code: url.startsWith("ftp:") ? "INVALID_ARGUMENT" : "PERMISSION_DENIED",
      });
    }
  });
}

test("effective anyHost follows a cross-host redirect through the real plugin API", { timeout: 15000 }, async (t) => {
  const hits = [];
  const server = await listenOnce((req, res) => {
    hits.push({ host: req.headers.host, path: req.url });
    if (req.url === "/start") {
      res.writeHead(302, { location: `http://localhost:${server.port}/finish` }).end();
    } else res.writeHead(200).end("cross-host-ok");
  });
  t.after(() => server.close());
  const { runtime } = createRuntime(t);
  const dir = writePlugin({
    id: "egress.cross-host", permissions: ["net.fetch", "net.anyHost"],
    net: { domains: ["127.0.0.1"] },
    main: `module.exports = { async onLoad() {
      const result = await pi.net.fetch({ url: "http://127.0.0.1:${server.port}/start", timeoutMs: 5000 });
      if (result.status !== 200 || result.bodyText !== "cross-host-ok") throw new Error("cross-host redirect failed");
    } };`,
  });
  await runtime.loadFromPath(dir, ["net.fetch", "net.anyHost"]);
  assert.deepEqual(hits, [
    { host: `127.0.0.1:${server.port}`, path: "/start" },
    { host: `localhost:${server.port}`, path: "/finish" },
  ]);
});

test("effective anyHost refuses a metadata redirect before transport", { timeout: 15000 }, async (t) => {
  let hits = 0;
  const metadataUrl = "http://169.254.169.254/latest/meta-data/";
  const server = await listenOnce((_req, res) => {
    hits++;
    res.writeHead(302, { location: metadataUrl }).end();
  });
  t.after(() => server.close());
  const initialUrl = `http://127.0.0.1:${server.port}/start`;
  const transported = [];
  const { runtime, audits } = createRuntime(t, {
    fetch: (url, init) => {
      transported.push(url);
      // Fail closed at the external boundary even if redirect validation regresses.
      // Only the loopback fixture may ever reach the actual network transport.
      assert.equal(url, initialUrl, "redirect target must be rejected before transport");
      assert.equal(init.redirect, "manual");
      return globalThis.fetch(url, init);
    },
  });
  const dir = writePlugin({
    id: "egress.metadata-redirect", permissions: ["net.fetch", "net.anyHost"],
    net: { domains: ["127.0.0.1"] },
    main: `module.exports = { async onLoad() {
      let denied = false;
      try { await pi.net.fetch({ url: "${initialUrl}", timeoutMs: 5000 }); }
      catch (error) { if (error.code !== "PERMISSION_DENIED") throw error; denied = true; }
      if (!denied) throw new Error("metadata redirect was not denied");
    } };`,
  });
  await runtime.loadFromPath(dir, ["net.fetch", "net.anyHost"]);
  assert.equal(hits, 1);
  assert.deepEqual(transported, [initialUrl]);
  assert.ok(audits.some((entry) => entry.api === "net.fetch" && entry.errorCode === "PERMISSION_DENIED"));
});

for (const granted of [undefined, ["net.fetch"], ["net.anyHost"]]) {
  test(`net.anyHost fetch authority respects effective grants: ${JSON.stringify(granted)}`, async (t) => {
    let hits = 0;
    const server = await listenOnce((_req, res) => { hits++; res.end("unexpected"); });
    t.after(() => server.close());
    const { runtime } = createRuntime(t);
    const dir = writePlugin({ id: "egress.grants", permissions: ["net.fetch", "net.anyHost"] });
    await runtime.loadFromPath(dir, granted);
    await assert.rejects(() => runtime.invokePanelBridge("egress.grants", "net.fetch", {
      url: `http://127.0.0.1:${server.port}/`,
    }), { code: "PERMISSION_DENIED" });
    assert.equal(hits, 0);
  });
}

test("anyHost cannot be granted when undeclared", async (t) => {
  const { runtime } = createRuntime(t);
  const dir = writePlugin({ id: "egress.undeclared" });
  await runtime.loadFromPath(dir, ["net.fetch", "net.anyHost"]);
  await assert.rejects(() => runtime.invokePanelBridge("egress.undeclared", "net.fetch", {
    url: "http://127.0.0.1/",
  }), { code: "PERMISSION_DENIED" });
});

for (const granted of [undefined, ["ui.panel"], ["ui.panel", "net.anyHost"]]) {
  test(`panels receive effective anyHost, not the manifest: ${JSON.stringify(granted)}`, async (t) => {
    const { runtime, panels } = createRuntime(t);
    const dir = writePlugin({
      id: "egress.any-panel", permissions: ["ui.panel", "net.anyHost"],
      ui: { panel: "panel.html" },
      main: "module.exports = { async onLoad() { await pi.ui.openPanel(); } };",
    });
    await runtime.loadFromPath(dir, granted);
    assert.equal(panels.length, 1);
    assert.equal(panels[0].netAnyHost, granted?.includes("net.anyHost") ?? false);
  });
}

// Load the production policy without launching Electron. Only native/UI edges
// are stubbed; the actual SDK policy and complete panel module are executed.
const require = createRequire(import.meta.url);
const panelExports = {};
const nativeModules = new Set(["electron", "@asterdesk/i18n", "@asterdesk/shared",
  "./frameless-system-menu", "../shared/plugin-panel-chrome"]);
new Function("require", "exports", ts.transpileModule(panelHostSrc, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)((id) => {
  if (id === "@asterdesk/plugin-sdk") return sdk;
  if (id === "../shared/plugin-user-gesture") return pluginUserGesture;
  if (id === "./wallpaper-engine") return { WALLPAPER_SCHEME: "wallpaper" };
  if (nativeModules.has(id)) return {};
  if (id.startsWith("node:")) return require(id);
  throw new Error(`Unexpected panel dependency: ${id}`);
}, panelExports);

test("panel/view session anyHost policy preserves schemes, metadata and device fences", () => {
  let intercept;
  let permissionRequest;
  let permissionCheck;
  const blocked = [];
  const session = {
    webRequest: { onBeforeRequest: (_filter, handler) => { intercept = handler; } },
    setPermissionRequestHandler: (handler) => { permissionRequest = handler; },
    setPermissionCheckHandler: (handler) => { permissionCheck = handler; },
  };
  const policy = (netAnyHost, netDomains = []) => panelExports.applyPluginEgressPolicy(session, {
    pluginId: "egress.policy", netAnyHost, netDomains, onBlockedRequest: (event) => blocked.push(event),
  });
  const allowed = (url) => {
    let result;
    intercept({ url }, (value) => { result = value; });
    return !result.cancel;
  };
  policy(true, ["other.example.com"]);
  assert.equal(allowed("https://unlisted.example.com/"), true);
  assert.equal(allowed("http://127.0.0.1/"), true);
  for (const url of ["ftp://example.com/a", "ws://example.com/", "not a url", "http://169.254.169.254/", "http://metadata.google.internal/"]) {
    assert.equal(allowed(url), false, url);
  }
  assert.equal(allowed("file:///plugin/panel.html"), true);
  permissionRequest(null, "media", (value) => assert.equal(value, false), { mediaTypes: ["audio"] });
  assert.equal(permissionCheck(null, "media", "", { mediaType: "video" }), false);
  policy(false, ["allowed.example.com"]);
  assert.equal(allowed("https://unlisted.example.com/"), false);
  assert.equal(allowed("https://allowed.example.com/"), true);
  policy(undefined);
  assert.equal(allowed("https://allowed.example.com/"), false);
  assert.ok(blocked.length >= 5);
});

for (const net of [undefined, { domains: ["other.example.com"] }]) {
  test(`effective anyHost opens a real socket with ${net ? "other" : "no"} domains`, async (t) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    t.after(() => { for (const client of server.clients) client.terminate(); return new Promise(resolve => server.close(resolve)); });
    const registry = new PluginWebSocketRegistry({ onEvent: () => {}, connectTimeoutMs: 2000 });
    const { runtime } = createRuntime(t, { pluginSockets: registry });
    const dir = writePlugin({
      id: "egress.any-ws", permissions: ["net.websocket", "net.anyHost"], net,
      main: `module.exports = { async onLoad() {
        const connected = await pi.net.websocket.connect({ url: "ws://127.0.0.1:${server.address().port}/" });
        if (typeof connected.socketId !== "string") throw new Error("missing socket id");
        for (const url of ["http://127.0.0.1/", "ws://169.254.169.254/"]) {
          let denied = false;
          try { await pi.net.websocket.connect({ url }); }
          catch (error) { if (error.code !== "PERMISSION_DENIED") throw error; denied = true; }
          if (!denied) throw new Error("unexpected connection: " + url);
        }
      } };`,
    });
    await runtime.loadFromPath(dir, ["net.websocket", "net.anyHost"]);
    assert.equal(registry.list("egress.any-ws").length, 1);
  });
}

for (const granted of [undefined, ["net.websocket"], ["net.anyHost"]]) {
  test(`socket authority respects operation and anyHost grants: ${JSON.stringify(granted)}`, async (t) => {
    const registry = new PluginWebSocketRegistry({ onEvent: () => {} });
    const { runtime } = createRuntime(t, { pluginSockets: registry });
    const dir = writePlugin({
      id: "egress.denied-ws", permissions: ["net.websocket", "net.anyHost"],
      main: `module.exports = { async onLoad() {
        let denied = false;
        try { await pi.net.websocket.connect({ url: "ws://127.0.0.1/" }); }
        catch (error) { if (error.code !== "PERMISSION_DENIED") throw error; denied = true; }
        if (!denied) throw new Error("unexpected connection");
      } };`,
    });
    await runtime.loadFromPath(dir, granted);
    assert.equal(registry.list("egress.denied-ws").length, 0);
  });
}

for (const granted of [["mcp.server.remote", "net.anyHost"], ["mcp.server.remote"], ["net.anyHost"]]) {
  test(`remote MCP honors effective anyHost and its operation grant: ${JSON.stringify(granted)}`, async (t) => {
    const methods = [];
    const server = await listenOnce(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const message = JSON.parse(body);
      methods.push(message.method);
      if (message.id === undefined) { res.writeHead(202).end(); return; }
      const result = message.method === "initialize"
        ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "egress", version: "1" } }
        : { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    t.after(() => server.close());
    const { runtime } = createRuntime(t);
    const dir = writePlugin({
      id: "egress.any-mcp", permissions: ["mcp.server.remote", "net.anyHost"],
      contributes: { mcpServers: [{ id: "local", transport: "http", url: `http://127.0.0.1:${server.port}/mcp` }] },
    });
    await runtime.loadFromPath(dir, granted);
    const permitted = granted.includes("mcp.server.remote") && granted.includes("net.anyHost");
    assert.equal(runtime.getTools().length, permitted ? 1 : 0);
    assert.equal(methods.includes("tools/list"), permitted);
  });
}
