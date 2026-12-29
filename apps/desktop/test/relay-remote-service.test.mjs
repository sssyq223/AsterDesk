import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const root = new URL("../../../", import.meta.url);
const serviceUrl = new URL("../electron/main/relay-remote-service.ts", import.meta.url).href;
const fakeModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const files = new Map();
let operations;

class RelaySocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];
  readyState = RelaySocket.CONNECTING;
  sent = [];
  constructor(url, options) {
    super();
    assert.equal(new URL(url).protocol, "wss:");
    assert.equal(options.headers.authorization, "Bearer fixture-host-token");
    RelaySocket.instances.push(this);
  }
  open() { this.readyState = RelaySocket.OPEN; this.emit("open"); }
  send(frame) {
    assert.equal(this.readyState, RelaySocket.OPEN);
    this.sent.push(frame);
  }
  close() {
    if (this.readyState === RelaySocket.CLOSED) return;
    this.readyState = RelaySocket.CLOSED;
    this.emit("close");
  }
  peer(type) { this.emit("message", JSON.stringify({ relay: "asterdesk-relay.v1", type })); }
}

// Mock only external ports: the relay socket, disk, and desktop host operations.
// RACP admission, initialization, authorization and encrypted framing stay real.
const fixtures = { RelaySocket, files, bridgeOperations: () => operations };
globalThis.__relayLifecycleFixtures = fixtures;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "ws") return { url: fakeModule("export const WebSocket = globalThis.__relayLifecycleFixtures.RelaySocket;"), shortCircuit: true };
    if (context.parentURL === serviceUrl && specifier === "node:fs/promises") {
      return { url: fakeModule(`
        const files = globalThis.__relayLifecycleFixtures.files;
        export const readFile = async (path) => { if (!files.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" }); return files.get(path); };
        export const mkdir = async () => {};
        export const writeFile = async (path, text) => { files.set(path, text); };
        export const rename = async (from, to) => { files.set(to, files.get(from)); files.delete(from); };
      `), shortCircuit: true };
    }
    if (context.parentURL === serviceUrl && specifier === "./remote-racp-host") {
      return { url: fakeModule("export const bridgeOperations = (...args) => globalThis.__relayLifecycleFixtures.bridgeOperations(...args);"), shortCircuit: true };
    }
    if (specifier === "@asterdesk/racp") {
      return { url: fakeModule(`export { RacpServer } from ${JSON.stringify(new URL("packages/racp/src/server.ts", root).href)}; export { DeviceTokenAuthenticator, MemoryCredentialStore } from ${JSON.stringify(new URL("packages/racp/src/auth.ts", root).href)};`), shortCircuit: true };
    }
    if (["@asterdesk/shared", "@asterdesk/agent-host"].includes(specifier)) {
      return { url: new URL(`packages/${specifier.split("/")[1]}/src/index.ts`, root).href, shortCircuit: true };
    }
    if (specifier === "typebox" || specifier.startsWith("typebox/")) {
      const racpRequire = createRequire(new URL("packages/racp/package.json", root));
      return { url: pathToFileURL(racpRequire.resolve(specifier)).href, shortCircuit: true };
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const url = new URL(specifier, context.parentURL);
      const ts = url.href.endsWith(".js") ? url.href.slice(0, -3) + ".ts" : url.href + ".ts";
      if (existsSync(fileURLToPath(ts))) return { url: ts, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith(root.href) && url.endsWith(".ts")) {
      return { format: "module", source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform", sourceUrl: url }), shortCircuit: true };
    }
    return next(url, context);
  },
});
const { startRelayRemoteService } = await import(serviceUrl);
const { decryptRelayFrame, encryptRelayFrame } = await import("../electron/main/relay-e2ee.ts");
const { buildHost, fakeOperations } = await import("../../../packages/racp/src/test-harness.ts");
const { RACP_PROTOCOL_VERSION } = await import("../../../packages/shared/src/index.ts");

