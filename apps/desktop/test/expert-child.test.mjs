import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { createExpertState } from "../electron/main/expert-state.mjs";

const binding = { pluginId: "demo.review", expertId: "review", boundVersion: "v1" };
const ok = { ok: true };

// Real module loader and entry point; replace only Electron's port and host persistence.
async function child(t, source, sessionId = "one") {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "expert-child-"));
  const entry = join(dir, "review #1.mjs");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(entry, source);
  const port = new EventEmitter();
  const replies = new Map();
  const values = new Map();
  const files = new Map();
  const requests = [];
  let seq = 0;
  function send(data) { port.emit("message", { data: structuredClone(data) }); }
  port.postMessage = data => {
    const { id, requestId, method, params } = structuredClone(data);
    if (id) {
      const { resolve, reject } = replies.get(id);
      replies.delete(id);
      if (Object.hasOwn(data, "error")) reject(new Error(data.error));
      else resolve(data.result);
      return;
    }
    assert.equal(typeof requestId, "string");
    requests.push({ method, params });
    if (method === "list") {
      assert.deepEqual(params, {});
      send({ requestId, result: { keys: [...values.keys()] } });
    } else if (method === "readWorkspaceFile") {
      assert.deepEqual(params, { relativePath: "report.md", commandId: "2" });
      queueMicrotask(() => send({ requestId, result: { text: "report" } }));
    } else if (method === "readFile") {
      send({ requestId, result: { content: files.get(params.name) ?? null } });
    } else if (method === "writeFile" || method === "deleteFile") {
      if (method === "writeFile") files.set(params.name, params.content);
      else files.delete(params.name);
      send({ requestId, result: ok });
    } else if (method === "read") {
      assert.deepEqual(Object.keys(params), ["key"]);
      send({ requestId, result: { value: values.get(params.key) ?? null } });
    } else {
      assert.equal(method, "batch");
      assert.deepEqual(Object.keys(params), ["changes"]);
      for (const change of params.changes) {
        if (change.delete) values.delete(change.key);
        else values.set(change.key, change.value);
      }
      send({ requestId, result: ok });
    }
  };
  const previous = Object.getOwnPropertyDescriptor(process, "parentPort");
  process.parentPort = port;
  try { await import(`../electron/main/expert-host-process.mjs?fixture=${encodeURIComponent(dir)}`); }
  finally {
    if (previous) Object.defineProperty(process, "parentPort", previous);
    else delete process.parentPort;
  }
  function call(method, params = {}) {
    const id = String(++seq);
    const result = Promise.withResolvers();
    replies.set(id, result);
    send({ id, method, params });
    return result.promise;
  }
  return { call, activate: (tools, options) => call("activate", { entry, sessionId, binding, tools, ...options }), values, files, requests, port, send };
}

test("runtime aliases, durable keys, pending auto edits and workspace reads share one binding", async t => {
  const a = await child(t, `
    export default {
      async onActivate(ctx) {
        if (!ctx.workspacePath || ctx.signal.aborted) throw Error("missing context");
        await ctx.state.set("remove", true);
        await ctx.state.delete("remove");
        await ctx.state.auto("unused", {});
      },
      tools: { async inspect(_, ctx) {
        (await ctx.state.auto("dirty", {})).n = 1;
        const [text, keys] = await Promise.all([ctx.readWorkspaceFile("report.md"), ctx.state.list()]);
        return [ctx.pluginId, ctx.expertId, ctx.version, ctx.sessionId, text, ...keys].join(":");
      } },
    };
  `);
  a.values.set("saved", null);
  await a.activate(["inspect"], { workspacePath: tmpdir() });
  assert.deepEqual(await a.call("execute", { name: "inspect", args: {} }), {
    text: "demo.review:review:v1:one:report:dirty:saved",
  });
  await a.call("deactivate");
});

test("a matching cancellation interrupts the active handler outside the command queue", async t => {
  const a = await child(t, `export const tools = { wait(_, ctx) {
    if (ctx.workspacePath || ctx.readWorkspaceFile) throw Error("unexpected access");
    return new Promise(resolve => ctx.signal.addEventListener("abort", () => resolve("aborted")));
  } };`);
  await a.activate(["wait"]);
  const result = a.call("execute", { name: "wait", args: {} });
  await turn();
  a.send({ cancel: "2" });
  await assert.rejects(result, /abort/i);
});

