import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuns } = await import("../electron/main/plugin-runs.ts");
const { parsePluginRun } = await import("../electron/main/plugin-run-input.ts");
const { invokePluginRun } = await import("../electron/main/plugin-run-gateway.ts");
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { explicitPluginGrants } = await import("../electron/main/plugin-explicit-grants.ts");
const input = { modelKey: "p/m", messages: [{ role: "user", content: "change file" }] };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const result = id => ({ runId: id, text: "done", stopReason: "completed", turns: 1, toolCalls: 0, usage: { inputTokens: 0, outputTokens: 1, incomplete: false } });

test("strict inputs reject deferred surfaces, shell, malformed limits and role spoofing", () => {
  for (const patch of [{ session: {} }, { keepTemporaryChat: true }, { context: {} }, { attachments: [] }, { includeSessionContext: true }, { tools: ["Bash"] }, { maxTurns: 0 }, { timeoutMs: 300001 }, { background: 1 }, { scope: { paths: [] } }, { messages: [{ role: "system", content: "x" }] }]) assert.throws(() => parsePluginRun({ ...input, ...patch }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(parsePluginRun(input).messages, input.messages);
  assert.equal(parsePluginRun(input).maxTurns, 8);
  assert.equal(parsePluginRun(input).permissionMode, "readOnly");
  for (const grant of ["agent.run", "agent.run.project", "agent.run.project.write"]) assert.ok(explicitPluginGrants.has(grant));
});

test("owner-scoped status, background events, send, pause/resume and stop", async () => {
  const entered = deferred();
  const release = deferred();
  const commands = [];
  const events = [];
  const owner = {};
  const runs = new PluginRuns(async (request, context) => {
    assert.deepEqual(request.messages, input.messages);
    context.onControl(command => commands.push(command));
    entered.resolve();
    await release.promise;
    return result(context.runId);
  });
  const status = await runs.start(owner, "p", { ...input, background: true }, null, () => {}, event => events.push(event));
  await entered.promise;
  assert.equal(status.state, "running");
  assert.throws(() => runs.control({}, { action: "status", runId: status.runId }), { code: "NOT_FOUND" });
  assert.equal(runs.control(owner, { action: "pause", runId: status.runId }).state, "paused");
  const sent = runs.control(owner, { action: "send", runId: status.runId, messages: [{ role: "user", content: "follow-up" }] });
  assert.equal(sent.acceptedMessageIds.length, 1);
  assert.equal(runs.control(owner, { action: "resume", runId: status.runId }).state, "running");
  assert.deepEqual(commands.map(command => command.action), ["pause", "send", "resume"]);
  assert.equal(runs.control(owner, { action: "stop", runId: status.runId }).state, "stopping");
  release.resolve();
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(runs.control(owner, { action: "status", runId: status.runId }).result.stopReason, "cancelled");
  assert.equal(events.at(-1).state, "finished");
});

test("queue holds two permits per owner until execution settles; queued pause and owner teardown", async () => {
  const owner = {};
  const releases = [];
  const runs = new PluginRuns(async (_, context) => { const release = deferred(); releases.push(release); await release.promise; return result(context.runId); });
  const start = () => runs.start(owner, "p", { ...input, background: true }, null, () => {}, () => {});
  const a = await start(), b = await start(), c = await start();
  assert.equal(releases.length, 2);
  assert.equal(c.state, "queued");
  runs.control(owner, { action: "pause", runId: c.runId });
  runs.control(owner, { action: "stop", runId: a.runId });
  assert.equal(releases.length, 2);
  releases[0].resolve();
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(releases.length, 2);
  runs.control(owner, { action: "resume", runId: c.runId });
  assert.equal(releases.length, 3);
  runs.cancelOwner(owner);
  releases[1].resolve(); releases[2].resolve();
  await new Promise(resolve => queueMicrotask(resolve));
  assert.throws(() => runs.control(owner, { action: "status", runId: b.runId }), { code: "NOT_FOUND" });
});

test("gateway requires separate live run and project grants and rejects read-only writes", async () => {
  const runs = new PluginRuns(async (_, context) => result(context.runId));
  const owner = { manifest: { id: "p" }, permissions: new Set(["agent.complete"]) };
  let revision = 0;
  const access = { current: () => true, revision: () => revision, workspace: () => null, active: () => true, emit: () => {} };
  assert.throws(() => invokePluginRun(runs, owner, input, access), { code: "PERMISSION_DENIED" });
  owner.permissions.add("agent.run");
  assert.throws(() => invokePluginRun(runs, owner, { ...input, tools: ["Read"] }, access), { code: "PERMISSION_DENIED" });
  owner.permissions.add("agent.run.project");
  assert.throws(() => invokePluginRun(runs, owner, { ...input, tools: ["Edit"], permissionMode: "readOnly" }, access), { code: "PERMISSION_DENIED" });
  owner.permissions.add("agent.run.project.write");
  assert.throws(() => invokePluginRun(runs, owner, { ...input, tools: ["Edit"] }, access), { code: "PERMISSION_DENIED" });
  assert.throws(() => invokePluginRun(runs, owner, { ...input, tools: ["Edit"], permissionMode: "acceptEdits", scope: { readOnly: true } }, access), { code: "PERMISSION_DENIED" });
  assert.equal((await invokePluginRun(runs, owner, { ...input, tools: ["Edit"], permissionMode: "acceptEdits" }, access)).stopReason, "completed");
  assert.equal((await invokePluginRun(runs, owner, input, access)).stopReason, "completed");
});

function spawnProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return { postMessage: message => { if (child.connected) child.send(message); }, onMessage: handler => child.on("message", handler), onExit: handler => child.on("exit", code => handler(code ?? 0)), kill: () => child.kill() };
}

test("real plugin process calls SDK run, receives events/results and cannot invoke it from a panel", async t => {
  const dir = await mkdtemp(join(tmpdir(), "asterdesk-plugin-runs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const permissions = ["agent.run", "agent.tool.register"];
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "demo.runs", name: "Runs", version: "0.0.1", main: "main.js", permissions }));
  await writeFile(join(dir, "main.js"), `module.exports = { async onLoad() { await pi.agent.registerTool({ name: "run", description: "Run", schema: {type: "object", properties: {}}, execute: async () => { const events = []; const result = await pi.agent.run({modelKey: "p/m", messages: [{role:"user",content:"explicit"}], onEvent: event => events.push(event)}); return {result,events}; } }); } };`);
  const runtime = new PluginRuntime({ hostEntry: join(here, "../electron/main/plugin-host-process.mjs"), spawnProcess, getWorkspacePath: () => null, isPluginActiveInProject: () => true,
    getSessionContext: () => { throw new Error("Must not read active chat"); },
    run: async (request, context) => { assert.deepEqual(request.messages, [{ role: "user", content: "explicit" }]); context.onEvent({ runId: context.runId, type: "text", text: "done" }); return result(context.runId); },
  });
  t.after(() => runtime.unload("demo.runs"));
  await runtime.loadFromPath(dir, permissions);
  const output = await runtime.getTools().find(tool => tool.name === "run").execute({}, { sessionId: "unrelated-chat" });
  assert.equal(output.result.text, "done");
  assert.ok(output.events.some(event => event.type === "text" && event.text === "done"));
  assert.equal(output.events.at(-1).state, "finished");
  await assert.rejects(() => runtime.invokePanelBridge("demo.runs", "agent.run", input), { code: "PERMISSION_DENIED" });
});

