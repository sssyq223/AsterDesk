// Real isolated Host processes only: no Desktop, provider, model or user profile.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROTOCOL_VERSION } from "../packages/shared/dist/index.js";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";

const binaryPath = resolve(process.env.ASTERDESK_HOST_BIN ?? join(
  process.env.CARGO_TARGET_DIR ?? "target", "debug",
  "asterdesk-host-core" + (process.platform === "win32" ? ".exe" : ""),
));
const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "owner-inputs-"));
const dataDir = join(root, "data");
const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, ASTERDESK_DATA_DIR: dataDir, PI_SCRATCH_DIR: root };
let host;
async function open(clientName = "pi-host") {
  host = new HostProcess({ binaryPath, dataDir, env, onStderr: () => {} });
  // Exercise the explicit private transport identity, not a UI message claim.
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName });
}
const list = sessionId => host.call("session.listOwnerInputs", { sessionId });
const message = id => ({ id, role: "user", content: "isolated owner input", status: "complete",
  createdAt: "2026-01-01T00:00:00Z" });
const trusted = (sessionId, turnId, id, ownerOrigin = "desktop-owner") => host.call(
  "session.appendOwnerUserMessage", { sessionId, turnId, message: message(id), ownerOrigin },
);
try {
  await open();
  const sessionId = (await host.call("session.create", { title: "Owner input", mode: "agent", projectPath: root })).session.id;
  let turnId = (await host.call("session.beginTurn", { sessionId })).turnId;
  assert.equal((await trusted(sessionId, turnId, "owner-1")).insertedUserMessageId, "owner-1");
  assert.deepEqual(await trusted(sessionId, turnId, "owner-1"), { ok: true });
  await trusted(sessionId, turnId, "owner-2", "remote-owner");
  const first = await host.call("session.listOwnerInputs", { sessionId, limit: 1 });
  const second = await host.call("session.listOwnerInputs", { sessionId, afterSeq: first.nextAfterSeq });
  assert.equal(first.inputs[0].messageId, "owner-1");
  assert.equal(second.inputs[0].messageId, "owner-2");
  assert.ok(second.inputs[0].seq > first.inputs[0].seq);
  assert.deepEqual(Object.keys(first.inputs[0]).sort(), ["createdAt", "messageId", "ownerOrigin", "seq", "turnId"]);
  await host.call("session.appendMessage", { sessionId, turnId, message: { ...message("generic"), ownerOrigin: "desktop-owner" } });
  assert.deepEqual(await trusted(sessionId, turnId, "generic"), { ok: true });
  await host.call("session.endTurn", { sessionId, turnId, status: "completed" });
  await assert.rejects(host.call("plugin.session.appendMessage", { pluginId: "test.owner-inputs", scope: "all", sessionId,
    message: { ...message("plugin"), ownerOrigin: "desktop-owner" } }));
  await host.call("plugin.session.appendMessage", { pluginId: "test.owner-inputs", scope: "all", sessionId,
    message: { id: "plugin", role: "user", content: "plugin input", createdAt: "2026-01-01T00:00:00Z" } });
  assert.equal((await list(sessionId)).inputs.length, 2);
  await assert.rejects(host.call("plugin.session.appendOwnerUserMessage", { pluginId: "test.owner-inputs", sessionId, turnId, message: message("spoof"), ownerOrigin: "desktop-owner" }));
  await assert.rejects(host.call("session.listOwnerInputs", { sessionId, limit: 0 }));
  await host.dispose();
  await open("plugin-host");
  await assert.rejects(list(sessionId), /private owner input API/);
  // Re-handshake cannot upgrade the caller's frozen initial identity.
  await host.call("app.handshake", { protocolVersion: PROTOCOL_VERSION, clientName: "pi-host" });
  await assert.rejects(list(sessionId), /private owner input API/);
  await host.dispose();
  await open();
  assert.deepEqual((await list(sessionId)).inputs.map(input => input.messageId), ["owner-1", "owner-2"]);
  // Any history rewrite conservatively retires all session attestations.
  await host.call("session.replaceMessages", { sessionId, messages: [message("owner-1")] });
  assert.deepEqual((await list(sessionId)).inputs, []);
  turnId = (await host.call("session.beginTurn", { sessionId })).turnId;
  assert.deepEqual(await trusted(sessionId, turnId, "owner-1"), { ok: true });
  await trusted(sessionId, turnId, "owner-3");
  await host.call("session.endTurn", { sessionId, turnId, status: "completed" });
  await host.call("session.deleteMessage", { sessionId, messageId: "owner-3" });
  assert.deepEqual((await list(sessionId)).inputs, []);
  console.log("PASS owner inputs: isolated durable append/list/retry/pagination/restart/history retirement and plugin denial");
} finally {
  await host?.dispose();
  await rm(root, { recursive: true, force: true });
}