test("named exports run in order, flush every hook/tool and cannot switch scope", async t => {
  const source = `
    let counter;
    export async function onActivate(ctx) {
      if (this !== undefined) throw Error("activation leaked receiver");
      if (!Object.isFrozen(ctx) || !Object.isFrozen(ctx.binding) || !Object.isFrozen(ctx.state)) throw Error("mutable");
      counter = await ctx.state.auto("counter", { n: 0 });
      counter.n++;
    }
    export const tools = {
      add: async ({ n }, ctx) => {
        counter.n += n;
        await ctx.state.set("seen", ctx.sessionId);
        return [ctx.sessionId, ctx.binding.expertId, ctx.binding.boundVersion, counter.n].join(":");
      },
      fail: () => { counter.n++; throw Error("tool failed"); },
      hidden: () => "hidden",
    };
    export async function onDeactivate({ state }) {
      if (this !== undefined) throw Error("deactivation leaked receiver");
      await state.delete("seen");
      counter.n++;
    }
  `;
  const a = await child(t, source);
  const b = await child(t, source, "two");
  assert.deepEqual(await a.activate(["add", "fail"]), ok);
  await b.activate(["add"]);
  assert.deepEqual(a.values.get("counter"), { n: 1 });
  await assert.rejects(a.activate([]), /already bound/);
  await assert.rejects(a.call("execute", { name: "hidden", args: {} }), /Undeclared/);
  await assert.rejects(a.call("execute", { name: "add", args: {}, sessionId: "two" }), /Invalid/);
  const add = n => a.call("execute", { name: "add", args: { n } });
  assert.deepEqual(await Promise.all([add(2), add(4)]), [{ text: "one:review:v1:3" }, { text: "one:review:v1:7" }]);
  await assert.rejects(a.call("execute", { name: "fail", args: {} }), /tool failed/);
  assert.deepEqual(a.values.get("counter"), { n: 8 });
  assert.deepEqual(await a.call("flush"), ok);
  assert.deepEqual(await a.call("deactivate"), ok);
  assert.equal(a.values.has("seen"), false);
  assert.deepEqual(a.values.get("counter"), { n: 9 });
  await assert.rejects(add(1), /not active/);
  assert.deepEqual(await b.call("execute", { name: "add", args: { n: 1 } }), { text: "two:review:v1:2" });
  await b.call("deactivate");
});

test("default exports validate all declared tools before activation and normalize primitive results", async t => {
  const source = `export default {
    onActivate: ctx => ctx.state.set("active", true),
    tools: { wrong: () => 5, text: () => "yes" }
  };`;
  const bad = await child(t, source);
  await assert.rejects(bad.activate(["text", "toString"]), /Missing expert tool/);
  assert.equal(bad.requests.length, 0);
  const good = await child(t, source);
  await good.activate(["text", "wrong"]);
  assert.equal(good.values.get("active"), true);
  assert.deepEqual(await good.call("execute", { name: "wrong", args: {} }), { text: "5" });
  assert.deepEqual(await good.call("execute", { name: "text", args: {} }), { text: "yes" });
  await good.call("deactivate");
});

test("an acknowledgement is required; a rejected write is observable and retried on flush", async t => {
  const c = await child(t, `export const tools = { edit: async (_, ctx) => {
    (await ctx.state.auto("data", {})).x = 42;
    return "done";
  }};`);
  await c.activate(["edit"]);
  const original = c.port.postMessage;
  const sent = Promise.withResolvers();
  c.port.postMessage = data => data.method === "batch" ? sent.resolve(data) : original(data);
  const result = c.call("execute", { name: "edit", args: {} });
  const { requestId } = await sent.promise;
  c.send({ requestId: "stale", result: ok });
  c.send({ requestId, error: "denied" });
  await assert.rejects(result, /denied/);
  c.port.postMessage = original;
  await c.call("flush");
  assert.deepEqual(c.values.get("data"), { x: 42 });
  await c.call("deactivate");
});

test("nested writes coalesce after 200ms and timer errors survive until flush", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const batches = [];
  const storage = createExpertState(async (method, params) => {
    if (method === "read") return { value: null };
    batches.push(params.changes);
    if (batches.length === 1) throw Error("disk full");
    return ok;
  });
  const { state } = storage;
  const [a, again, b] = await Promise.all([state.auto("a", { list: [] }), state.auto("a", {}), state.auto("b", {})]);
  assert.equal(a, again);
  a.list.push({ n: 1 });
  t.mock.timers.tick(199);
  a.list[0].n++;
  b.x = 3;
  await turn();
  assert.equal(batches.length, 0);
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual(batches, [[{ key: "a", value: { list: [{ n: 2 }] } }, { key: "b", value: { x: 3 } }]]);
  await assert.rejects(state.flush(), /disk full/);
  b.x++;
  await state.flush();
  assert.equal(batches[1][1].value.x, 4);
  t.mock.timers.tick(200);
  await turn();
  assert.equal(batches.length, 2);
  storage.close();
  assert.throws(() => { a.list.pop(); }, /closed/);
  await assert.rejects(state.get("a"), /closed/);
});

