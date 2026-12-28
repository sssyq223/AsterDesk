import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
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
      if (method === "experts.state.read") return { value: 7 };
      if (method === "experts.state.batch") return { ok: true };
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
  for (const method of ["read", "batch", "plugins.list"]) children[0].emit("message", {
    method, requestId: method, params: { sessionId: "other", binding: {}, key: "count", changes },
  });
  await drain();
  assert.deepEqual(calls.filter(c => c.method !== "experts.forTurn"), [
    { method: "experts.state.read", params: { sessionId: "s", binding, key: "count" } },
    { method: "experts.state.batch", params: { sessionId: "s", binding, changes } },
  ]);
  assert.ok(children[0].sent.find(m => m.requestId === "plugins.list").error);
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
  t.mock.timers.tick(60_000);
  await stalled;
  assert.equal(children[0].killed, true);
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
