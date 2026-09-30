import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { Script } from "node:vm";
import { WebSocket } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
const { startLanRemoteServer } = await import("../electron/main/lan-remote-server.ts");
const { IPC, RACP_WS_SUBPROTOCOL } = await import("@asterdesk/shared");

test("LAN preview pairs over HTTP and initializes RACP-WS with the cookie", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "asterdesk-lan-test-"));
  const session = {
    id: "s1",
    title: "LAN session",
    mode: "agent",
    permissionMode: "ask",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    messages: [
      { id: "u1", role: "user", content: "历史问题", createdAt: new Date(0).toISOString(), status: "complete" },
      { id: "a1", role: "assistant", content: "历史回答", createdAt: new Date(1).toISOString(), status: "complete" },
    ],
  };
  const host = {
    async call(method) {
      if (method === "session.list") return { sessions: [session] };
      if (method === "projects.list") return { projects: [] };
      if (method === "session.get") return { session };
      if (method.startsWith("session.queue")) return { entries: [] };
      if (method === "permissions.pending") return { requests: [] };
      throw new Error(`unexpected host call: ${method}`);
    },
  };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: () => false,
    log: () => undefined,
    invoke: async (channel) => channel === IPC.invoke.agentPrompt ? { accepted: true, turnId: "rt_1" } : {},
  });
  const oldHost = process.env.ASTERDESK_LAN_REMOTE_HOST;
  const oldPort = process.env.ASTERDESK_LAN_REMOTE_PORT;
  process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1";
  process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
  const app = await startLanRemoteServer({ dataDir, bridge, log: () => undefined });
  try {
    const pageResponse = await fetch(`http://127.0.0.1:${app.address.port}/`);
    assert.equal(pageResponse.status, 200);
    const page = await pageResponse.text();
    const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script, "mobile page should contain its client script");
    assert.doesNotThrow(() => new Script(script), "mobile client script should parse in a browser");
    assert.match(script, /messageText\(item\?\.content\)/, "mobile client should read UiMessage content from snapshot items");

    const directPairing = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 60_000 });
    const directResponse = await fetch(`http://127.0.0.1:${app.address.port}/?pair=${encodeURIComponent(directPairing.token)}`);
    assert.equal(directResponse.status, 200);
    const directCookie = directResponse.headers.get("set-cookie");
    assert.match(directCookie ?? "", /asterdesk_device=/);
    assert.match(await directResponse.text(), /AsterDesk/);

    const manualPairing = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 60_000 });
    const response = await fetch(`http://127.0.0.1:${app.address.port}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: directCookie.split(";")[0] },
      body: JSON.stringify({ token: manualPairing.token, label: "test phone" }),
    });
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie ?? "", /asterdesk_device=/);
    const socket = new WebSocket(`ws://127.0.0.1:${app.address.port}/v1/racp/ws`, [RACP_WS_SUBPROTOCOL], { headers: { Cookie: cookie.split(";")[0] } });
    const messages = [];
    socket.on("message", (data) => messages.push(JSON.parse(String(data))));
    await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "connection/initialize", params: { protocolVersion: "1.0", client: { name: "test", version: "1" }, bindings: ["RACP-WS"], capabilities: { eventReplay: true, history: true } } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 1)) { clearInterval(timer); resolve(); } }, 5); });
    assert.equal(messages.find((m) => m.id === 1)?.result?.server?.name, "asterdesk-desktop-lan");
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/attach", params: { sessionId: "s1", includeSnapshot: true } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 2)) { clearInterval(timer); resolve(); } }, 5); });
    const attachMessage = messages.find((m) => m.id === 2);
    assert.equal(attachMessage?.error, undefined, JSON.stringify(attachMessage?.error));
    assert.deepEqual(
      attachMessage?.result?.snapshot?.items.map((item) => item.content.content),
      ["历史问题", "历史回答"],
    );
    socket.terminate();

    const firstDevice = (await app.listDevices()).find((device) => device.label === "test phone");
    assert.ok(firstDevice?.lastSeenAt, "a connected device should persist its last-seen time");
    const storedCredentials = JSON.parse(await readFile(join(dataDir, "lan-remote", "credentials.json"), "utf8"));
    assert.ok(
      storedCredentials.devices.find((device) => device.deviceId === firstDevice.deviceId)?.lastSeenAt,
      "last-seen time should survive a process restart",
    );

    const replacementPairing = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 60_000 });
    const replacementResponse = await fetch(`http://127.0.0.1:${app.address.port}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie.split(";")[0] },
      body: JSON.stringify({ token: replacementPairing.token, label: "renamed phone" }),
    });
    assert.equal(replacementResponse.status, 200);
    const replacementCookie = replacementResponse.headers.get("set-cookie");
    assert.match(replacementCookie ?? "", /asterdesk_device=/);
    const replacementSocket = new WebSocket(`ws://127.0.0.1:${app.address.port}/v1/racp/ws`, [RACP_WS_SUBPROTOCOL], {
      headers: { Cookie: replacementCookie.split(";")[0] },
    });
    await new Promise((resolve, reject) => {
      replacementSocket.once("open", resolve);
      replacementSocket.once("error", reject);
    });
    const activeDevices = await app.listDevices();
    assert.deepEqual(activeDevices.map((device) => device.label), ["renamed phone"]);
    replacementSocket.terminate();
  } finally {
    await app.stop();
    await rm(dataDir, { recursive: true, force: true });
    if (oldHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = oldHost;
    if (oldPort === undefined) delete process.env.ASTERDESK_LAN_REMOTE_PORT; else process.env.ASTERDESK_LAN_REMOTE_PORT = oldPort;
  }
});
