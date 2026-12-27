import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { setImmediate as drain } from "node:timers/promises";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { ExpertSupervisor } = await import("../electron/main/runtime/expert-supervisor.ts");
const binding = { pluginId: "demo.expert", expertId: "review", boundVersion: "v1" };
const expert = { binding, prompt: "", resources: {
  skills: [{ id: "expert:0", name: "Review", description: "Review changes" }],
  mcp: { rootPath: "fixture", servers: [{ id: "local", transport: "stdio", command: "node" }], netDomains: [] },
} };
function setup(t) {
  const clients = [], calls = [];
  let spawns = 0;
  const host = { expert, async call(method, params) {
    calls.push({ method, params });
    if (method === "experts.forTurn" || method === "experts.resources") return { expert: this.expert };
    if (method === "experts.readSkill") return { skill: { id: "expert:0", name: "Review", body: "Private review instructions" } };
    if (method === "experts.approveTool") return { ok: true };
    throw Error(method);
  } };
  const manager = new ExpertSupervisor(() => { spawns++; throw Error("unrelated JS started"); }, 300_000, 60_000, {
    openMcp: async () => {
      const client = { closed: false, close() { this.closed = true; },
        async connect() { return [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }]; },
        async callTool() { return { content: [{ type: "text", text: "private MCP result" }] }; },
      };
      clients.push(client);
      return client;
    },
  });
  t.after(() => manager.shutdown());
  const begin = (sessionId = "s", turnId = "t", mode = "agent") => manager.begin(host, sessionId, turnId, expert, mode);
  const skill = (lease, sessionId = "s", turnId = "t") => manager.readSkill(host, sessionId, turnId, { id: "expert:0", expertInvocationId: lease.invocationId });
  const execute = (lease, sessionId = "s", turnId = "t") => manager.execute(host, turnId, {
    sessionId, invocationId: lease.invocationId, name: lease.privateTools[0].name, args: {}, toolCallId: "call",
  });
  return { host, clients, calls, manager, begin, skill, execute, spawns: () => spawns };
}
test("resource-only admission advertises and reads Skills and calls private MCP without JS", async t => {
  const s = setup(t), lease = await s.begin();
  assert.equal(s.spawns(), 0);
  assert.deepEqual(lease.skills, expert.resources.skills);
  assert.equal(JSON.stringify(lease).includes("rootPath"), false);
  assert.equal(JSON.stringify(lease).includes("servers"), false);
  assert.match((await s.skill(lease)).body, /Private review/);
  assert.match((await s.execute(lease)).text, /private MCP result/);
  assert.equal(s.calls.find(c => c.method === "experts.approveTool").params.name, "mcp:local:lookup");
  await s.manager.finish("s", "t", true);
  assert.equal(s.clients[0].closed, true);
  await assert.rejects(s.skill(lease), /unavailable|closed/);
  const next = await s.begin("s", "u");
  assert.notEqual(next.invocationId, lease.invocationId);
  assert.match((await s.execute(next, "s", "u")).text, /private MCP result/);
  assert.equal(s.clients.length, 2);
  await assert.rejects(s.skill(lease, "s", "u"), /unavailable/);
});
test("same named resources never cross sessions; unbound and restricted modes own none", async t => {
  const s = setup(t), one = await s.begin(), two = await s.begin("other", "u");
  await assert.rejects(s.skill(one, "other", "u"), /unavailable/);
  assert.match((await s.skill(two, "other", "u")).body, /Private/);
  for (const mode of ["plan", "goal"]) {
    assert.deepEqual(await s.begin("restricted", mode, mode), { binding, prompt: "" });
  }
  assert.equal(s.clients.length, 2);
  assert.equal(await s.manager.begin(s.host, "ordinary", "t", undefined), undefined);
});
test("revocation and late Skill responses reject and close session clients", async t => {
  const s = setup(t), lease = await s.begin();
  const original = s.host.call.bind(s.host), gate = Promise.withResolvers();
  s.host.call = async (method, params) => method === "experts.readSkill" ? gate.promise : original(method, params);
  const pending = assert.rejects(s.skill(lease), /authorization|closed|unavailable/);
  await drain();
  s.host.expert = null;
  gate.resolve({ skill: { id: "expert:0", name: "Review", body: "must not escape" } });
  await pending;
  assert.equal(s.clients[0].closed, true);
});
test("denied and failed approvals close private clients", async t => {
  for (const failed of [false, true]) {
    const s = setup(t), lease = await s.begin();
    const original = s.host.call.bind(s.host);
    s.host.call = async (method, params) => {
      if (method !== "experts.approveTool") return original(method, params);
      if (failed) throw Error("host unavailable");
      return { ok: false };
    };
    await assert.rejects(s.execute(lease), /approved/);
    assert.equal(s.clients[0].closed, true);
  }
});

