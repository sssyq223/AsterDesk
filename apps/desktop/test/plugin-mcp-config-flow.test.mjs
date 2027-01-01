import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "mcp-config-flow-"));
process.env.ASTERDESK_DATA_DIR = join(root, "profile");
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { expertMcpClient } = await import("../electron/main/runtime/expert-mcp.ts");
test.after(() => rmSync(root, { recursive: true, force: true }));
let sequence = 0;
const tool = { name: "probe", inputSchema: { type: "object", properties: {} } };

async function endpoint(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const message = JSON.parse(body);
    requests.push({ message, token: req.headers.authorization });
    if (!message.id) { res.writeHead(202).end(); return; }
    const result = message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : message.method === "tools/list" ? { tools: [tool] }
      : { content: [{ type: "text", text: "safe HTTP call" }] };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, requests };
}

function harness(t, server, value, permissions = ["mcp.server.remote"], mcp = {}) {
  const id = `config.fixture${++sequence}`;
  const dir = join(root, id);
  mkdirSync(dir);
  const manifest = { schemaVersion: 1, id, name: id, version: "1.0.0", main: "main.js", permissions,
    net: { domains: ["127.0.0.1"] }, contributes: {
      settings: [{ key: "token", type: "string", title: "Token", default: value }], mcpServers: [server],
    } };
  const save = () => writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  save();
  writeFileSync(join(dir, "main.js"), "module.exports = { onLoad() {} };");
  const audits = [];
  const runtime = new PluginRuntime({
    hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return { postMessage: m => { if (child.connected) child.send(m); }, onMessage: cb => child.on("message", cb),
        onExit: cb => child.on("exit", code => cb(code ?? 0)), kill: () => child.kill() };
    },
    mcp, audit: entry => audits.push(entry),
  });
  t.after(() => runtime.unload(id));
  return { runtime, dir, id, audits, manifest, save, load: () => runtime.loadFromPath(dir, permissions) };
}

for (const value of ["fixture-secret\r\nX-Injected: yes", "fixture-secret\n", "fixture-secret\0"]) {
  test("ordinary MCP refuses unsafe resolved headers before fetch and recovers on reload " + JSON.stringify(value), async t => {
    const peer = await endpoint(t);
    let fetches = 0;
    const h = harness(t, { id: "remote", transport: "http", url: peer.url, headers: { Authorization: { setting: "token" } } }, value,
      ["mcp.server.remote"], { fetchImpl: (...args) => { fetches++; return fetch(...args); } });
    await h.load();
    assert.equal(fetches, 0, "unsafe setting must be rejected before transport construction");
    assert.equal(h.runtime.getTools().length, 0);
    assert.ok(h.audits.some(e => e.api === "plugin.mcp.skipped" && e.errorCode === "CONFIG_MISSING"));
    assert.ok(!JSON.stringify(h.audits).includes("fixture-secret"));
    await h.runtime.setPluginSettings(h.id, { token: "Bearer fixture-valid" });
    await h.runtime.unload(h.id);
    await h.load();
    const registered = h.runtime.getTools().find(entry => entry.name.includes("probe"));
    assert.ok(registered);
    assert.equal(registered.risk, "medium");
    assert.deepEqual(await registered.execute({}), { content: [{ type: "text", text: "safe HTTP call" }] });
    assert.ok(peer.requests.every(r => r.token === "Bearer fixture-valid"));
    await h.runtime.unload(h.id);
    assert.equal(h.runtime.getTools().length, 0);
  });
}

test("ordinary MCP preserves remote permission and egress checks", async t => {
  const peer = await endpoint(t);
  for (const allowed of [false, true]) {
    const h = harness(t, { id: "remote", transport: "http", url: peer.url }, "safe", allowed ? ["mcp.server.remote"] : []);
    if (allowed) { h.manifest.net.domains = ["example.invalid"]; h.save(); }
    await h.load();
    assert.equal(h.runtime.getTools().length, 0);
    assert.ok(h.audits.some(e => e.api === "plugin.mcp.skipped" && e.errorCode === "PERMISSION_DENIED"));
  }
  assert.equal(peer.requests.length, 0);
});

