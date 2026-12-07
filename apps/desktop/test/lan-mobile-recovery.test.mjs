import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { startLanRemoteServer } = await import("../electron/main/lan-remote-server.ts");
const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
const { IPC } = await import("@asterdesk/shared");

test("scanner handoff pairs one independent browser and preserves invitation restrictions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "asterdesk-browser-handoff-"));
  const priorHost = process.env.ASTERDESK_LAN_REMOTE_HOST;
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => ({ call: async () => ({}) }), isSessionBusy: () => false, log() {}, invoke: async () => ({}) });
  let app;
  try {
    process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1";
    app = await startLanRemoteServer({ dataDir: dir, bridge, port: 0, log() {} });
    const base = `http://127.0.0.1:${app.address.port}`;
    const invite = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 120_000, roles: ["viewer"] });
    const scan = await fetch(`${base}/?pair=${encodeURIComponent(invite.token)}`);
    const scannerCookie = scan.headers.get("set-cookie").split(";")[0];
    const html = await scan.text();
    const id = html.match(/name="asterdesk-browser-handoff" content="([A-Za-z0-9_-]+)"/)?.[1];
    assert.ok(id, "scanner response must provide a bounded transfer instead of losing the invitation");
    assert.equal(scan.headers.get("referrer-policy"), "no-referrer");
    assert.equal(html.includes(invite.token), false, "never embed the reusable invitation in page state");
    const transferUrl = `${base}/?handoff=${id}`;
    const scannerReload = await fetch(transferUrl, { headers: { Cookie: scannerCookie } });
    await scannerReload.text();
    assert.equal((await app.listDevices()).length, 1, "scanner reload must not consume transfer or duplicate devices");
    const guests = await Promise.all([fetch(transferUrl), fetch(transferUrl)]);
    assert.equal(guests.filter(response => response.headers.has("set-cookie")).length, 1, "only one new browser can claim");
    for (const response of guests) await response.text();
    const safariCookie = guests.find(response => response.headers.has("set-cookie")).headers.get("set-cookie").split(";")[0];
    const devices = await app.listDevices();
    assert.equal(devices.length, 2);
    assert.ok(devices.every(device => device.roles.join() === "viewer" && device.expiresAt));
    const safariReload = await fetch(base, { headers: { Cookie: safariCookie } });
    assert.ok(safariReload.headers.has("set-cookie")); await safariReload.text();
    const again = await fetch(`${base}/?pair=${encodeURIComponent(invite.token)}`, { headers: { Cookie: scannerCookie } });
    const againId = (await again.text()).match(/name="asterdesk-browser-handoff" content="([A-Za-z0-9_-]+)"/)?.[1];
    assert.ok(againId);
    await app.issuePairing();
    const revoked = await fetch(`${base}/?handoff=${againId}`);
    assert.equal(revoked.headers.has("set-cookie"), false); await revoked.text();
    const ordinary = await fetch(`${base}/?handoff=invalid`);
    assert.equal(ordinary.status, 200); assert.equal(ordinary.headers.has("set-cookie"), false); await ordinary.text();
  } finally {
    await app?.stop();
    if (priorHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = priorHost;
    await rm(dir, { recursive: true, force: true });
  }
});

test("installed LAN clients retain authorization across invitation rotation and desktop restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "asterdesk-installed-mobile-"));
  const priorHost = process.env.ASTERDESK_LAN_REMOTE_HOST;
  const priorPort = process.env.ASTERDESK_LAN_REMOTE_PORT;
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => ({ call: async () => ({}) }), isSessionBusy: () => false, log() {}, invoke: async () => ({}) });
  let app;
  try {
    process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1";
    process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
    const start = () => startLanRemoteServer({ dataDir: dir, bridge, log() {} });
    app = await start();
    let base = `http://127.0.0.1:${app.address.port}`;
    const firstInvite = await app.issuePairing();
    const pair = await fetch(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: firstInvite.token }) });
    assert.equal(pair.status, 200);
    const cookie = pair.headers.get("set-cookie").split(";")[0];
    await pair.text();
    const count = (await app.listDevices()).length;
    await app.issuePairing();
    const probe = await fetch(`${base}/v1/device-session`, { headers: { Cookie: cookie } });
    assert.equal(probe.status, 200, "a new invitation must not revoke an installed app");
    await probe.text();
    const staleInvite = await fetch(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: firstInvite.token }) });
    assert.equal(staleInvite.status, 401, "the previous invitation still expires");
    await staleInvite.text();
    const port = app.address.port;
    await app.stop(); app = null;
    delete process.env.ASTERDESK_LAN_REMOTE_PORT;
    app = await start(); base = `http://127.0.0.1:${app.address.port}`;
    assert.equal(app.address.port, port);
    const restored = await fetch(base, { headers: { Cookie: cookie } });
    assert.equal(restored.status, 200);
    assert.match(restored.headers.get("set-cookie"), /asterdesk_device=/);
    await restored.text();
    assert.equal((await app.listDevices()).length, count);
    await app.revokeDevice((await app.listDevices())[0].deviceId);
    const revoked = await fetch(`${base}/v1/device-session`, { headers: { Cookie: cookie } });
    assert.equal(revoked.status, 401); await revoked.text();
    const staleIcon = await fetch(`${base}/?pair=expired-invitation`);
    assert.equal(staleIcon.status, 200, "an old saved URL must still open the recovery shell");
    assert.match(await staleIcon.text(), /id="pair"/);
  } finally {
    await app?.stop();
    if (priorHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = priorHost;
    if (priorPort === undefined) delete process.env.ASTERDESK_LAN_REMOTE_PORT; else process.env.ASTERDESK_LAN_REMOTE_PORT = priorPort;
    await rm(dir, { recursive: true, force: true });
  }
});

