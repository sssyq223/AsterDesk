import test from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import { child as spawnExpert } from "./helpers/expert-port.mjs";
import { setImmediate as drain } from "node:timers/promises";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { ExpertSupervisor } = await import("../electron/main/runtime/expert-supervisor.ts");
const binding = { pluginId: "demo.expert", expertId: "demo", boundVersion: "v1" };
const prompt = { binding, prompt: "Example" };
const expert = { ...prompt, execution: { entry: "local.js", privateTools: [{ name: "get-count", description: "Count" }] } };

function setup(t) {
  const calls = [], children = [];
  const host = {
    expert, approve: () => ({ ok: true }),
    async call(method, params) {
      calls.push({ method, params });
      if (method === "experts.forTurn" || method === "experts.resources") return { expert: this.expert };
      if (method === "experts.approveTool") return this.approve();
      if (method === "experts.state.list") return { keys: ["count"] };
      if (method === "experts.state.read") return { value: 7 };
      if (method === "experts.state.readFile") return { content: "saved" };
      if (["experts.state.batch", "experts.state.writeFile", "experts.state.deleteFile"].includes(method)) return { ok: true };
      throw new Error(method);
    },
  };
  const manager = new ExpertSupervisor(() => {
    const child = new EventEmitter();
    children.push(child);
    child.sent = [];
    child.kill = () => { child.killed = true; };
    child.postMessage = msg => {
      child.sent.push(msg);
      if (!msg.id || child.hold === msg.method) return;
      const result = msg.method === "execute" ? { text: child.text ?? "ok" } : { ok: true };
      queueMicrotask(() => child.emit("message", { id: msg.id, result }));
    };
    return child;
  });
  t.after(() => manager.shutdown());
  const begin = (turn = "t") => manager.begin(host, "s", turn, expert);
  const execute = ({ invocationId }, turn = "t", extra = {}, owner = host) => manager.execute(owner, turn, {
    sessionId: "s", invocationId, name: "get-count", args: {}, toolCallId: "call1", ...extra,
  });
  return { calls, children, host, manager, begin, execute };
}

test("no prompt process; reuse keeps state but rotates the capability and hides the entry", async t => {
  const { manager, host, children, begin, execute, calls } = setup(t);
  assert.equal(await manager.begin(host, "s", "p", undefined), undefined);
  assert.deepEqual(await manager.begin(host, "s", "p", prompt), prompt);
  assert.equal(children.length, 0);
  const first = await begin();
  assert.deepEqual(Object.keys(first).sort(), ["binding", "invocationId", "privateTools", "prompt"]);
  await manager.finish("s", "t", true);
  const second = await begin("u");
  assert.notEqual(first.invocationId, second.invocationId);
  await assert.rejects(execute(first, "u"), /unavailable/);
  await assert.rejects(execute(second), /unavailable/);
  await assert.rejects(execute(second, "u", {}, {}), /unavailable/);
  await assert.rejects(execute(second, "u", { name: "other" }), /unavailable/);
  await assert.rejects(execute(second, "u", { toolCallId: "" }), /unavailable/);
  assert.deepEqual(await execute(second, "u"), { text: "ok" });
  assert.deepEqual(calls.filter(c => c.method === "experts.approveTool").map(c => c.params), [
    { sessionId: "s", binding, name: "get-count", args: {}, turnId: "u", toolCallId: "call1" },
  ]);
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].sent.map(m => m.method), ["activate", "flush", "execute"]);
});

test("restricted modes retain the prompt without launching or retaining executable code", async t => {
  const { manager, host, begin, children } = setup(t);
  await begin();
  await manager.finish("s", "t", true);
  for (const mode of ["plan", "goal"]) {
    assert.deepEqual(await manager.begin(host, "s", mode, expert, mode), prompt);
  }
  assert.equal(children.length, 1);
  assert.equal(children[0].killed, true);
  await begin("u");
  await manager.releaseAll();
  assert.equal(children[1].killed, true);
  await begin("v");
  assert.equal(children.length, 3);
});

