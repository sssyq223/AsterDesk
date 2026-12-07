import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { startLanRemoteServer, reconfigureLanRemoteServer } = await import("../electron/main/lan-remote-server.ts");
const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
const { RacpClient, wsClientTransport } = await import("@asterdesk/racp");
const { IPC } = await import("@asterdesk/shared");

test("LAN inventory invalidation follows pairing, WS/SSE connections and revocation, including rebind", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "asterdesk-device-events-"));
  const priorHost = process.env.ASTERDESK_LAN_REMOTE_HOST;
  const priorPort = process.env.ASTERDESK_LAN_REMOTE_PORT;
  const events = new EventEmitter();
  let changes = 0, app, client, stream, controller;
  const notify = () => { changes++; events.emit("changed"); };
  const nextChange = () => once(events, "changed");
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => ({ call: async () => ({}) }), isSessionBusy: () => false, log() {}, invoke: async () => ({}) });
  try {
    process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1";
    process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
    app = await startLanRemoteServer({ dataDir: directory, bridge, log() {}, onDevicesChanged: notify });
    let base = `http://127.0.0.1:${app.address.port}`;
    const invitation = await app.issuePairing();
    assert.equal(changes, 0, "generating an invitation does not change the device inventory");
    const pairedEvent = nextChange();
    const paired = await fetch(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: invitation.code, label: "Event fixture" }) });
    assert.equal(paired.status, 200);
    const cookie = paired.headers.get("set-cookie").split(";")[0];
    const credential = decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1));
    await paired.text(); await pairedEvent;
    const pairChanges = changes;
    const denied = await fetch(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "invalid" }) });
    assert.equal(denied.status, 401); await denied.text();
    const probe = await fetch(`${base}/v1/device-session`, { headers: { cookie } });
    assert.equal(probe.status, 200); await probe.text();
    assert.equal(changes, pairChanges, "failed pairing and routine HTTP probes do not notify");

    const connect = async () => {
      const connected = nextChange();
      client = new RacpClient({ transport: wsClientTransport({ url: base.replace("http:", "ws:") + "/v1/racp/ws", token: credential }), client: { name: "device-event-fixture", version: "1" }, requestTimeoutMs: 2000 });
      await client.connect(); await connected;
    };
    await connect();
    const connectedChanges = changes;
    await client.request("connection/ping"); await client.request("connection/ping");
    assert.equal(changes, connectedChanges, "ordinary frames and authentication touches do not refresh Settings");
    const disconnected = nextChange();
    await client.close(); client = null; await disconnected;

    controller = new AbortController();
    const streamed = nextChange();
    stream = await fetch(`${base}/v1/racp/stream`, { headers: { cookie }, signal: controller.signal });
    assert.equal(stream.status, 200); await streamed;
    const streamClosed = nextChange();
    await stream.body.cancel(); controller.abort(); stream = null; await streamClosed;

    const rebound = await reconfigureLanRemoteServer({ dataDir: directory, bridge, log() {}, current: app, port: 0, onDevicesChanged: notify });
    assert.equal(rebound.error, null); app = rebound.server;
    base = `http://127.0.0.1:${app.address.port}`;
    await connect();
    const revoked = nextChange();
    assert.equal(await app.revokeDevice((await app.listDevices())[0].deviceId), true);
    await revoked;
    assert.equal((await app.listDevices()).length, 0);
    await client.close(); client = null;
    const beforeStop = changes;
    await app.stop(); app = null;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(changes, beforeStop, "disposed listeners cannot notify a later page");
  } finally {
    controller?.abort(); await stream?.body.cancel().catch(() => {});
    await client?.close(); await app?.stop();
    if (priorHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = priorHost;
    if (priorPort === undefined) delete process.env.ASTERDESK_LAN_REMOTE_PORT; else process.env.ASTERDESK_LAN_REMOTE_PORT = priorPort;
    await rm(directory, { recursive: true, force: true });
  }
});