test("mutations during a write survive its acknowledgement, immediate writes supersede stale proxies", async () => {
  const batches = [];
  const started = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const { state } = createExpertState(async (method, params) => {
    if (method === "read") return { value: null };
    batches.push(params.changes);
    if (batches.length === 1) { started.resolve(); return ack.promise; }
    return ok;
  });
  const proxy = await state.auto("a", {});
  proxy.count = 1;
  const flushed = state.flush();
  await started.promise;
  proxy.count++;
  ack.resolve(ok);
  await flushed;
  assert.deepEqual(batches.map(batch => batch[0].value.count), [1, 2]);
  proxy.count++;
  const snapshot = await state.get("a");
  snapshot.count = 99;
  assert.equal(proxy.count, 3);
  const value = { count: 4 };
  const writing = state.set("a", value);
  assert.throws(() => { proxy.count++; }, /Stale/);
  value.count = 5;
  await writing;
  assert.throws(() => { proxy.count++; }, /Stale/);
  const latest = await state.auto("a", {});
  latest.count = 6;
  await state.delete("a");
  assert.throws(() => { latest.count++; }, /Stale/);
  await state.flush();
  assert.deepEqual(batches.slice(2), [[{ key: "a", value: { count: 4 } }], [{ key: "a", delete: true }]]);
});

test("invalid JSON, aliases to raw data and prototype writes cannot escape tracking", async () => {
  const batches = [];
  const { state } = createExpertState(async (method, params) => {
    if (method === "read") return { value: null };
    batches.push(params.changes);
    return ok;
  });
  const cyclic = {};
  cyclic.self = cyclic;
  for (const value of [cyclic, NaN, Infinity, undefined, 1n, new Date(), [, 1], { get a() { throw Error("accessor"); } },
    JSON.parse('{"nested":{"__proto__":{}}}'), { constructor: {} }, { prototype: [] }]) {
    await assert.rejects(state.set("data", value), /JSON/);
  }
  for (const key of ["__proto__", "constructor", "prototype", "", "\n", "a".repeat(129), { sessionId: "two" }]) {
    await assert.rejects(state.get(key), /key/);
  }
  await assert.rejects(state.get("data", "other-session"), /arguments/);
  await assert.rejects(state.set("data", {}, { sessionId: "other" }), /arguments/);
  await assert.rejects(state.delete("other-session", "data"), /arguments/);
  const model = await state.auto("data", {});
  const raw = { n: 1 };
  model.child = raw;
  raw.n++;
  assert.equal(model.child.n, 1);
  await state.flush();
  Object.getOwnPropertyDescriptor(model, "child").value.n = 5;
  assert.throws(() => { model.child.__proto__ = {}; }, /JSON/);
  assert.throws(() => { model.child.constructor = {}; }, /JSON/);
  assert.throws(() => Object.defineProperty(model, "x", { value: 1 }), TypeError);
  assert.throws(() => Object.setPrototypeOf(model, {}), TypeError);
  await state.flush();
  assert.deepEqual(batches[1], [{ key: "data", value: { child: { n: 5 } } }]);
});

test("large flushes respect host batches and retry only unacknowledged keys", async () => {
  const sizes = [];
  const { state } = createExpertState(async (method, params) => {
    if (method === "read") return { value: null };
    sizes.push(params.changes.length);
    if (sizes.length === 2) throw Error("quota");
    return ok;
  });
  for (let i = 0; i < 65; i++) (await state.auto(String(i), {})).n = i;
  await assert.rejects(state.flush(), /quota/);
  await state.flush();
  assert.deepEqual(sizes, [64, 1, 1]);
});

test("failed immediate writes leave tracked data usable and later operations ordered", async () => {
  const saved = [];
  const { state } = createExpertState(async (method, params) => {
    if (method === "read") return { value: { count: 2 } };
    if (params.changes[0].delete) throw Error("denied");
    saved.push(params.changes[0]);
    return ok;
  });
  const proxy = await state.auto("a", { count: 0 });
  await assert.rejects(state.delete("a"), /denied/);
  proxy.count++;
  await state.flush();
  await Promise.all([state.set("a", 4), state.set("a", 5), state.flush()]);
  assert.deepEqual(saved.map(change => change.value), [{ count: 3 }, 4, 5]);
});