test("child state requests cannot choose the owner or another RPC", async t => {
  const { begin, children, calls } = setup(t);
  await begin();
  const changes = [{ key: "count", value: 8 }];
  for (const method of ["read", "batch", "list", "readFile", "writeFile", "deleteFile", "plugins.list"]) children[0].emit("message", {
    method, requestId: method, params: { sessionId: "other", binding: {}, key: "count", changes, name: "a.txt", content: "saved" },
  });
  await drain();
  assert.deepEqual(calls.filter(c => c.method !== "experts.forTurn"), [
    { method: "experts.state.read", params: { sessionId: "s", binding, key: "count" } },
    { method: "experts.state.batch", params: { sessionId: "s", binding, changes } },
    { method: "experts.state.list", params: { sessionId: "s", binding } },
    { method: "experts.state.readFile", params: { sessionId: "s", binding, name: "a.txt" } },
    { method: "experts.state.writeFile", params: { sessionId: "s", binding, name: "a.txt", content: "saved" } },
    { method: "experts.state.deleteFile", params: { sessionId: "s", binding, name: "a.txt" } },
  ]);
  assert.ok(children[0].sent.find(m => m.requestId === "plugins.list").error);
  for (const [index, method] of [null, 0, [], { toString: null }].entries()) {
    children[0].emit("message", { method, requestId: "invalid-" + index, params: {} });
  }
  await drain();
  for (let index = 0; index < 4; index++) {
    assert.equal(children[0].sent.find(m => m.requestId === "invalid-" + index)?.error, "Invalid expert state request");
  }
  assert.equal(calls.filter(c => c.method.startsWith("experts.state.")).length, 6);
});

test("a loaded expert reads scoped files and loses its workspace when the grant changes", async t => {
  const { host } = setup(t);
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "expert-entry-"));
  const root = join(dir, "project");
  const entry = join(dir, "entry.mjs");
  const data = join(dir, "profile");
  const manager = new ExpertSupervisor(spawnExpert);
  manager.configureResources({ protectedPaths: () => [data] });
  t.after(async () => { await manager.shutdown(); await rm(dir, { recursive: true, force: true }); });
  await mkdir(root);
  await mkdir(data);
  await writeFile(join(root, "status.txt"), "review");
  await writeFile(entry, `export default { tools: { async ["get-count"](_, ctx) {
    if (!ctx.workspacePath && !ctx.readWorkspaceFile) return "hidden";
    const [text, missing, keys] = await Promise.all([
      ctx.readWorkspaceFile("status.txt"), ctx.readWorkspaceFile("missing.txt"), ctx.state.list(),
    ]);
    return [text, missing === undefined, ...keys].join(":");
  } } };`);
  const execution = { ...expert.execution, entry };
  const workspace = { root, read: { scope: ["*.txt"] } };
  async function run(turnId, execution) {
    host.expert = { ...expert, execution };
    const { invocationId } = await manager.begin(host, "s", turnId, host.expert);
    const result = await manager.execute(host, turnId, {
      sessionId: "s", invocationId, name: "get-count", args: {}, toolCallId: turnId,
    });
    await manager.finish("s", turnId, true);
    return result.text;
  }
  assert.equal(await run("first", { ...execution, workspace }), "review:true:count");
  assert.equal(await run("second", execution), "hidden");
});

