import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { ExpertSupervisor } = await import("../electron/main/runtime/expert-supervisor.ts");
const binding = { pluginId: "demo.roles", expertId: "review", boundVersion: "v1" };
const grant = (tools = [], mcp = [], skills = []) => ({ tools, mcp, skills });
function admission() {
  return { binding, prompt: "Main instructions", execution: { entry: "private-entry.js", privateTools: [
    { name: "main-only", description: "Main" }, { name: "local-only", description: "Local" },
  ] }, resources: {
    skills: [0, 1].map(i => ({ id: `expert:${i}`, name: `Skill ${i}` })),
    mcp: { rootPath: "private-root", netDomains: [], settingsDefaults: { token: "private-setting" },
      servers: ["ungranted", "main-server", "local-server"].map(id => ({ id, transport: "stdio", command: "private-command" })) },
    roles: { main: grant(["main-only"], ["main-server"], ["expert:0"]), inheritGlobal: false, local: [
      { name: "reviewer", description: "Review", prompt: "Local instructions", builtinTools: ["Read"], model: "fixture/model", thinkingLevel: "low",
        grant: grant(["local-only"], ["local-server"], ["expert:1"]) },
      { name: "writer", description: "Write", prompt: "No private access", grant: grant() },
    ] },
  } };
}
function setup(t, expert = admission()) {
  const calls = [], children = [], clients = [];
  const host = { expert, approve: () => ({ ok: true }), async call(method, params) {
    calls.push({ method, params });
    if (method === "experts.resources" || method === "experts.forTurn") return { expert: this.expert };
    if (method === "experts.approveTool") return this.approve(params);
    if (method === "experts.readSkill") return { skill: { id: params.id, name: params.id, body: "Private skill body" } };
    throw Error(method);
  } };
  const manager = new ExpertSupervisor(() => {
    const child = new EventEmitter();
    child.sent = [];
    child.kill = () => { child.killed = true; };
    child.postMessage = message => {
      child.sent.push(message);
      if (child.hold === message.method) return;
      queueMicrotask(() => child.emit("message", { id: message.id,
        result: message.method === "execute" ? { text: message.params.name } : { ok: true } }));
    };
    children.push(child);
    return child;
  }, 300_000, 60_000, { openMcp: async (_binding, _config, server) => {
    const client = { id: server.id, closes: 0, calls: [], close() { this.closes++; },
      async connect() { return [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }]; },
      async callTool(name, args) { this.calls.push({ name, args }); return { text: this.id }; },
    };
    clients.push(client);
    return client;
  } });
  t.after(() => manager.shutdown());
  const begin = (turn = "t", mode = "agent") => manager.begin(host, "s", turn, host.expert, mode);
  const execute = (role, name, extra = {}, turn = "t") => manager.execute(host, turn, {
    sessionId: "s", invocationId: role.invocationId, name, args: {}, toolCallId: "call", ...extra,
  });
  const skill = (role, id, extra = {}, turn = "t") => manager.readSkill(host, "s", turn, {
    id, expertInvocationId: role.invocationId, ...extra,
  });
  return { expert, host, manager, calls, children, clients, begin, execute, skill };
}