test("a final write can be retried after deactivation without reviving the expert", async t => {
  const c = await child(t, `export default {
    async onDeactivate(ctx) { (await ctx.state.auto("end", { n: 0 })).n++; },
    tools: { ping: () => "active" }
  };`);
  await c.activate(["ping"]);
  const original = c.port.postMessage;
  c.port.postMessage = data => data.method === "batch"
    ? c.send({ requestId: data.requestId, result: { ok: false } }) : original(data);
  await assert.rejects(c.call("deactivate"), /Invalid expert state reply/);
  c.port.postMessage = original;
  await assert.rejects(c.call("execute", { name: "ping", args: {} }), /not active/);
  await c.call("flush");
  assert.deepEqual(c.values.get("end"), { n: 1 });
  await assert.rejects(c.call("deactivate"), /not active/);
});


test("logical text files share the state queue without colliding with JSON keys or sessions", async t => {
  const source = `export const tools = { async files(_, { state }) {
    if (await state.readFile("missing.txt") !== undefined) throw Error("missing file");
    await state.set("report.txt", { kind: "json" });
    await state.writeFile("report.txt", "雪 😀");
    const first = await state.readFile("report.txt");
    await state.writeFile("report.txt", "");
    const empty = await state.readFile("report.txt");
    await state.deleteFile("report.txt");
    await state.deleteFile("missing.txt");
    const missing = await state.readFile("report.txt");
    await state.writeFile("saved.txt", "durable");
    await state.flush();
    return [first, empty, missing === undefined, (await state.get("report.txt")).kind].join(":");
  } };`;
  const a = await child(t, source), b = await child(t, source, "two");
  await a.activate(["files"]);
  await b.activate(["files"]);
  assert.deepEqual(await a.call("execute", { name: "files", args: {} }), { text: "雪 😀::true:json" });
  assert.equal(a.files.get("saved.txt"), "durable");
  assert.equal(b.files.size, 0);
  assert.deepEqual(a.values.get("report.txt"), { kind: "json" });
  await a.call("deactivate");
  await b.call("deactivate");
});

test("file writes require acknowledgements, flush waits, and rejected writes do not poison the queue", async () => {
  const sent = Promise.withResolvers(), ack = Promise.withResolvers();
  const calls = [];
  const storage = createExpertState(async (method, params) => {
    calls.push({ method, params });
    if (calls.length === 1) { sent.resolve(); return ack.promise; }
    if (method === "readFile") return { content: "saved" };
    return ok;
  });
  const write = storage.state.writeFile("a.txt", "saved");
  const rejected = assert.rejects(write, /denied/);
  await sent.promise;
  let flushed = false;
  const flush = storage.state.flush().then(() => { flushed = true; });
  await turn();
  assert.equal(flushed, false);
  ack.reject(Error("denied"));
  await rejected;
  await flush;
  await storage.state.writeFile("a.txt", "saved");
  assert.equal(await storage.state.readFile("a.txt"), "saved");
  for (const invoke of [
    () => storage.state.readFile(), () => storage.state.readFile(3),
    () => storage.state.writeFile("a", 1), () => storage.state.writeFile("a"),
    () => storage.state.deleteFile("a", "extra"),
  ]) await assert.rejects(invoke, /Invalid expert/);
  storage.close();
  await assert.rejects(storage.state.readFile("a"), /closed/);
});

test("tool results preserve text, extract content blocks and serialize JSON without hiding failures", async t => {
  const a = await child(t, `export const tools = { result({ kind }) {
    if (kind === "object") return { ok: true, count: 2 };
    if (kind === "array") return [1, "two", false];
    if (kind === "blocks") return { content: [null, {type:"image",data:"ignored"}, {type:"text",text:"first"}, {type:"text",text:0}, {type:"text",text:"last"}] };
    if (kind === "emptyBlocks") return { content: [] };
    if (kind === "null") return null;
    if (kind === "undefined") return undefined;
    if (kind === "false") return false;
    if (kind === "function") return () => {};
    if (kind === "symbol") return Symbol("x");
    if (kind === "bigint") return 1n;
    if (kind === "cycle") { const x = {}; x.self = x; return x; }
    if (kind === "throws") throw Error("handler failed");
    return "  unchanged\\n";
  }};`);
  await a.activate(["result"]);
  const run = kind => a.call("execute", { name: "result", args: { kind } });
  for (const [kind, text] of [
    ["text", "  unchanged\n"], ["object", JSON.stringify({ok:true,count:2}, null, 2)],
    ["array", JSON.stringify([1,"two",false], null, 2)], ["blocks", "first\n0\nlast"],
    ["emptyBlocks", JSON.stringify({content:[]}, null, 2)], ["null", "null"], ["undefined", "null"], ["false", "false"],
  ]) assert.deepEqual(await run(kind), { text }, kind);
  for (const kind of ["function", "symbol", "bigint", "cycle"]) await assert.rejects(run(kind));
  await assert.rejects(run("throws"), /handler failed/);
  assert.deepEqual(await run("text"), { text: "  unchanged\n" });
  await a.call("deactivate");
});