test("workspace reads require scoped live admission and cannot follow links or project changes", async t => {
  const { host, manager, children, execute } = setup(t);
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "expert-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "root");
  const data = join(root, "docs", "private");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "state"), "private");
  await writeFile(join(root, "docs", "a"), "allowed");
  await writeFile(join(root, "docs", "big"), Buffer.alloc(1_048_577));
  await symlink(dir, join(root, "docs", "link"), "junction");
  await link(join(data, "state"), join(root, "docs", "hardlink"));
  manager.configureResources({ protectedPaths: () => [data] });
  const workspace = { root, read: { scope: ["docs/**"] } };
  host.expert = { ...expert, execution: { ...expert.execution, workspace } };
  const runtime = await manager.begin(host, "s", "t", host.expert);
  assert.ok(!JSON.stringify(runtime).includes("workspace"));
  const child = children[0];
  assert.equal(child.sent[0].params.workspacePath, root);
  child.hold = "execute";
  const running = execute(runtime);
  await drain();
  const commandId = child.sent.at(-1).id;
  const read = (relativePath, command = commandId) => new Promise(resolve => {
    const post = child.postMessage;
    child.postMessage = msg => {
      post(msg);
      if (msg.requestId === "file") { child.postMessage = post; resolve(msg); }
    };
    child.emit("message", { requestId: "file", method: "readWorkspaceFile", params: { relativePath, commandId: command } });
  });
  assert.ok((await read("docs/a", "expired")).error);
  assert.deepEqual((await read("docs/a")).result, { text: "allowed" });
  assert.deepEqual((await read("docs/missing")).result, { text: null });
  for (const name of ["docs/../a", "README", "docs/.env", "docs/.git/a", "docs/private/state",
    "docs/link/root/docs/a", "docs/hardlink", "docs/big", "docs", root, "C:relative", "docs/a:stream"]) {
    assert.ok((await read(name)).error, name);
  }
  host.expert = expert;
  void read("docs/a");
  await assert.rejects(running, /authorization/);
  assert.equal(child.killed, true);
});

test("workspace paths stay hidden for remote, malformed and user-selected roots", async t => {
  const { host, manager, children } = setup(t);
  manager.configureResources({ protectedPaths: () => [join(tmpdir(), "private")] });
  for (const workspace of [{ root: "remote-project:x", read: { scope: ["**/*"] } },
    { root: tmpdir(), read: { root: "userSelected", scope: ["**/*"] } }, { root: tmpdir(), read: {} }]) {
    host.expert = { ...expert, execution: { ...expert.execution, workspace } };
    await manager.begin(host, "s", "t", host.expert);
    assert.equal(children.at(-1).sent[0].params.workspacePath, undefined);
    await manager.release("s");
  }
});

test("plugin removal prevents new launches until the host finishes, even on failure", async t => {
  const { begin, manager, children } = setup(t);
  const gate = Promise.withResolvers();
  const removal = manager.duringPluginRemoval(binding.pluginId, () => gate.promise);
  await assert.rejects(begin(), /removal/);
  assert.equal(children.length, 0);
  gate.reject(new Error("disable failed"));
  await assert.rejects(removal, /disable failed/);
  await begin();
  assert.equal(children.length, 1);
});

test("revocation while approval is open retires the instance before dispatch", async t => {
  const { host, begin, execute, children } = setup(t);
  const lease = await begin();
  host.approve = () => { host.expert = null; return { ok: true }; };
  await assert.rejects(execute(lease), /authorization/);
  assert.equal(children[0].sent.some(m => m.method === "execute"), false);
  assert.equal(children[0].killed, true);
});

test("a finished turn cannot block a new invocation behind its unanswered approval", async t => {
  const { host, begin, execute, children, manager } = setup(t);
  const gate = Promise.withResolvers();
  host.approve = () => gate.promise;
  const lease = await begin();
  const old = assert.rejects(execute(lease), /approved|closed|cancelled/);
  await drain();
  await manager.finish("s", "t", true);
  host.approve = async () => ({ ok: true });
  const next = await begin("u");
  const fresh = execute(next, "u");
  await drain();
  const dispatched = children.at(-1).sent.some(message => message.method === "execute");
  gate.resolve({ ok: true });
  await Promise.all([old, fresh]);
  assert.ok(dispatched, "the next turn should dispatch before the stale decision arrives");
});

test("an approval and queued calls cannot follow a cancelled turn into its replacement", async t => {
  const { host, begin, execute, children, manager, calls } = setup(t);
  const gate = Promise.withResolvers();
  host.approve = () => gate.promise;
  const lease = await begin();
  const pending = Promise.allSettled([execute(lease), execute(lease, "t", { toolCallId: "call2" })]);
  await drain();
  assert.equal(calls.filter(c => c.method === "experts.approveTool").length, 1);
  manager.abort("s", "t");
  const next = await begin("u");
  gate.resolve({ ok: true });
  assert.deepEqual((await pending).map(r => r.status), ["rejected", "rejected"]);
  assert.equal(children.flatMap(c => c.sent).some(m => m.method === "execute"), false);
  assert.deepEqual(await execute(next, "u"), { text: "ok" });
});

