import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

// Same loader as session-collaboration-ipc.test.mjs: transpile the Electron-main
// module to CommonJS and inject its value imports.
function load(relative, imports) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected session collaboration dependency: ${id}`);
    return imports[id];
  }, module.exports, module);
  return module.exports;
}

// The real model helpers, not a stub: the opt-in flag has to survive the whole
// way from `providers.list` through the plugin model list into the spawn
// decision, and a hand-written stub would prove only the last step.
const pluginAgentComplete = load("../electron/main/plugin-agent-complete.ts", {
  "@asterdesk/agent-runtime": await import("@asterdesk/agent-runtime"),
  "@asterdesk/shared": await import("@asterdesk/shared"),
});

const { createSessionCollaborationService, readSessionCollaboration } = load("../electron/main/services/session-collaboration.ts", {
  "node:crypto": crypto,
  "../agent-host-bridge": { DESKTOP_PRINCIPAL: { kind: "desktop" } },
  "../plugin-agent-complete": pluginAgentComplete,
});

function createHost(name, respond = () => ({})) {
  const calls = [];
  return {
    name,
    calls,
    async call(method, params) {
      calls.push({ method, params });
      return respond(method, params);
    },
  };
}

function methodCalls(host, method) {
  return host.calls.filter((entry) => entry.method === method);
}

function sessionMessage(overrides = {}) {
  return {
    id: "message-1",
    pluginId: "demo-plugin",
    sourceSessionId: "source-session",
    targetSessionId: "target-session",
    content: "Please review the diff",
    kind: "message",
    status: "queued",
    ...overrides,
  };
}

function createService(overrides = {}) {
  const logs = [];
  const changes = [];
  const deps = {
    getHost: overrides.getHost ?? (() => overrides.host ?? null),
    getSidecar: () => (overrides.sidecar === undefined ? {} : overrides.sidecar),
    getBridge: overrides.getBridge ?? (() => overrides.bridge ?? null),
    getActiveTurn: overrides.getActiveTurn ?? ((sessionId) => (overrides.activeTurns ?? {})[sessionId]),
    flushTranscript: overrides.flushTranscript ?? (async () => true),
    isPluginLoaded: overrides.isPluginLoaded ?? (() => overrides.pluginLoaded ?? true),
    isQuitting: () => overrides.quitting ?? false,
    onChanged: overrides.onChanged ?? (() => changes.push({})),
    log: (message, data) => logs.push({ message, data }),
  };
  return { service: createSessionCollaborationService(deps), logs, changes };
}

function invokeSessionSend(service, args) {
  return service.invoke({
    operation: "session/collaboration/send",
    source: "plugin",
    args: [args],
    pluginContext: {
      pluginId: "demo-plugin",
      sessionId: "source-session",
      turnId: "turn-1",
      invocationId: "invocation-1",
    },
  });
}

test("a settlement arriving during an in-flight drain is settled by that same drain", async () => {
  let service;
  let pendingCalls = 0;
  let lateSettle;
  const host = createHost("host-1", async (method) => {
    if (method !== "session.collaboration.pending") return {};
    pendingCalls += 1;
    if (pendingCalls === 1) {
      // This pass has already read the settlements, so only a re-armed pass can
      // pick this arrival up.
      lateSettle = service.settle("worker-session", "turn-late").catch(() => {});
      // Let settle() reach drain() while this pass is still in flight.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { messages: [] };
  });
  service = createService({ getHost: () => host }).service;

  await service.drain();
  await lateSettle;

  assert.equal(pendingCalls, 2, "the drain loop must re-read the outbox after a late settlement");
  assert.deepEqual(
    methodCalls(host, "session.collaboration.settle").map((entry) => entry.params),
    [{ turnId: "turn-late" }],
  );
});

test("a settlement recorded against a previous host is settled on the current host", async () => {
  const previous = createHost("host-1", () => ({ messages: [] }));
  const current = createHost("host-2", () => ({ messages: [] }));
  let host = previous;
  let flush = false;
  const { service } = createService({ getHost: () => host, flushTranscript: async () => flush });

  await service.settle("worker-session", "turn-old");
  assert.equal(methodCalls(previous, "session.collaboration.settle").length, 0);

  host = current;
  flush = true;
  await service.drain();
  assert.deepEqual(
    methodCalls(current, "session.collaboration.settle").map((entry) => entry.params),
    [{ turnId: "turn-old" }],
  );

  await service.drain();
  assert.equal(
    methodCalls(current, "session.collaboration.settle").length,
    1,
    "a successfully settled turn must not be replayed",
  );
});

test("a failed settlement keeps its entry and is retried on the next drain", async () => {
  let rejectSettle = true;
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.settle" && rejectSettle) {
      throw Object.assign(new Error("The host is unavailable"), { code: "HOST_UNAVAILABLE" });
    }
    return { messages: [] };
  });
  const { service } = createService({ getHost: () => host });

  await assert.rejects(service.settle("worker-session", "turn-retry"), /host is unavailable/i);

  rejectSettle = false;
  await service.drain();
  const settles = methodCalls(host, "session.collaboration.settle");
  assert.equal(settles.length, 2, "the retained entry must be retried");
  assert.deepEqual(settles[1].params, { turnId: "turn-retry" });
});

test("failed addressed delivery refreshes the receipt and drains the resulting callback", async () => {
  const request = sessionMessage({ notifyOnCompletion: true });
  const callback = sessionMessage({ id: "receipt", kind: "completion", targetSessionId: "source-session" });
  let pending = request;
  const host = createHost("host", (method) => {
    if (method === "session.collaboration.pending") return { messages: pending ? [pending] : [] };
    if (method === "session.collaboration.message") return { message: pending ?? { ...callback, status: "running" } };
    if (method === "session.collaboration.fail") pending = callback;
    return {};
  });
  const bridge = {
    queue: { list: () => [] },
    agentHost: { startTurn: async () => {
      if (pending === request) throw busyError("Inbox full");
      pending = null;
      return { turn: { status: "running" } };
    } },
  };
  const { service, changes } = createService({ host, bridge });
  await service.drain();
  assert.equal(pending, null);
  assert.ok(changes.length >= 2);
});

async function drainBusyDelivery(kind, failure) {
  const pending = sessionMessage({ id: `message-${kind}`, kind });
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.pending") return { messages: [pending] };
    if (method === "session.collaboration.message") return { message: pending };
    return {};
  });
  const bridge = {
    queue: { list: () => [], cancelSessionMessage: async () => {} },
    agentHost: { startTurn: async () => { throw failure; } },
    interruptSessionMessage: async () => {},
  };
  const { service, logs } = createService({ getHost: () => host, bridge });
  await service.drain();
  return { failures: methodCalls(host, "session.collaboration.fail"), logs };
}

function busyError(message) {
  return Object.assign(new Error(message), { data: { errorCode: "AGENT_BUSY" } });
}

test("a busy non-completion delivery persists a coded and bounded failure", async () => {
  const { failures } = await drainBusyDelivery("message", busyError("x".repeat(3000)));
  assert.equal(failures.length, 1);
  assert.equal(failures[0].params.messageId, "message-message");
  assert.ok(failures[0].params.error.startsWith("AGENT_BUSY: "));
  assert.equal(failures[0].params.error.length, 2000);
});

test("a busy completion delivery stays pending without persisting a failure", async () => {
  const { failures, logs } = await drainBusyDelivery("completion", busyError("Inbox is full"));
  assert.deepEqual(failures, []);
  assert.ok(logs.some((entry) => entry.message === "Session completion delivery is pending or failed"));
});

test("ordinary tasks still fail when runtime admission is unavailable", async () => {
  for (const code of ["HOST_UNAVAILABLE", "AGENT_UNAVAILABLE", "ABORTED"]) {
    const { failures } = await drainBusyDelivery("task", Object.assign(new Error("Unavailable"), { code }));
    assert.equal(failures.length, 1);
    assert.equal(failures[0].params.error, `${code}: Unavailable`);
  }
});

test("missing runtime still fails an ordinary send rather than replaying original work", async () => {
  for (const missing of ["bridge", "sidecar"]) {
    const message = sessionMessage({ kind: "task" });
    const host = createHost("host", method => {
      if (method === "session.collaboration.send" || method === "session.collaboration.message") return { message };
      return {};
    });
    const { service } = createService({ host, activeTurns: { "source-session": "turn-1" },
      bridge: missing === "bridge" ? null : { queue: { list: () => [] } },
      sidecar: missing === "sidecar" ? null : {},
    });
    await assert.rejects(invokeSessionSend(service, { sessionId: "target-session", content: "Review", kind: "task" }), { code: "HOST_UNAVAILABLE" });
    assert.equal(methodCalls(host, "session.collaboration.fail").length, 1);
  }
});
test("an uncoded delivery failure persists the FAILED fallback code", async () => {
  const { failures } = await drainBusyDelivery("message", new Error("Agent runtime restarted"));
  assert.equal(failures.length, 1);
  assert.equal(failures[0].params.error, "FAILED: Agent runtime restarted");
});

test("an invalid session message kind is rejected before any host send", async () => {
  const host = createHost("host-1", () => ({ messages: [] }));
  const { service } = createService({ getHost: () => host, activeTurns: { "source-session": "turn-1" } });

  await assert.rejects(
    invokeSessionSend(service, { sessionId: "target-session", content: "hello", kind: "broadcast" }),
    { code: "INVALID_ARGUMENT", message: "kind must be task or message" },
  );
  assert.deepEqual(host.calls, []);
});

test("an omitted session message kind defaults to message", async () => {
  for (const kind of [undefined, "task", "message"]) {
    const stored = sessionMessage({ status: "completed" });
    const host = createHost("host-1", (method) => {
      if (method === "session.collaboration.send") return { message: stored };
      if (method === "session.collaboration.message") return { message: stored };
      return {};
    });
    const { service } = createService({ getHost: () => host, activeTurns: { "source-session": "turn-1" } });

    await invokeSessionSend(service, {
      sessionId: "target-session",
      content: "hello",
      idempotencyKey: `session-message-${kind}`,
      ...(kind === undefined ? {} : { kind }),
    });

    const send = methodCalls(host, "session.collaboration.send");
    assert.equal(send.length, 1);
    assert.equal(send[0].params.kind, kind ?? "message");
  }
});

// Spawning a worker is the agent choosing a model for work it delegates, so
// the per-model "Available for AI delegation" opt-in governs it the same way
// it governs `Task.model` (#386).
const SPAWN_PROVIDERS = [
  {
    id: "provider-a",
    name: "Provider A",
    enabled: true,
    authKind: "none",
    models: [
      { id: "default-model" },
      { id: "private-model" },
      { id: "delegable-model", availableForSubagents: true },
    ],
  },
];

function spawnHost(source = undefined, defaultModelId = "default-model") {
  const stored = sessionMessage({ id: "spawn-message", status: "completed", kind: "task" });
  return createHost("host-1", (method) => {
    if (method === "providers.list") return { providers: SPAWN_PROVIDERS };
    if (method === "settings.get") {
      return { defaultProviderId: "provider-a", defaultModelId };
    }
    if (method === "session.get") return { session: source };
    if (method === "session.collaboration.spawn") return { message: stored };
    if (method === "session.collaboration.message") return { message: stored };
    return { messages: [] };
  });
}

function invokeSpawn(service, args) {
  return service.invoke({
    operation: "session/collaboration/spawn",
    source: "plugin",
    args: [args],
    pluginContext: {
      pluginId: "demo-plugin",
      sessionId: "source-session",
      turnId: "turn-1",
      invocationId: "invocation-1",
    },
  });
}

function spawnService(host) {
  return createService({ getHost: () => host, activeTurns: { "source-session": "turn-1" } }).service;
}

test("spawn refuses a model the user did not enable for AI delegation (#386)", async () => {
  const host = spawnHost();

  await assert.rejects(
    invokeSpawn(spawnService(host), { task: "Review the diff", modelKey: "provider-a/private-model" }),
    { code: "PERMISSION_DENIED", message: /not enabled for AI delegation/ },
  );
  assert.deepEqual(methodCalls(host, "session.collaboration.spawn"), []);
});

test("spawn accepts a model enabled for AI delegation (#386)", async () => {
  const host = spawnHost();

  await invokeSpawn(spawnService(host), { task: "Review the diff", modelKey: "provider-a/delegable-model" });

  const spawns = methodCalls(host, "session.collaboration.spawn");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].params.providerId, "provider-a");
  assert.equal(spawns[0].params.modelId, "delegable-model");
});

test("spawn treats the default model's own key as inheritance, not a selection (#386)", async () => {
  const host = spawnHost();

  await invokeSpawn(spawnService(host), { task: "Review the diff", modelKey: "provider-a/default-model" });

  const spawns = methodCalls(host, "session.collaboration.spawn");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].params.modelId, "default-model");
});

test("spawn without a current model falls back to the application default", async () => {
  const host = spawnHost();

  await invokeSpawn(spawnService(host), { task: "Review the diff" });

  const spawns = methodCalls(host, "session.collaboration.spawn");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].params.modelId, "default-model");
});


test("spawn inherits current source model even outside the delegation pool", async () => {
  const host = spawnHost({ providerId: "provider-a", modelId: "private-model" });
  await invokeSpawn(spawnService(host), { task: "Review the diff" });
  assert.equal(methodCalls(host, "session.get")[0].params.id, "source-session");
  assert.equal(methodCalls(host, "session.collaboration.spawn")[0].params.modelId, "private-model");
});

test("spawn falls back to application default when source model is unavailable", async () => {
  const host = spawnHost({ providerId: "removed", modelId: "missing" });
  await invokeSpawn(spawnService(host), { task: "Review the diff" });
  assert.equal(methodCalls(host, "session.collaboration.spawn")[0].params.modelId, "default-model");
});

test("spawn never substitutes the first delegation model when current and default are unavailable", async () => {
  const host = spawnHost({ providerId: "removed", modelId: "missing" }, "missing-default");
  await assert.rejects(invokeSpawn(spawnService(host), { task: "Review the diff" }), { code: "MODEL_NOT_CONFIGURED" });
  assert.deepEqual(methodCalls(host, "session.collaboration.spawn"), []);
});

test("spawn forwards optional projectPath while send rejects non-empty projectPath", async () => {
  const host = spawnHost();
  await invokeSpawn(spawnService(host), { task: "Review repo", projectPath: "D:/AsterDesk" });
  assert.equal(methodCalls(host, "session.collaboration.spawn")[0].params.projectPath, "D:/AsterDesk");

  const emptyHost = spawnHost();
  await invokeSpawn(spawnService(emptyHost), { task: "Scratch task", projectPath: "" });
  assert.equal("projectPath" in methodCalls(emptyHost, "session.collaboration.spawn")[0].params, false);

  await assert.rejects(
    spawnService(spawnHost()).invoke({
      operation: "session/collaboration/send",
      source: "plugin",
      args: [{ sessionId: "worker-1", content: "Follow up", projectPath: "D:/AsterDesk" }],
      pluginContext: {
        pluginId: "demo-plugin",
        sessionId: "source-session",
        turnId: "turn-1",
        invocationId: "invocation-1",
      },
    }),
    { code: "INVALID_ARGUMENT", message: /projectPath is only supported by spawn/ },
  );
});

function sendInput() { return { source: 'plugin', pluginContext: { pluginId: 'plugin.test', sessionId: 'source-session', turnId: 'source-turn', invocationId: 'invocation' } }; }
function grantFixture(options = {}) {
  let active = 'source-turn', enabled = true;
  const grant = { id: 'grant', taskId: 'task', sourceSessionId: 'source-session', sourceTurnId: 'source-turn', pluginId: 'plugin.test', providerId: 'provider-a', modelId: 'default-model', expiresAt: Date.now()+60000, revokedAt: null };
  const message = sessionMessage({ id: 'durable', kind: 'task', status: 'queued', ...options.message });
  const host = createHost('host', (method, args) => {
    if (method === 'providers.list') return {providers: SPAWN_PROVIDERS};
    if (method === 'settings.get') return {defaultProviderId:'provider-a',defaultModelId:'default-model'};
    if (method === 'session.get') return {session:{providerId:'provider-a',modelId:'default-model'}};
    if (method === 'session.collaboration.taskGrant.create') return {grant:{...grant,...args}};
    if (method === 'session.collaboration.taskGrant.get') return {grant};
    if (method === 'session.collaboration.taskGrant.dispatch') return {message};
    if (method === 'session.collaboration.message') return {message};
    if (method === 'session.collaboration.canDispatch') return {allowed:true};
    throw Error(`Unexpected ${method}`);
  });
  const starts=[];
  const bridge={agentHost:{startTurn:async(...args)=>{starts.push(args);if(options.failStart)throw Error('runtime offline')}},queue:{list:()=>[],enqueue:async()=>{}}};
  const {service}=createService({getHost:()=>host,getActiveTurn:()=>active,isPluginLoaded:()=>enabled,getBridge:()=>bridge,...options.deps});
  return {service,host,grant,starts,endTurn:()=>active=undefined,disable:()=>enabled=false};
}
test('durable grant uses authenticated active source and existing model selection',async()=>{
 const f=grantFixture();const grant=await f.service.createTaskGrant(sendInput(),{taskId:'task',expiresAt:Date.now()+60000});
 assert.equal(grant.sourceSessionId,'source-session');assert.equal(grant.providerId,'provider-a');
 f.endTurn();await assert.rejects(f.service.createTaskGrant(sendInput(),{taskId:'other',expiresAt:Date.now()+60000}),/active, host-authenticated/);
 assert.equal(methodCalls(f.host,'session.collaboration.taskGrant.create').length,1);
});
test('durable dispatch continues after source ends but refuses disabled plugin',async()=>{
 const f=grantFixture();f.endTurn();await f.service.dispatchTaskGrant('grant',{content:'work',idempotencyKey:'one'});assert.equal(f.starts.length,1);
 f.disable();await assert.rejects(f.service.dispatchTaskGrant('grant',{content:'work',idempotencyKey:'two'}),/not enabled/);assert.equal(methodCalls(f.host,'session.collaboration.taskGrant.dispatch').length,1);
});
test('runtime admission failure retains durable receipt instead of failing the work',async()=>{
 const f=grantFixture({failStart:true});await assert.rejects(f.service.dispatchTaskGrant('grant',{content:'work',idempotencyKey:'one'}),/runtime offline/);
 assert.equal(methodCalls(f.host,'session.collaboration.fail').length,0);
});
test('expired task grant is rejected before dispatch',async()=>{
 const f=grantFixture();f.grant.expiresAt=0;await assert.rejects(f.service.dispatchTaskGrant('grant',{content:'work',idempotencyKey:'one'}),/no longer valid/);assert.equal(f.starts.length,0);
});


test("ordinary spawn publishes the existing sidebar refresh before dispatch starts", async () => {
  const host=spawnHost();let announced=false;
  const {service}=createService({host,activeTurns:{"source-session":"turn-1"},onChanged(){
    assert.equal(methodCalls(host,"session.collaboration.spawn").length,1);
    assert.equal(methodCalls(host,"session.collaboration.message").length,0);
    announced=true;
  }});
  await invokeSpawn(service,{task:"Inspect only"});assert.equal(announced,true);
});

for (const outcome of ["steered", "queued", "started", "uncertain"]) {
  test(`explicit steering reports admission and preserves uncertain receipts: ${outcome}`, async () => {
    const message = sessionMessage();
    const host = createHost("steering", method => {
      if (["session.collaboration.send", "session.collaboration.message"].includes(method)) return {message};
      return {};
    });
    let attempts = 0;
    const bridge = {
      queue: {list: () => [{id:"queued-turn",sessionMessageId:message.id}]},
      agentHost: {
        startTurn: async () => { throw Error("must reuse the existing queue record"); },
        sendQueuedNow: async (_principal,id) => {
          assert.equal(id,"queued-turn"); attempts++;
          if(outcome === "uncertain") throw Error("lost acknowledgement");
          message.status = outcome === "queued" ? "queued" : "running";
          return {delivery:outcome};
        },
      },
    };
    const {service}=createService({host,bridge,activeTurns:{"source-session":"turn-1"}});
    const args={sessionId:message.targetSessionId,content:message.content,delivery:"steer"};
    if(outcome === "uncertain") {
      await assert.rejects(invokeSessionSend(service,args),/lost acknowledgement/);
      assert.equal(methodCalls(host,"session.collaboration.fail").length,0);
    } else {
      const receipt=await invokeSessionSend(service,args);
      assert.equal(receipt.delivery,outcome);
      assert.equal(receipt.messageId,message.id);
    }
    assert.equal(attempts,1);
  });
}

test("pause registration uses authenticated dispatcher and exact evidence", async()=>{
 const calls=[];
 const host={call:async(method,args)=>{calls.push({method,args});return {message:{id:"task",taskOutcome:{state:"paused"}}};}};
 const {service}=createService({host,activeTurns:{"source-session":"turn-1"}});
 const args={sessionId:"worker",messageId:"task",evidenceMessageId:"evidence",note:"confirmed",sourceSessionId:"forged",pluginId:"forged"};
 const result=await service.invoke({operation:"session/collaboration/recordPause",source:"plugin",args:[args],pluginContext:{pluginId:"demo-plugin",sessionId:"source-session",turnId:"turn-1",invocationId:"invocation-1"}});
 assert.equal(result.message.taskOutcome.state,"paused");
 assert.deepEqual(calls,[{method:"session.collaboration.recordPause",args:{sourceSessionId:"source-session",pluginId:"demo-plugin",sourceTurnId:"turn-1",sessionId:"worker",messageId:"task",evidenceMessageId:"evidence",note:"confirmed"}}]);
 await assert.rejects(service.invoke({operation:"session/collaboration/recordPause",source:"plugin",args:[args]}));
});
test("receipt projection preserves paused business outcome", async()=>{
 const outcome={state:"paused",evidenceMessageId:"evidence",note:"confirmed"};
 const summary=await readSessionCollaboration({call:async()=>({message:{id:"task",targetSessionId:"worker",targetTitle:"Worker",status:"completed",taskOutcome:outcome}})},null,"worker","task");
 assert.equal(summary.result.status,"completed");assert.deepEqual(summary.result.taskOutcome,outcome);
});

test("team plan operations derive identity from the active plugin turn", async () => {
  const host=createHost("plan", method=>method==="team.plan.publish"?{dispatches:[],revision:{version:1}}:{current:null,versions:[]});
  const {service}=createService({host,activeTurns:{"source-session":"turn-1"}});
  const pluginContext={pluginId:"demo-plugin",sessionId:"source-session",turnId:"turn-1",invocationId:"i"};
  const args={expectedVersion:0,idempotencyKey:"p1",plan:{goal:"Review"},sourceSessionId:"forged"};
  const result=await service.invoke({operation:"team/plan/publish",source:"plugin",args:[args],pluginContext});
  assert.equal(result.revision.version,1);
  assert.deepEqual(methodCalls(host,"team.plan.publish")[0].params,{
    pluginId:"demo-plugin",sourceSessionId:"source-session",sourceTurnId:"turn-1",
    plan:args.plan,expectedVersion:0,idempotencyKey:"p1"
  });
  await service.invoke({operation:"team/plan/read",source:"plugin",args:[{}],pluginContext});
  assert.equal(methodCalls(host,"team.plan.read")[0].params.sourceSessionId,"source-session");
  await assert.rejects(service.invoke({operation:"team/plan/read",source:"plugin",args:[{}]}));
});

test("task milestones flush history and derive identity from the live plugin turn",async()=>{
 let flushed=false;
 const host=createHost('milestone',(method)=>{if(method==='team.execution.finish')assert.equal(flushed,true);return {execution:{id:'exact'}};});
 const {service}=createService({host,activeTurns:{'source-session':'turn-1'},flushTranscript:async()=>{flushed=true;return true;}});
 const pluginContext={pluginId:'demo-plugin',sessionId:'source-session',turnId:'turn-1',invocationId:'i'};
 await service.invoke({operation:'team/execution/finish',source:'plugin',args:[{executionId:'exact',outcome:'completed',artifacts:['task/out.md'],sourceSessionId:'forged',sourceTurnId:'forged',pluginId:'forged'}],pluginContext});
 assert.deepEqual(methodCalls(host,'team.execution.finish')[0].params,{pluginId:'demo-plugin',sourceSessionId:'source-session',sourceTurnId:'turn-1',executionId:'exact',outcome:'completed',artifacts:['task/out.md']});
 await assert.rejects(service.invoke({operation:'team/execution/begin',source:'plugin',args:[{executionId:'exact'}]}));
});

test("a stale milestone cannot cross a turn change while flushing",async()=>{
 const activeTurns={'source-session':'turn-1'},host=createHost('milestone');
 const {service}=createService({host,activeTurns,flushTranscript:async()=>{activeTurns['source-session']='turn-2';return true;}});
 await assert.rejects(service.invoke({operation:'team/execution/begin',source:'plugin',args:[{executionId:'exact'}],pluginContext:{pluginId:'demo-plugin',sessionId:'source-session',turnId:'turn-1',invocationId:'i'}}));
 assert.equal(methodCalls(host,'team.execution.begin').length,0);
});

for(const ready of [false,true])test(`task receipt keeps identity without echoing dispatch context (${ready})`,async()=>{
 const message=sessionMessage({content:'FULL_DISPATCH_AND_HISTORY',teamContext:{teamId:'room',depth:1,discussion:'PRIVATE_DUPLICATE_CONTEXT'}});
 const host=createHost('task-receipt',method=>{
  if(method==='team.execution.handoff')return {handoff:{id:'hop',sourceExecutionId:'a',targetExecutionId:'b'},dispatch:message,ready,replayed:false};
  if(method==='session.collaboration.message')return {message};
  return {};
 });
 let starts=0;const bridge={queue:{list:()=>[]},agentHost:{startTurn:async()=>{starts++;message.status='running';return{turn:{status:'running'}};}}};
 const {service}=createService({host,bridge,activeTurns:{'source-session':'turn-1'}});
 const result=await service.invoke({operation:'team/execution/handoff',source:'plugin',args:[{sourceExecutionId:'a',targetExecutionId:'b'}],pluginContext:{pluginId:'demo-plugin',sessionId:'source-session',turnId:'turn-1',invocationId:'i'}});
 assert.equal(result.handoff.id,'hop');assert.equal(result.ready,ready);assert.equal(starts,ready?1:0);
 assert.equal(Object.hasOwn(result,'dispatch'),false);assert.ok(!JSON.stringify(result).includes('FULL_DISPATCH'));assert.ok(!JSON.stringify(result).includes('PRIVATE_DUPLICATE'));
});

test("a team report waits in the Host outbox and starts once after admission", async () => {
  const message = sessionMessage({ targetSessionId: "leader", notifyOnCompletion: false,
    teamContext: { teamId: "leader", depth: 0 } });
  let ready = false;
  let starts = 0;
  const host = createHost("team-report", method => {
    if (method === "team.member.send") return { dispatch: message };
    if (method === "session.collaboration.message") return { message };
    if (method === "session.collaboration.pending") return { messages: ready && message.status === "queued" ? [message] : [] };
    return {};
  });
  const bridge = { queue: { list: () => [] }, agentHost: { startTurn: async () => {
    starts += 1; message.status = "running"; return { turn: { status: "running" } };
  } } };
  const { service } = createService({ host, bridge, activeTurns: { "source-session": "turn-1" } });
  const result = await service.invoke({ operation: "team/member/send", source: "plugin",
    args: [{ targetMemberId: "leader-member", text: "Verified artifact", idempotencyKey: "result" }],
    pluginContext: { pluginId: "demo-plugin", sessionId: "source-session", turnId: "turn-1", invocationId: "i" } });
  assert.equal(result.delivery.delivery, "queued");
  assert.equal(starts, 0);
  assert.equal(methodCalls(host, "session.collaboration.fail").length, 0);
  ready = true;
  await service.drain();
  await service.drain();
  assert.equal(starts, 1);
});