test("ordinary stdio rejects resolved NUL before spawn then calls a safe child", async t => {
  let spawns = 0;
  const h = harness(t, { id: "local", transport: "stdio", command: "node", args: ["peer.mjs"], env: { FIXTURE_TOKEN: { setting: "token" } } },
    "fixture-secret\0", ["mcp.server.local"], { spawnImpl: (...args) => { spawns++; return spawn(...args); } });
  writeFileSync(join(h.dir, "peer.mjs"), `import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(!m.id)return;
const result=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:
m.method==='tools/list'?{tools:[${JSON.stringify(tool)}]}:{content:[{type:'text',text:process.env.PI_PLUGIN_ID+'|'+process.env.FIXTURE_TOKEN}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});`);
  await h.load();
  assert.equal(spawns, 0);
  assert.ok(h.audits.some(e => e.api === "plugin.mcp.skipped" && e.errorCode === "CONFIG_MISSING"));
  await h.runtime.setPluginSettings(h.id, { token: "valid" });
  await h.runtime.unload(h.id);
  await h.load();
  assert.equal(spawns, 1);
  assert.deepEqual(await h.runtime.getTools().find(e => e.name.includes("probe")).execute({}),
    { content: [{ type: "text", text: h.id + "|valid" }] });
});

test("ordinary manifest rejects protected env before a child can start", async t => {
  let spawns = 0;
  const h = harness(t, { id: "local", transport: "stdio", command: "node", env: { pAtH: "fixture-override" } }, "valid",
    ["mcp.server.local"], { spawnImpl: () => { spawns++; throw Error("must not spawn"); } });
  await assert.rejects(h.load(), /env|protected|reserved|invalid/i);
  assert.equal(spawns, 0);
});

test("expert-private MCP rejects unsafe settings before transport and preserves a safe lease", async t => {
  const peer = await endpoint(t);
  const binding = { pluginId: "expert.fixture", expertId: "review", boundVersion: "v1" };
  const config = { rootPath: root, netDomains: ["127.0.0.1"] };
  const server = { id: "private", transport: "http", url: peer.url, headers: { Authorization: { setting: "token" } } };
  let fetches = 0;
  const services = { fetchImpl: (...args) => { fetches++; return fetch(...args); } };
  for (const token of ["fixture-secret\r\nX: yes", "fixture-secret\0"]) {
    assert.throws(() => expertMcpClient(binding, config, server, { token }, services), /settings/);
  }
  assert.equal(fetches, 0);
  const client = expertMcpClient(binding, config, server, { token: "Bearer private-valid" }, services);
  t.after(() => client.close());
  assert.equal((await client.connect()).length, 1);
  assert.deepEqual(await client.callTool("probe", {}), { content: [{ type: "text", text: "safe HTTP call" }] });
  assert.ok(peer.requests.every(r => r.token === "Bearer private-valid"));
  client.close();
  assert.throws(() => client.callTool("probe", {}), /disconnected/);
});

test("ordinary MCP rejects alternate credential URL syntax without transport or audit disclosure", async t => {
  for (const url of ["https:user:fixture-secret@example.invalid/mcp", "https:/user:fixture-secret@example.invalid/mcp",
    "https:\\user:fixture-secret@example.invalid/mcp", "https:\\\\user:fixture-secret@example.invalid/mcp"]) {
    let fetches = 0;
    const h = harness(t, { id: "remote", transport: "http", url }, "valid", ["mcp.server.remote"],
      { fetchImpl: () => { fetches++; throw Error("must not fetch"); } });
    h.manifest.net.domains = ["allowed.invalid"]; h.save();
    await assert.rejects(h.load(), error => {
      assert.ok(!String(error).includes("fixture-secret"));
      return /url|authority|credential/i.test(String(error));
    });
    assert.equal(fetches, 0);
    assert.ok(!JSON.stringify(h.audits).includes("fixture-secret"));
  }
});
