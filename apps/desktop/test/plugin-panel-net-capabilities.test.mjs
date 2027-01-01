import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));
const id = "net.capabilities-fixture";
const capabilities = {
  fetchRedirectModes: ["follow", "error", "manual"],
  binaryResponseBody: true,
  maxResponseBodyBytes: 16777216,
};

async function fixture(t, { permissions = [], source = "exports.onLoad = async () => {};", services = {} } = {}) {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "panel-net-capabilities-"));
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess({ entry }) {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return {
        postMessage: message => child.connected && child.send(message),
        onMessage: handler => child.on("message", handler),
        onExit: handler => child.on("exit", handler),
        kill: () => child.kill(),
      };
    },
    ...services,
  });
  t.after(async () => {
    await runtime.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: id, version: "1.0.0", main: "main.cjs", permissions,
    net: { domains: ["127.0.0.1"] },
  }));
  writeFileSync(join(dir, "main.cjs"), source);
  await runtime.loadFromPath(dir, permissions);
  return { runtime, reload: grants => runtime.loadFromPath(dir, grants), invoke: (channel, payload) => runtime.invokePanelBridge(id, channel, payload) };
}

test("panel capabilities need neither permission nor a custom handler and never send requests", { timeout: 20000 }, async t => {
  let requests = 0;
  const { invoke } = await fixture(t, { services: { fetch: async () => { requests++; throw new Error("unexpected network request"); } } });
  assert.deepEqual(await invoke("net.getCapabilities"), capabilities);
  await assert.rejects(invoke("net.fetch", { url: "http://127.0.0.1/denied" }), { code: "PERMISSION_DENIED" });
  assert.equal(requests, 0);
});

test("host owns the capabilities channel while process parity, custom channels and lifecycle survive", { timeout: 20000 }, async t => {
  const { runtime, reload, invoke } = await fixture(t, { source: `
    exports.onLoad = async () => {};
    exports.onPanelInvoke = async (channel, payload) => {
      if (channel === "net.getCapabilities") return { intercepted: true };
      if (channel === "fixture.processCapabilities") return await pi.net.getCapabilities();
      return { channel, payload };
    };
  ` });
  const panel = await invoke("net.getCapabilities");
  assert.deepEqual(panel, capabilities);
  assert.deepEqual(await invoke("fixture.processCapabilities"), panel);
  assert.deepEqual(await invoke("fixture.echo", { value: "round-trip" }), { channel: "fixture.echo", payload: { value: "round-trip" } });
  panel.fetchRedirectModes.length = 0;
  assert.deepEqual(await invoke("net.getCapabilities"), capabilities);
  await runtime.unload(id);
  await assert.rejects(invoke("net.getCapabilities"), { code: "NOT_FOUND" });
  await reload([]);
  assert.deepEqual(await invoke("net.getCapabilities"), capabilities);
  assert.deepEqual(await invoke("fixture.processCapabilities"), capabilities);
});

test("capability discovery guides real panel fetch without changing allowlists or revoked grants", { timeout: 20000 }, async t => {
  const hits = [];
  const bytes = Buffer.from([0, 128, 255]);
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === "/redirect") res.writeHead(302, { location: "/binary" }).end();
    else res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const { invoke, reload } = await fixture(t, { permissions: ["net.fetch"] });
  const discovered = await invoke("net.getCapabilities");
  assert.deepEqual(discovered, capabilities);
  assert.deepEqual(hits, []);
  assert.ok(discovered.fetchRedirectModes.includes("manual"));
  const redirect = await invoke("net.fetch", { url: url + "/redirect", redirect: "manual" });
  assert.equal(redirect.status, 302);
  assert.deepEqual(hits, ["/redirect"]);
  assert.equal(discovered.binaryResponseBody, true);
  const binary = await invoke("net.fetch", { url: url + "/binary", responseType: "base64", maxResponseBytes: bytes.length });
  assert.equal(binary.bodyBase64, bytes.toString("base64"));
  assert.equal(binary.byteLength, bytes.length);
  await assert.rejects(invoke("net.fetch", { url: "https://example.invalid/denied" }), { code: "PERMISSION_DENIED" });
  await reload([]);
  assert.deepEqual(await invoke("net.getCapabilities"), discovered);
  await assert.rejects(invoke("net.fetch", { url: url + "/revoked" }), { code: "PERMISSION_DENIED" });
  assert.deepEqual(hits, ["/redirect", "/binary"]);
  await reload(["net.fetch"]);
  assert.deepEqual(await invoke("net.getCapabilities"), discovered);
  assert.equal((await invoke("net.fetch", { url: url + "/restored", responseType: "base64" })).bodyBase64, bytes.toString("base64"));
  assert.deepEqual(hits, ["/redirect", "/binary", "/restored"]);
});