test("Main projects disjoint role catalogs without leaking configuration or unused MCP discovery", async t => {
  const s = setup(t), main = await s.begin();
  assert.deepEqual(main.privateTools.map(x => x.name), ["main-only", "mcp_1_0"]);
  assert.deepEqual(main.skills.map(x => x.id), ["expert:0"]);
  assert.equal(main.subagents.inheritGlobal, false);
  const [local, empty] = main.subagents.local;
  assert.deepEqual(local.privateTools.map(x => x.name), ["local-only", "mcp_2_0"]);
  assert.deepEqual(local.skills.map(x => x.id), ["expert:1"]);
  assert.equal(local.prompt, "Local instructions");
  assert.deepEqual(local.builtinTools, ["Read"]);
  assert.equal(local.model, "fixture/model");
  assert.equal(local.thinkingLevel, "low");
  assert.deepEqual(empty.privateTools, []);
  assert.deepEqual(empty.skills, []);
  assert.equal(new Set([main, local, empty].map(x => x.invocationId)).size, 3);
  for (const role of [main, local, empty]) assert.match(role.invocationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(s.clients.map(x => x.id), ["main-server", "local-server"]);
  assert.doesNotMatch(JSON.stringify(main), /private-entry|private-root|private-setting|private-command|approvalName|"grant"|"resources"/);
});

test("main and local capabilities reject each other's JS, MCP and Skills before host approval", async t => {
  const s = setup(t), main = await s.begin(), [local, empty] = main.subagents.local;
  for (const [role, names, id] of [[main, ["local-only", "mcp_2_0"], "expert:1"],
    [local, ["main-only", "mcp_1_0"], "expert:0"], [empty, ["main-only", "local-only", "mcp_1_0", "mcp_2_0"], "expert:1"]]) {
    for (const name of names) await assert.rejects(s.execute(role, name, { role: "reviewer", args: { role: "main" } }), /unavailable/);
    await assert.rejects(s.skill(role, id, { role: "main" }), /unavailable/);
  }
  assert.equal(s.calls.some(x => x.method === "experts.approveTool" || x.method === "experts.readSkill"), false);
  assert.equal(s.children[0].sent.some(x => x.method === "execute"), false);
  assert.ok(s.clients.every(x => x.calls.length === 0));
});

test("trusted tokens alone select Rust roles despite forged model arguments and outer role fields", async t => {
  const s = setup(t), main = await s.begin(), [local] = main.subagents.local;
  assert.deepEqual(await s.execute(main, "main-only", { role: "reviewer", args: { role: "reviewer", invocationId: local.invocationId } }), { text: "main-only" });
  assert.deepEqual(await s.execute(local, "local-only", { role: "main", args: { role: "main", invocationId: main.invocationId } }), { text: "local-only" });
  await s.execute(main, "mcp_1_0", { role: "reviewer" });
  await s.execute(local, "mcp_2_0", { role: "main" });
  await s.skill(main, "expert:0", { role: "reviewer" });
  await s.skill(local, "expert:1", { role: "main" });
  const approvals = s.calls.filter(x => x.method === "experts.approveTool").map(x => x.params);
  assert.deepEqual(approvals.map(x => x.role ?? "main"), ["main", "reviewer", "main", "reviewer"]);
  assert.deepEqual(approvals.map(x => x.name), ["main-only", "local-only", "mcp:main-server:lookup", "mcp:local-server:lookup"]);
  assert.deepEqual(s.calls.filter(x => x.method === "experts.readSkill").map(x => x.params.role ?? "main"), ["main", "reviewer"]);
  for (const invocationId of ["main", "reviewer", "forged", undefined, {}]) {
    await assert.rejects(s.execute({ invocationId }, "local-only", { role: "reviewer" }), /unavailable/);
    await assert.rejects(s.skill({ invocationId }, "expert:1", { role: "reviewer" }), /unavailable/);
  }
});

test("all role tokens expire across completed turns, other sessions, stop and plugin release", async t => {
  const s = setup(t), first = await s.begin();
  const other = await s.manager.begin(s.host, "other", "t", s.expert);
  const firstLocal = first.subagents.local[0];
  await assert.rejects(s.execute(other.subagents.local[0], "local-only"), /unavailable/);
  await assert.rejects(s.skill(other.subagents.local[0], "expert:1"), /unavailable/);
  await s.manager.finish("s", "t", true);
  const next = await s.begin("u");
  for (const [old, name, id] of [[first, "main-only", "expert:0"], [firstLocal, "local-only", "expert:1"]]) {
    await assert.rejects(s.execute(old, name, {}, "u"), /unavailable/);
    await assert.rejects(s.skill(old, id, {}, "u"), /unavailable/);
  }
  const nextLocal = next.subagents.local[0];
  assert.notEqual(nextLocal.invocationId, firstLocal.invocationId);
  await s.execute(nextLocal, "local-only", {}, "u");
  s.manager.abort("s", "u");
  await assert.rejects(s.execute(nextLocal, "local-only", {}, "u"), /unavailable/);
  await assert.rejects(s.skill(next, "expert:0", {}, "u"), /unavailable/);
  await s.manager.releasePlugin(binding.pluginId);
  await assert.rejects(s.manager.readSkill(s.host, "other", "t", { id: "expert:1", expertInvocationId: other.subagents.local[0].invocationId }), /unavailable/);
  assert.ok(s.clients.every(x => x.closes === 1));
});

test("changing even another role's declaration revokes all tokens and prevents dispatch", async t => {
  const s = setup(t), main = await s.begin(), local = main.subagents.local[0];
  s.host.approve = () => {
    s.host.expert = structuredClone(s.expert);
    s.host.expert.resources.roles.local[1].prompt = "Changed while approval pending";
    return { ok: true };
  };
  await assert.rejects(s.execute(local, "local-only"), /authorization/);
  assert.equal(s.children[0].sent.some(x => x.method === "execute"), false);
  await assert.rejects(s.execute(main, "main-only"), /unavailable/);
  await assert.rejects(s.skill(local, "expert:1"), /unavailable/);
  assert.ok(s.clients.every(x => x.closes === 1));
});

test("main and local JS execution share the existing serial queue", async t => {
  const s = setup(t), main = await s.begin(), local = main.subagents.local[0];
  const started = Promise.withResolvers(), approved = Promise.withResolvers();
  s.host.approve = params => {
    if (params.name === "main-only") { started.resolve(); return approved.promise; }
    return { ok: true };
  };
  const first = s.execute(main, "main-only"), second = s.execute(local, "local-only");
  await started.promise;
  assert.equal(s.calls.filter(x => x.method === "experts.approveTool").length, 1);
  approved.resolve({ ok: true });
  assert.deepEqual(await Promise.all([first, second]), [{ text: "main-only" }, { text: "local-only" }]);
  assert.deepEqual(s.children[0].sent.filter(x => x.method === "execute").map(x => x.params.name), ["main-only", "local-only"]);
});

test("roles without any private resources still admit local agents; Plan and Goal remain prompt-only", async t => {
  const expert = admission();
  delete expert.execution;
  expert.resources = { roles: { main: grant(), inheritGlobal: true, local: [{ name: "plain", description: "Plain", prompt: "Instructions", grant: grant() }] } };
  const s = setup(t, expert), main = await s.begin();
  assert.deepEqual(main.privateTools, []);
  assert.deepEqual(main.skills, []);
  assert.deepEqual(main.subagents.local[0].privateTools, []);
  assert.deepEqual(main.subagents.local[0].skills, []);
  assert.equal(main.subagents.inheritGlobal, true);
  assert.equal(s.children.length, 0);
  assert.equal(s.clients.length, 0);
  for (const mode of ["plan", "goal"]) assert.deepEqual(await s.begin(mode, mode), { binding, prompt: expert.prompt });
  await assert.rejects(s.skill(main.subagents.local[0], "expert:0"), /unavailable/);
});

test("ungranted MCP needs no configured service and legacy admissions keep all primary resources", async t => {
  const restricted = admission();
  restricted.resources.roles.main.mcp = [];
  restricted.resources.roles.local[0].grant.mcp = [];
  const noMcp = setup(t, restricted);
  noMcp.manager.configureResources(undefined);
  const projected = await noMcp.begin();
  assert.deepEqual(projected.privateTools.map(x => x.name), ["main-only"]);
  assert.equal(noMcp.clients.length, 0);
  const legacy = admission();
  delete legacy.resources.roles;
  const s = setup(t, legacy), main = await s.begin();
  assert.equal(main.subagents, undefined);
  assert.deepEqual(main.privateTools.map(x => x.name), ["main-only", "local-only", "mcp_0_0", "mcp_1_0", "mcp_2_0"]);
  assert.deepEqual(main.skills, legacy.resources.skills);
  await s.execute(main, "local-only");
  await s.skill(main, "expert:1");
  assert.ok(s.calls.filter(x => ["experts.approveTool", "experts.readSkill"].includes(x.method)).every(x => !("role" in x.params)));
});