test("late discovery closes once and cannot admit a stopped lease", async t => {
  const s = setup(t); let resolve, started;
  const connecting = new Promise(r => { started = r; }); let closes = 0;
  s.manager.configureResources({ openMcp: async () => ({ connect: async () => { started(); return new Promise(r => { resolve = r; }); }, close: () => { closes++; } }) });
  const pending = s.begin(); await connecting;
  s.manager.abort("s", "t"); resolve([]);
  await assert.rejects(pending); assert.equal(closes, 1);
});

test("oversized or invalid MCP catalogs fail closed", async t => {
  for (const tools of [[{ name: "huge", inputSchema: { type: "object", description: "x".repeat(70_000) } }], Array.from({ length: 129 }, (_, i) => ({ name: "tool" + i }))]) {
    const s = setup(t); let closed = false;
    s.manager.configureResources({ openMcp: async () => ({ connect: async () => tools, close: () => { closed = true; } }) });
    await assert.rejects(s.begin(), /catalog/); assert.equal(closed, true);
  }
});

test("late MCP result after stop cannot escape or revive clients", async t => {
  const s = setup(t), lease = await s.begin(), gate = Promise.withResolvers();
  s.clients[0].callTool = () => gate.promise;
  const pending = assert.rejects(s.execute(lease), /closed|unavailable|authorization/);
  await drain();
  s.manager.abort("s", "t");
  gate.resolve({ content: [{ type: "text", text: "late" }] });
  await pending;
  assert.equal(s.clients[0].closed, true);
});


test("revocation during approval rejects before dispatch and closes the lease", async t => {
  const s = setup(t); const admitted = await s.begin();
  const original = s.host.call.bind(s.host); let release, started;
  const approving = new Promise(r => { started = r; });
  s.host.call = async (method, params) => method === "experts.approveTool"
    ? (started(), new Promise(r => { release = r; })) : original(method, params);
  let dispatched = false; s.clients[0].callTool = async () => { dispatched = true; return {}; };
  const pending = s.execute(admitted); await approving;
  s.host.expert = null; release({ ok: true });
  await assert.rejects(pending, /authorization/);
  assert.equal(dispatched, false); assert.equal(s.clients[0].closed, true);
});

test("repeated abort, release and shutdown close clients once", async t => {
  const s = setup(t); let closes = 0;
  s.manager.configureResources({ openMcp: async () => ({ connect: async () => [], close: () => { closes++; } }) });
  await s.begin(); s.manager.abort("s", "t"); s.manager.abort("s", "t");
  await s.manager.release("s"); await s.manager.releaseAll();
  assert.equal(closes, 1);
});

test("a throwing close cannot leave another client or private tools live", async () => {
  const { closeResources } = await import("../electron/main/runtime/expert-resources.ts");
  const old = console.warn; const warnings = []; console.warn = message => warnings.push(message);
  const lease = { clients: [{ close() { throw Error("private credential"); } }, { close() { warnings.push("second closed"); } }], mcpTools: new Map([["private", {}]]) };
  try { closeResources(lease); closeResources(lease); } finally { console.warn = old; }
  assert.equal(lease.clients.length, 0); assert.equal(lease.mcpTools.size, 0);
  assert.deepEqual(warnings, ["Private MCP transport cleanup failed", "second closed"]);
});


test("trusted resource failures never expose host paths or credentials", async t => {
  for (const failingMethod of ["experts.resources", "experts.readSkill"]) {
    const s = setup(t), lease = await s.begin(), original = s.host.call.bind(s.host);
    s.host.call = async (method, params) => {
      if (method === failingMethod) throw Error("private credential at secret-package-root");
      return original(method, params);
    };
    await assert.rejects(s.skill(lease), error => {
      assert.doesNotMatch(error.message, /private credential|secret-package-root/);
      assert.match(error.message, /Expert .*unavailable/);
      return true;
    });
    assert.equal(s.clients[0].closed, true);
  }
});