async function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  RelaySocket.instances.length = 0;
  files.clear();
  const key = Buffer.alloc(32, 7);
  const { host, runtime, sessions } = buildHost();
  operations = fakeOperations(sessions);
  const logs = [];
  const options = {
    dataDir: "relay-fixture",
    bridge: { agentHost: host },
    encryption: { isAvailable: () => true, encryptString: (text) => Buffer.from(text), decryptString: (bytes) => bytes.toString() },
    log: (level, message, data) => logs.push({ level, message, data }),
  };
  const { join } = await import("node:path");
  const path = join(options.dataDir, "relay-remote", "state.json");
  files.set(path, JSON.stringify({ version: 1, relayUrl: "https://relay.example", pairs: [{
    pairId: "paired-phone", publicKey: "fixture-public-key", label: "Phone", roles: ["viewer"],
    createdAt: "2026-12-01T00:00:00.000Z", pairedAt: "2026-12-01T00:00:00.000Z",
    encryptedSecret: Buffer.from(JSON.stringify({ hostToken: "fixture-host-token", contentKey: key.toString("base64url") })).toString("base64"),
  }] }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    assert.equal(new URL(url).pathname, "/health");
    return Response.json({ service: "asterdesk-relay" });
  });
  let service = await startRelayRemoteService(options);
  t.after(async () => { await service.stop(); });
  const messages = (socket) => socket.sent.map((frame) => {
    const plaintext = decryptRelayFrame(key, frame);
    assert.notEqual(plaintext, null, "every outgoing RACP frame is authenticated ciphertext");
    return JSON.parse(plaintext);
  });
  const send = async (socket, message) => {
    socket.emit("message", encryptRelayFrame(key, JSON.stringify(message)));
    // Drain the real async RACP dispatch, not wall-clock sleeps.
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const initialize = async (socket, id = 1) => {
    await send(socket, { jsonrpc: "2.0", id, method: "connection/initialize", params: {
      protocolVersion: RACP_PROTOCOL_VERSION, client: { name: "relay-test", version: "0.18.0" },
      bindings: ["RACP-WS"],
      capabilities: {},
    } });
    const response = messages(socket).find((message) => message.id === id);
    assert.ok(response?.result, JSON.stringify({ response, messages: messages(socket) }));
    await send(socket, { jsonrpc: "2.0", method: "notifications/initialized" });
  };
  return { get service() { return service; }, logs, runtime, messages, send, initialize,
    async restart() { await service.stop(); service = await startRelayRemoteService(options); return service; },
    accepted: () => logs.filter((entry) => entry.message === "racp connection accepted").length,
    released: () => logs.filter((entry) => entry.message === "racp connection released").length,
  };
}

test("a restored host waits for the guest's queued encrypted initialize before starting RACP's deadline", async (t) => {
  const f = await fixture(t);
  const socket = RelaySocket.instances[0];
  socket.open();
  assert.equal(f.accepted(), 0, "an empty host route is not a RACP client");
  t.mock.timers.tick(11_000);
  assert.equal(socket.readyState, RelaySocket.OPEN);
  socket.peer("peer.online");
  await f.initialize(socket);
  assert.equal(f.accepted(), 1);
  assert.equal((await f.service.status()).connected, true);
  await f.send(socket, { jsonrpc: "2.0", id: 2, method: "session/list", params: {} });
  assert.ok(f.messages(socket).find((message) => message.id === 2)?.result);
  await f.send(socket, { jsonrpc: "2.0", id: 3, method: "session/create", params: { title: "forbidden" } });
  assert.ok(f.messages(socket).find((message) => message.id === 3)?.error, "viewer permissions remain enforced");
  assert.equal(f.runtime.prompts.length, 0);
});

test("guest close and reopen release the old connection without closing the durable host route", async (t) => {
  const f = await fixture(t);
  const socket = RelaySocket.instances[0];
  socket.open();
  for (let generation = 0; generation < 3; generation++) {
    socket.peer("peer.online");
    socket.peer("peer.joined");
    await f.initialize(socket, generation + 1);
    assert.equal(f.accepted(), generation + 1);
    socket.peer("peer.offline");
    socket.peer("peer.left");
    assert.equal(f.released(), generation + 1);
    assert.equal(socket.readyState, RelaySocket.OPEN);
    assert.equal((await f.service.status()).connected, false);
    t.mock.timers.tick(11_000);
    assert.equal(socket.readyState, RelaySocket.OPEN);
  }
  assert.equal((await f.service.status()).devices.length, 1);
});

test("host reconnect and desktop restart restore the pair with fresh RACP state and no stale socket events", async (t) => {
  const f = await fixture(t);
  const first = RelaySocket.instances[0];
  first.open();
  first.peer("peer.online");
  await f.initialize(first);
  first.close();
  assert.equal(f.released(), 1);
  t.mock.timers.tick(1_000);
  const second = RelaySocket.instances[1];
  assert.ok(second);
  second.open();
  second.peer("peer.online");
  await f.initialize(second, 2);
  first.peer("peer.offline");
  first.emit("close");
  assert.equal((await f.service.status()).connected, true);
  assert.equal(f.released(), 1);
  await f.restart();
  assert.equal(f.released(), 2);
  const third = RelaySocket.instances[2];
  first.emit("close");
  third.open();
  third.peer("peer.online");
  await f.initialize(third, 3);
  assert.equal(f.accepted(), 3);
  await f.service.stop();
  // The restarted service is owned by the fixture's cleanup as well.
  t.mock.timers.tick(60_000);
  assert.equal(f.released(), 3);
  assert.equal(RelaySocket.instances.length, 3);
});

test("plaintext and invalid ciphertext cannot create a RACP connection; revocation cleans up once", async (t) => {
  const f = await fixture(t);
  const socket = RelaySocket.instances[0];
  socket.open();
  socket.peer("peer.online");
  socket.emit("message", '{"jsonrpc":"2.0","id":1,"method":"connection/initialize"}');
  socket.emit("message", '{"v":1,"nonce":"invalid","ciphertext":"invalid"}');
  assert.equal(f.accepted(), 0);
  await f.initialize(socket);
  await f.service.revokeDevice("paired-phone");
  assert.equal(f.released(), 1);
  assert.equal((await f.service.status()).devices.length, 0);
  t.mock.timers.tick(60_000);
  assert.equal(RelaySocket.instances.length, 1);
});