test("the five minute clock starts after flush, resets on reuse and never fires on a live turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { begin, manager, children } = setup(t);
  await begin();
  t.mock.timers.tick(600_000);
  await manager.finish("s", "t", true);
  t.mock.timers.tick(299_999);
  await begin("u");
  t.mock.timers.tick(600_000);
  await manager.finish("s", "u", true);
  t.mock.timers.tick(299_999);
  assert.equal(children.length, 1);
  assert.ok(!children[0].killed);
  t.mock.timers.tick(1);
  await drain();
  assert.deepEqual(children[0].sent.map(m => m.method), ["activate", "flush", "flush", "deactivate"]);
  assert.equal(children[0].killed, true);
});

test("abort during retirement prevents a queued launch; shutdown refuses another launch", async t => {
  const { begin, manager, children } = setup(t);
  await begin();
  await manager.finish("s", "t", true);
  const child = children[0];
  child.hold = "deactivate";
  const retiring = manager.release("s");
  const waiting = assert.rejects(begin("u"), /cancelled/);
  manager.abort("s", "u");
  child.emit("message", { id: child.sent.at(-1).id, result: { ok: true } });
  await Promise.all([retiring, waiting]);
  await manager.shutdown();
  await assert.rejects(begin("v"), /launch|stopped/);
  assert.equal(children.length, 1);
});

test("oversized results are rejected; a stalled dispatch is terminated at the deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { begin, execute, children } = setup(t);
  const lease = await begin();
  children[0].text = "é".repeat(524_289);
  await assert.rejects(execute(lease), /oversized/);
  children[0].hold = "execute";
  const stalled = assert.rejects(execute(lease), /timed out|timeout/i);
  await drain();
  const commandId = children[0].sent.at(-1).id;
  t.mock.timers.tick(60_000);
  await stalled;
  assert.deepEqual(children[0].sent.at(-1), { cancel: commandId });
  assert.equal(children[0].killed, true);
});


test("real child formatting precedes the unchanged UTF-8 output budget", async t => {
  const { host } = setup(t);
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "expert-results-"));
  const entry = join(dir, "entry.mjs");
  const manager = new ExpertSupervisor(spawnExpert);
  t.after(async () => { await manager.shutdown(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(entry, `export const tools = { ["get-count"]({ kind }) {
    if (kind === "large") return { text: "é".repeat(524288) };
    return { content: [{ type: "text", text: "visible" }, { type: "image", data: "x".repeat(1048577) }] };
  } };`);
  host.expert = { ...expert, execution: { ...expert.execution, entry } };
  const { invocationId } = await manager.begin(host, "s", "t", host.expert);
  const run = kind => manager.execute(host, "t", { sessionId: "s", invocationId, name: "get-count", args: { kind }, toolCallId: kind });
  await assert.rejects(run("large"), /oversized/);
  assert.deepEqual(await run("blocks"), { text: "visible" });
});

test("mixed JS/MCP closes clients but flushes and reuses JS on the next turn", async t => {
  const s = setup(t); let closed = 0;
  s.host.expert = { ...expert, resources: { skills: [], mcp: { rootPath: "/package", servers: [{ id: "local" }] } } };
  s.manager.configureResources({ openMcp: async () => ({ connect: async () => [{ name: "lookup" }], callTool: async () => ({}), close: () => { closed++; } }) });
  const first = await s.manager.begin(s.host, "s", "t", s.host.expert);
  await s.manager.finish("s", "t", true);
  assert.equal(closed, 1);
  assert.equal(s.children[0].killed, undefined);
  assert.ok(s.children[0].sent.some(m => m.method === "flush"));
  const second = await s.manager.begin(s.host, "s", "t2", s.host.expert);
  assert.equal(s.children.length, 1);
  assert.notEqual(second.invocationId, first.invocationId);
  assert.equal(second.privateTools.length, 2);
  await s.manager.release("s"); assert.equal(closed, 2);
});