test("stopping a hung real MCP handshake aborts transport without late admission", { timeout: 5000 }, async t => {
  const { expertMcpClient } = await import("../electron/main/runtime/expert-mcp.ts");
  const s = setup(t), started = Promise.withResolvers(); let aborted = false;
  const local = { ...expert, resources: { ...expert.resources, mcp: {
    rootPath: "fixture", servers: [{ id: "remote", transport: "http", url: "https://example.test/mcp" }], netDomains: ["example.test"],
  } } };
  s.host.expert = local;
  s.manager.configureResources({ openMcp: async (owner, config, server) => expertMcpClient(owner, config, server, {}, {
    fetchImpl: async (_url, init) => {
      started.resolve();
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => {
        aborted = true; reject(Error("transport cancelled"));
      }, { once: true }));
    },
  }) });
  const pending = assert.rejects(s.manager.begin(s.host, "s", "t", local), /connection|closed|authorization/);
  await started.promise;
  s.manager.abort("s", "t");
  await pending;
  assert.equal(aborted, true);
  assert.equal(s.spawns(), 0);
});

test("late client creation after release closes exactly once", async t => {
  const s = setup(t), started = Promise.withResolvers(), gate = Promise.withResolvers(); let closes = 0;
  s.manager.configureResources({ openMcp: async () => { started.resolve(); return gate.promise; } });
  const pending = assert.rejects(s.begin(), /closed|authorization/);
  await started.promise; await s.manager.releaseAll();
  gate.resolve({ connect: async () => { throw Error("must never connect"); }, close: () => { closes++; } });
  await pending; await s.manager.releaseAll();
  assert.equal(closes, 1);
});


for (const settlement of ["success", "failure"]) {
  test("late Skill " + settlement + " cannot destroy a replacement lease", async t => {
    const s = setup(t), old = await s.begin(), gate = Promise.withResolvers(), started = Promise.withResolvers();
    const original = s.host.call.bind(s.host), oldClient = s.clients[0]; let closes = 0;
    const close = oldClient.close.bind(oldClient); oldClient.close = () => { closes++; close(); };
    s.host.call = async (method, params) => {
      if (method === "experts.readSkill" && params.turnId === "t") { started.resolve(); return gate.promise; }
      return original(method, params);
    };
    const pending = assert.rejects(s.skill(old), error => {
      assert.match(error.message, /closed|unavailable|authorization/);
      assert.doesNotMatch(error.message, /stale private content/);
      return true;
    });
    await started.promise;
    await s.manager.finish("s", "t", true);
    assert.equal(oldClient.closed, true); assert.equal(closes, 1);
    const next = await s.begin("s", "u"), nextClient = s.clients[1];
    assert.notEqual(next.invocationId, old.invocationId);
    if (settlement === "success") gate.resolve({ skill: { id: "expert:0", name: "Review", body: "stale private content" } });
    else gate.reject(Error("stale private content"));
    await pending;
    assert.equal(nextClient.closed, false); assert.equal(closes, 1);
    assert.match((await s.skill(next, "s", "u")).body, /Private review/);
    assert.match((await s.execute(next, "s", "u")).text, /private MCP result/);
  });

  test("late MCP " + settlement + " cannot destroy a replacement lease", async t => {
    const s = setup(t), old = await s.begin(), gate = Promise.withResolvers(), started = Promise.withResolvers();
    const oldClient = s.clients[0]; let closes = 0;
    const close = oldClient.close.bind(oldClient); oldClient.close = () => { closes++; close(); };
    oldClient.callTool = () => { started.resolve(); return gate.promise; };
    const pending = assert.rejects(s.execute(old), error => {
      assert.match(error.message, /closed|unavailable|authorization|Private MCP call failed/);
      assert.doesNotMatch(error.message, /stale private content/);
      return true;
    });
    await started.promise;
    await s.manager.finish("s", "t", true);
    assert.equal(oldClient.closed, true); assert.equal(closes, 1);
    const next = await s.begin("s", "u"), nextClient = s.clients[1];
    assert.notEqual(next.invocationId, old.invocationId);
    if (settlement === "success") gate.resolve({ content: [{ type: "text", text: "stale private content" }] });
    else gate.reject(Error("stale private content"));
    await pending;
    assert.equal(nextClient.closed, false); assert.equal(closes, 1);
    assert.match((await s.execute(next, "s", "u")).text, /private MCP result/);
    assert.match((await s.skill(next, "s", "u")).body, /Private review/);
  });
}


test("current-lease MCP failure still closes its clients", async t => {
  const s = setup(t), lease = await s.begin();
  s.clients[0].callTool = async () => { throw Error("private peer diagnostic"); };
  await assert.rejects(s.execute(lease), /^Error: Private MCP call failed$/);
  assert.equal(s.clients[0].closed, true);
  await assert.rejects(s.skill(lease), /unavailable|closed/);
});