test("send accepted during service setup remains undelivered after stop or failure", async () => {
  for (const stopped of [true, false]) {
    const release = deferred();
    const owner = {};
    const runs = new PluginRuns(async (_, context) => { await release.promise; if (!stopped) throw new Error("setup failed"); return result(context.runId); });
    const status = await runs.start(owner, "setup", { ...input, background: true }, null, () => {}, () => {});
    const accepted = runs.control(owner, { action: "send", runId: status.runId, messages: [{ role: "user", content: "not dispatched" }] });
    if (stopped) runs.control(owner, { action: "stop", runId: status.runId });
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    const finished = runs.control(owner, { action: "status", runId: status.runId }).result;
    assert.deepEqual(finished.undeliveredMessageIds, accepted.acceptedMessageIds);
    assert.equal(finished.pendingMessageCount, 1);
  }
});

test("send receipts obey child queue count and serialized UTF-8 byte bounds", async () => {
  const owner = {};
  const block = deferred();
  const runs = new PluginRuns(async (_, context) => { await block.promise; return result(context.runId); });
  const first = await runs.start(owner, "bounded", { ...input, background: true }, null, () => {}, () => {});
  const send = messages => runs.control(owner, { action: "send", runId: first.runId, messages });
  assert.throws(() => send([{ role: "user", content: "汉".repeat(22000) }]), { code: "LIMIT_EXCEEDED" });
  assert.equal(send(Array.from({ length: 32 }, () => ({ role: "user", content: "accepted" }))).acceptedMessageIds.length, 32);
  assert.throws(() => send([{ role: "user", content: "overflow" }]), { code: "LIMIT_EXCEEDED" });
  runs.control(owner, { action: "stop", runId: first.runId });
  block.resolve();
});