test("identical browser labels keep separate authorization while rescanning reuses the same browser", async () => {
  const dir = await mkdtemp(join(tmpdir(), "asterdesk-mobile-identity-"));
  const priorHost = process.env.ASTERDESK_LAN_REMOTE_HOST;
  const priorPort = process.env.ASTERDESK_LAN_REMOTE_PORT;
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => ({ call: async () => ({}) }), isSessionBusy: () => false, log() {}, invoke: async () => ({}) });
  let app;
  try {
    process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1"; process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
    app = await startLanRemoteServer({ dataDir: dir, bridge, log() {} });
    const base = `http://127.0.0.1:${app.address.port}`;
    const userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1";
    const firstInvitation = await app.issuePairing();
    const cookies = [];
    for (let index = 0; index < 2; index++) {
      const response = await fetch(`${base}/?pair=${encodeURIComponent(firstInvitation.token)}`, { headers: { "user-agent": userAgent } });
      assert.equal(response.status, 200);
      cookies.push(response.headers.get("set-cookie").split(";")[0]);
      await response.text();
    }
    const before = await app.listDevices();
    assert.equal(before.length, 2);
    assert.deepEqual(before.map(device => device.label), ["iPhone · Safari", "iPhone · Safari"]);
    assert.notEqual(before[0].deviceId, before[1].deviceId, "same user agent never merges independent authorizations");
    const nextInvitation = await app.issuePairing();
    const rescan = await fetch(`${base}/?pair=${encodeURIComponent(nextInvitation.token)}`, { headers: { cookie: cookies[0], "user-agent": userAgent } });
    await rescan.text();
    assert.deepEqual((await app.listDevices()).map(device => device.deviceId).sort(), before.map(device => device.deviceId).sort(), "authorized rescan does not add a device");
    const rename = await fetch(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json", cookie: cookies[0], "user-agent": userAgent }, body: JSON.stringify({ code: nextInvitation.code, label: "My iPhone 12 Pro Max" }) });
    assert.equal(rename.status, 200); await rename.text();
    const after = await app.listDevices();
    assert.equal(after.length, 2, "same-browser deliberate pairing replaces its old authorization");
    assert.deepEqual(after.map(device => device.label).sort(), ["My iPhone 12 Pro Max", "iPhone · Safari"].sort());
    const other = await fetch(`${base}/v1/device-session`, { headers: { cookie: cookies[1] } });
    assert.equal(other.status, 200); await other.text();
  } finally {
    await app?.stop();
    if (priorHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = priorHost;
    if (priorPort === undefined) delete process.env.ASTERDESK_LAN_REMOTE_PORT; else process.env.ASTERDESK_LAN_REMOTE_PORT = priorPort;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Home Screen browser pairs by a bounded single-use code without a camera", async () => {
  const dir = await mkdtemp(join(tmpdir(), "asterdesk-mobile-code-"));
  const priorHost = process.env.ASTERDESK_LAN_REMOTE_HOST;
  const priorPort = process.env.ASTERDESK_LAN_REMOTE_PORT;
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => ({ call: async () => ({}) }), isSessionBusy: () => false, log() {}, invoke: async () => ({}) });
  let app;
  try {
    process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1"; process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
    app = await startLanRemoteServer({ dataDir: dir, bridge, log() {} });
    const base = `http://127.0.0.1:${app.address.port}`;
    const invite = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 120_000, roles: ["viewer"] });
    assert.match(invite.code ?? "", /^\d{6}$/);
    const send = (code, origin = base) => fetch(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ code, label: "Installed fixture" }) });
    const foreign = await send(invite.code, "http://unrelated.test");
    assert.equal(foreign.status, 403); await foreign.text();
    const results = await Promise.all([send(invite.code), send(invite.code)]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 401]);
    const accepted = results.find(result => result.status === 200);
    const cookie = accepted.headers.get("set-cookie").split(";")[0];
    for (const result of results) await result.text();
    const valid = await fetch(`${base}/v1/device-session`, { headers: { Cookie: cookie } });
    assert.equal(valid.status, 200); await valid.text();
    assert.equal((await app.listDevices()).length, 1);
    assert.deepEqual((await app.listDevices())[0].roles, ["viewer"], "short codes preserve the selected access level");
    assert.ok((await app.listDevices())[0].expiresAt, "short codes preserve device expiry");
    const fresh = await app.issuePairing();
    const wrong = fresh.code === "000000" ? "999999" : "000000";
    for (let attempt = 0; attempt < 5; attempt++) {
      const denied = await send(wrong); assert.equal(denied.status, 401); await denied.text();
    }
    const locked = await send(fresh.code); assert.equal(locked.status, 401); await locked.text();
    assert.equal((await app.listDevices()).length, 1, "code failures do not revoke existing authorization");
    const rotated = await Promise.all([app.issuePairing(), app.issuePairing(), app.issuePairing()]);
    for (const [index, invitation] of rotated.entries()) {
      const result = await fetch(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: invitation.token }) });
      assert.equal(result.status, index === rotated.length - 1 ? 200 : 401, "concurrent issuance must leave only the last invitation valid");
      await result.text();
    }
  } finally {
    await app?.stop();
    if (priorHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = priorHost;
    if (priorPort === undefined) delete process.env.ASTERDESK_LAN_REMOTE_PORT; else process.env.ASTERDESK_LAN_REMOTE_PORT = priorPort;
    await rm(dir, { recursive: true, force: true });
  }
});
